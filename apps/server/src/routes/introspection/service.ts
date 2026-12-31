import type { DataVolumeRef } from "@sprout/preview-env";
import { and, eq, ne } from "drizzle-orm";
import type { StateDb } from "../../libs/db/client.ts";
import { previews } from "../../libs/db/schema.ts";
import { type LifecycleDeps, purgePreview, toDisplayStatus } from "../../libs/preview/lifecycle.ts";
import type { Result } from "../../libs/preview/result.ts";
import {
  type ListedPreview,
  parsePreviewStatus,
  presentListedPreview,
} from "../../libs/preview/snapshot.ts";
import { validatePrId } from "../../libs/preview-db/names.ts";
import { planOrphans } from "../../libs/sweep/reconcile.ts";

export type { ListedPreview } from "../../libs/preview/snapshot.ts";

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

export type DoctorResult = {
  ok: boolean;
  postgres: "ok" | "unreachable";
  docker: "ok" | "unreachable";
  orphans: DoctorOrphan[];
};

export type DropPlan = {
  canonical_repo_id: string;
  pr_id: number;
  slug: string;
  db_name: string | null;
  hostname: string;
  status: string;
};

export type DropOutcome =
  | { ok: true; body: { ok: true; status: "removed" } }
  | {
      ok: false;
      status: number;
      error: string;
      detail?: string;
      plan?: DropPlan;
    };

export async function listPreviews(
  db: StateDb,
  mailboxUrl: string | undefined,
  legacyTtlMs: number,
): Promise<Result<{ previews: ListedPreview[] }>> {
  const rows = await db.select().from(previews).where(ne(previews.status, "removed"));

  const listed: ListedPreview[] = [];
  for (const row of rows) {
    const status = parsePreviewStatus(row.status);
    if (!status.ok) {
      return { ok: false, status: 500, error: status.error };
    }
    listed.push(presentListedPreview(row, mailboxUrl, toDisplayStatus(status.value), legacyTtlMs));
  }

  return { ok: true, value: { previews: listed } };
}

export async function doctor(deps: LifecycleDeps): Promise<DoctorResult> {
  const { postgres, docker, orphans } = await collectDoctorFindings(deps);
  return {
    ok: postgres === "ok" && docker === "ok" && orphans.length === 0,
    postgres,
    docker,
    orphans,
  };
}

export async function drop(
  deps: LifecycleDeps,
  body: { canonical_repo_id: string; pr_id: number; yes?: boolean },
): Promise<DropOutcome> {
  const prErr = validatePrId(body.pr_id);
  if (prErr) {
    return { ok: false, status: 422, error: prErr };
  }

  const [row] = await deps.db
    .select()
    .from(previews)
    .where(and(eq(previews.canonicalRepoId, body.canonical_repo_id), eq(previews.prId, body.pr_id)))
    .limit(1);

  if (!row || row.status === "removed") {
    return { ok: true, body: { ok: true, status: "removed" } };
  }

  if (!body.yes) {
    const status = parsePreviewStatus(row.status);
    if (!status.ok) {
      return { ok: false, status: 500, error: status.error };
    }
    return {
      ok: false,
      status: 409,
      error: "confirmation_required",
      plan: {
        canonical_repo_id: row.canonicalRepoId,
        pr_id: row.prId,
        slug: row.slug,
        db_name: row.dbName,
        hostname: row.hostname,
        status: status.value,
      },
    };
  }

  const result = await purgePreview(deps, {
    repo: body.canonical_repo_id,
    prId: body.pr_id,
  });
  if (!result.ok) {
    return {
      ok: false,
      status: result.status,
      error: result.error,
      ...(result.detail !== undefined ? { detail: result.detail } : {}),
    };
  }

  return { ok: true, body: { ok: true, status: "removed" } };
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

async function collectDoctorFindings(deps: LifecycleDeps): Promise<{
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
