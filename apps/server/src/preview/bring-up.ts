import type { DbProvider } from "@sprout/preview-env";
import type { PreviewAppOps } from "../app-deployment/ops.ts";
import { resolvePreviewAccessLabels } from "../app-deployment/preview-auth.ts";
import { extractPullDetail } from "../docker/pull-failure.ts";
import { withDbNameLock } from "./locks.ts";
import { markPreviewFailed, markStickyPreviewFailed } from "./mark-failed.ts";
import {
  canSeedWithoutAppReplace,
  promoteAfterHealthy,
  resumeIncompleteSeed,
} from "./seed-phase.ts";
import type { Result } from "./result.ts";
import {
  updatePreviewRow,
  utcIsoNow,
  needsBackendRemint,
  storedProvider,
  type PreviewRow,
} from "./row.ts";
import type {
  BringUpPlan,
  LifecycleDeps,
  PreviewFailureCode,
  PreviewSnapshot,
  ProvisionInput,
} from "./types.ts";
import { timed } from "./timing.ts";
import { previewSnapshotFromRow } from "./snapshot.ts";

const clearLastError = {
  lastError: null,
  lastErrorDetail: null,
  failureFamily: null,
  seedLog: null,
} as const;

export function parseBringUpPlan(raw: string | null): BringUpPlan {
  switch (raw) {
    case "seed_resume":
    case "sync_close":
    case "close":
    case "full_replace":
      return raw;
    default:
      return "full_replace";
  }
}

async function dropStaleDatabase(
  deps: LifecycleDeps,
  backend: DbProvider,
  dbName: string,
): Promise<void> {
  try {
    await deps.previewDb.forDrop(backend).dropDatabase(dbName);
  } catch (err) {
    console.warn(`stale ${backend} database drop failed for ${dbName}; continuing`, err);
  }
}

async function ensureDatabase(
  deps: LifecycleDeps,
  row: PreviewRow,
  input: ProvisionInput,
): Promise<{ ok: true; value: true } | { ok: false; status: 500; error: PreviewFailureCode }> {
  const provider = input.plan.provider;
  const desiredDbName = input.plan.dbName;
  const remint = needsBackendRemint(row, provider);
  const stored = storedProvider(row);
  const staleName = remint && row.dbName != null ? row.dbName : null;

  if (desiredDbName == null) {
    if (staleName != null) {
      await withDbNameLock(staleName, async () => {
        await dropStaleDatabase(deps, stored, staleName);
      });
    }
    if (remint) {
      await updatePreviewRow(
        deps.db,
        row,
        { dbProvider: provider, dbName: null, updatedAt: utcIsoNow() },
        "preview_row_missing_on_provider_switch",
      );
    }
    return { ok: true, value: true };
  }
  return withDbNameLock(desiredDbName, async () => {
    try {
      if (staleName != null) {
        await dropStaleDatabase(deps, stored, staleName);
      }
      await deps.previewDb.forCreate(provider).createDatabase(desiredDbName, {
        roles: input.plan.roles,
      });
      if (remint) {
        await updatePreviewRow(
          deps.db,
          row,
          { dbProvider: provider, dbName: desiredDbName, updatedAt: utcIsoNow() },
          "preview_row_missing_on_provider_switch",
        );
      }
      return { ok: true, value: true };
    } catch {
      return { ok: false, status: 500, error: "preview_db_create_failed" };
    }
  });
}

async function failUnhealthyAttach(
  deps: LifecycleDeps,
  row: Pick<PreviewRow, "slug" | "prId" | "canonicalRepoId">,
  error: PreviewFailureCode,
): Promise<Result<never>> {
  try {
    await deps.app.remove(row.slug, row.prId);
  } catch {
    console.warn(`preview container remove failed for ${row.slug} pr=${row.prId} after ${error}`);
  }
  await markPreviewFailed(deps.db, row.canonicalRepoId, row.prId, error);
  return { ok: false, status: 500, error };
}

