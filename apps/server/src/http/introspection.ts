import type { DataVolumeRef } from "@sprout/preview-env";
import { and, eq, ne } from "drizzle-orm";
import { problem, t } from "elysia";
import type { StateDb } from "../infrastructure/db/client.ts";
import { previews } from "../infrastructure/db/schema.ts";
import { type LifecycleDeps, purgePreview, toDisplayStatus } from "../preview/lifecycle.ts";
import {
  type ListedPreview,
  parsePreviewStatus,
  presentListedPreview,
} from "../preview/snapshot.ts";
import { validatePrId } from "../preview-db/names.ts";
import { planOrphans } from "../sweep/reconcile.ts";
import { mapResult } from "./result-map.ts";

export type { ListedPreview } from "../preview/snapshot.ts";

export type DoctorOrphan =
  | {
      kind: "orphan-db";
      slug: string;
      pr_id: number;
      db_name: string;
    }
  | {
      kind: "orphan-container";
      slug: string;
      pr_id: number;
    }
  | {
      kind: "orphan-data-volume";
      slug: string;
      pr_id: number;
    };

export type IntrospectionDeps = LifecycleDeps;

export const dropBody = t.Object({
  canonical_repo_id: t.String({ minLength: 1 }),
  pr_id: t.Number(),
  yes: t.Optional(t.Boolean()),
});

export type DropBody = {
  canonical_repo_id: string;
  pr_id: number;
  yes?: boolean;
};

export function listPreviews(db: StateDb, mailboxUrl: string | undefined, legacyTtlMs: number) {
  return async () => {
    const rows = await db.select().from(previews).where(ne(previews.status, "removed"));

    const listed: ListedPreview[] = [];
    for (const row of rows) {
      const status = parsePreviewStatus(row.status);
      if (!status.ok) {
        return problem(500, { type: status.error, code: status.error });
      }
      listed.push(
        presentListedPreview(row, mailboxUrl, toDisplayStatus(status.value), legacyTtlMs),
      );
    }

    return { previews: listed };
  };
}

export function doctor(deps: IntrospectionDeps) {
  return async () => {
    const { postgres, docker, orphans } = await collectDoctorFindings(deps);

    if (postgres === "ok" && docker === "ok" && orphans.length === 0) {
      return { ok: true, postgres, docker, orphans };
    }

    return problem(503, {
      type: "doctor_failed",
      code: "doctor_failed",
      ok: false,
      postgres,
      docker,
      orphans,
    });
  };
}

export function drop(deps: IntrospectionDeps) {
  return async ({ body }: { body: DropBody }) => {
    const prErr = validatePrId(body.pr_id);
    if (prErr) {
      return problem(422, { type: prErr, code: prErr });
    }

    const [row] = await deps.db
      .select()
      .from(previews)
      .where(
        and(eq(previews.canonicalRepoId, body.canonical_repo_id), eq(previews.prId, body.pr_id)),
      )
      .limit(1);

    if (!row || row.status === "removed") {
      return { ok: true, status: "removed" };
    }

    if (!body.yes) {
      const status = parsePreviewStatus(row.status);
      if (!status.ok) {
        return problem(500, { type: status.error, code: status.error });
      }
      return problem(409, {
        type: "confirmation_required",
        code: "confirmation_required",
        plan: {
          canonical_repo_id: row.canonicalRepoId,
          pr_id: row.prId,
          slug: row.slug,
          db_name: row.dbName,
          hostname: row.hostname,
          status: status.value,
        },
      });
    }

    const result = await purgePreview(deps, {
      repo: body.canonical_repo_id,
      prId: body.pr_id,
    });
    if (!result.ok) return mapResult(result);

    return { ok: true, status: "removed" };
  };
}

function toDoctorOrphans(input: {
  previewKeys: Set<string>;
  catalog: { slug: string; prId: number; dbName: string }[];
  containers: { slug: string; prId: number }[];
  dataVolumes: DataVolumeRef[];
}): DoctorOrphan[] {
  return planOrphans(input).map((deletion) => {
    switch (deletion.reason) {
      case "sweep:orphan-db":
        return {
          kind: "orphan-db" as const,
          slug: deletion.slug,
          pr_id: deletion.prId,
          db_name: deletion.dbName,
        };
      case "sweep:orphan-container":
        return {
          kind: "orphan-container" as const,
          slug: deletion.slug,
          pr_id: deletion.prId,
        };
      case "sweep:orphan-data-volume":
        return {
          kind: "orphan-data-volume" as const,
          slug: deletion.slug,
          pr_id: deletion.prId,
        };
      default: {
        const _exhaustive: never = deletion;
        throw new Error(`unexpected orphan reason: ${JSON.stringify(_exhaustive)}`);
      }
    }
  });
}

async function collectDoctorFindings(deps: IntrospectionDeps): Promise<{
  postgres: "ok" | "unreachable";
  docker: "ok" | "unreachable";
  orphans: DoctorOrphan[];
}> {
  const rows = await deps.db.select().from(previews).where(ne(previews.status, "removed"));
  const previewKeys = new Set<string>(rows.map((r) => `${r.slug}:${r.prId}`));

  const [pingResult, catalogResult, containersResult, dataVolumesResult] = await Promise.allSettled(
    [
      deps.previewDb.ping(),
      deps.previewDb.listPreviewDatabases(),
      deps.app.list(),
      deps.dataVolumes.listDataVolumes(),
    ],
  );

  const postgres: "ok" | "unreachable" =
    pingResult.status === "fulfilled" && catalogResult.status === "fulfilled"
      ? "ok"
      : "unreachable";

  const catalog =
    postgres === "ok" && catalogResult.status === "fulfilled" ? catalogResult.value : [];

  const docker: "ok" | "unreachable" =
    containersResult.status === "fulfilled" && dataVolumesResult.status === "fulfilled"
      ? "ok"
      : "unreachable";
  const containers =
    containersResult.status === "fulfilled"
      ? containersResult.value.map(({ slug, prId }) => ({ slug, prId }))
      : [];
  const dataVolumes = dataVolumesResult.status === "fulfilled" ? dataVolumesResult.value : [];

  return {
    postgres,
    docker,
    orphans: toDoctorOrphans({ previewKeys, catalog, containers, dataVolumes }),
  };
}