async function failCompanionSync(
  deps: LifecycleDeps,
  row: Pick<PreviewRow, "canonicalRepoId" | "prId">,
): Promise<Result<never>> {
  await markStickyPreviewFailed(deps.db, row.canonicalRepoId, row.prId, {
    error: "preview_service_deploy_failed",
    family: "post_healthy",
  });
  return {
    ok: false,
    status: 500,
    error: "preview_service_deploy_failed",
  };
}

async function syncPreviewServices(
  deps: LifecycleDeps,
  row: Pick<PreviewRow, "slug" | "prId" | "canonicalRepoId" | "dbName">,
  input: ProvisionInput & { services: NonNullable<ProvisionInput["services"]> },
): Promise<Result<true>> {
  try {
    await deps.app.replaceServices({
      slug: row.slug,
      prId: row.prId,
      appHostname: input.hostname,
      services: input.services,
      plan: input.plan,
      ...(input.labels !== undefined ? { previewLabels: input.labels } : {}),
      ...(input.traefikTls !== undefined ? { traefikTls: input.traefikTls } : {}),
      ...(input.traefikForwardAuth !== undefined
        ? { traefikForwardAuth: input.traefikForwardAuth }
        : {}),
    });
    return { ok: true, value: true };
  } catch {
    return failCompanionSync(deps, row);
  }
}

async function closeRunning(
  deps: LifecycleDeps,
  row: PreviewRow,
  input: ProvisionInput,
): Promise<Result<PreviewSnapshot>> {
  const now = utcIsoNow();
  const updated = await updatePreviewRow(
    deps.db,
    row,
    {
      status: "running",
      bringUpPlan: null,
      ...clearLastError,
      lastActivityAt: now,
      ttlMs: input.governanceMs.ttlMs,
      idleMs: input.governanceMs.idleMs,
      expiryReason: null,
      updatedAt: now,
    },
    "preview_row_missing_on_running",
  );
  return {
    ok: true,
    value: previewSnapshotFromRow(updated, deps.legacyTtlMs),
  };
}

async function syncThenCloseRunning(
  deps: LifecycleDeps,
  row: PreviewRow,
  input: ProvisionInput,
): Promise<Result<PreviewSnapshot>> {
  if (input.services === undefined) {
    await markStickyPreviewFailed(deps.db, row.canonicalRepoId, row.prId, {
      error: "services_required_after_companion_failure",
      family: "post_healthy",
    });
    return {
      ok: false,
      status: 422,
      error: "services_required_after_companion_failure",
    };
  }
  const synced = await syncPreviewServices(deps, row, {
    ...input,
    services: input.services,
  });
  if (!synced.ok) return synced;
  return closeRunning(deps, row, input);
}

async function finishAfterPromote(
  deps: LifecycleDeps,
  row: PreviewRow,
  input: ProvisionInput,
): Promise<Result<PreviewSnapshot>> {
  if (input.services === undefined) {
    return closeRunning(deps, row, input);
  }
  return syncThenCloseRunning(deps, row, input);
}

function deployEphemerals(input: ProvisionInput) {
  return {
    seed: input.seed,
    reseed: input.reseed,
    plan: input.plan,
    fleetPending: input.services !== undefined,
  };
}

async function attachAppContainer(
  deps: LifecycleDeps,
  row: PreviewRow,
  input: ProvisionInput,
): Promise<Result<PreviewRow>> {
  return timed(deps, "app", async () => {
    let containerId: string;
    let port: number;
    try {
      const previewAccess = await resolvePreviewAccessLabels({
        slug: row.slug,
        prId: row.prId,
        stored: row,
        ...(input.previewAuth ? { previewAuth: input.previewAuth } : {}),
      });
      ({ containerId, port } = await deps.app.replace({
        slug: row.slug,
        prId: row.prId,
        hostname: input.hostname,
        image: input.appImage,
        appEnv: input.appEnv,
        plan: input.plan,
        ...(input.labels !== undefined ? { labels: input.labels } : {}),
        ...(input.traefikTls !== undefined ? { traefikTls: input.traefikTls } : {}),
        ...(input.traefikForwardAuth !== undefined
          ? { traefikForwardAuth: input.traefikForwardAuth }
          : {}),
        previewAccess,
      }));
    } catch {
      await markPreviewFailed(deps.db, row.canonicalRepoId, row.prId, "preview_app_deploy_failed");
      return { ok: false, status: 500, error: "preview_app_deploy_failed" };
    }

    const now = utcIsoNow();
    const starting = await updatePreviewRow(
      deps.db,
      row,
      {
        hostname: input.hostname,
        appImage: input.appImage,
        containerId,
        status: "starting",
        ...clearLastError,
        updatedAt: now,
      },
      "preview_row_missing_on_app_attach",
    );

    const outcome = await deps.app.waitHealthy(
      containerId,
      port,
      input.health,
      input.plan.appNetworks,
    );
    if (outcome === "timeout") {
      console.warn("health:timeout");
      return failUnhealthyAttach(deps, row, "health_timeout");
    }

    return { ok: true, value: starting };
  });
}

async function attachThenPromote(
  deps: LifecycleDeps,
  row: PreviewRow,
  input: ProvisionInput,
): Promise<Result<PreviewSnapshot>> {
  const attached = await attachAppContainer(deps, row, input);
  if (!attached.ok) return attached;
  const starting = attached.value;
  const promoted = await promoteAfterHealthy(deps, starting, deployEphemerals(input));
  if (!promoted.ok) return promoted;
  return finishAfterPromote(deps, starting, input);
}

async function ensureThenAttach(
  deps: LifecycleDeps,
  row: PreviewRow,
  input: ProvisionInput,
): Promise<Result<PreviewSnapshot>> {
  // A nameless plan provisions no database, so there is no db phase to time.
  const ensured =
    input.plan.dbName != null
      ? await timed(deps, "db", () => ensureDatabase(deps, row, input))
      : await ensureDatabase(deps, row, input);
  if (!ensured.ok) {
    await markPreviewFailed(deps.db, row.canonicalRepoId, row.prId, ensured.error);
    return ensured;
  }
  return attachThenPromote(deps, row, input);
}

async function pullImageOrFail(
  app: PreviewAppOps,
  image: string,
  error: PreviewFailureCode,
): Promise<Result<true>> {
  try {
    await app.pullImage(image);
    return { ok: true, value: true };
  } catch (err) {
    return {
      ok: false,
      status: 500,
      error,
      detail: extractPullDetail(err),
    };
  }
}

export async function pullImagesOutsideLock(
  deps: LifecycleDeps,
  input: ProvisionInput,
): Promise<Result<true>> {
  const pulls: Promise<Result<true>>[] = [
    pullImageOrFail(deps.app, input.appImage, "preview_app_pull_failed"),
  ];
  if (input.seed) {
    pulls.push(pullImageOrFail(deps.app, input.seed.image, "preview_seed_pull_failed"));
  }
  for (const service of input.services ?? []) {
    pulls.push(pullImageOrFail(deps.app, service.image, "preview_service_pull_failed"));
  }
  const results = await Promise.all(pulls);
  for (const result of results) {
    if (!result.ok) return result;
  }
  return { ok: true, value: true };
}

export async function completeBringUp(
  deps: LifecycleDeps,
  row: PreviewRow,
  input: ProvisionInput,
): Promise<Result<PreviewSnapshot>> {
  switch (parseBringUpPlan(row.bringUpPlan)) {
    case "seed_resume": {
      // Accept already gated sameApp before writing this plan. Silent
      // escalate to replace would hide accept bugs behind Traefik flaps.
      if (!canSeedWithoutAppReplace(row, input)) {
        return {
          ok: false,
          status: 500,
          error: "preview_plan_conflict",
        };
      }
      const seeded = await resumeIncompleteSeed(deps, row, deployEphemerals(input));
      if (!seeded.ok) return seeded;
      return finishAfterPromote(deps, row, input);
    }
    case "sync_close":
      return syncThenCloseRunning(deps, row, input);
    case "close":
      return closeRunning(deps, row, input);
    case "full_replace":
      return ensureThenAttach(deps, row, input);
  }
}
