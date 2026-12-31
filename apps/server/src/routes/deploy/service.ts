import type {
  DbProvider,
  DbRolesMode,
  DbSpec,
  GovernanceConfig,
  GovernanceManifest,
  MailSpec,
  PreviewAuthMode,
  PreviewAuthSpec,
  PreviewEnvKey,
  PreviewEnvMap,
  PreviewLabels,
  PreviewServiceSpec,
  PreviewVolumeIssue,
} from "@sprout/preview-env";
import {
  DEFAULT_HEALTH,
  dbRolesIssueMessage,
  envProviderMismatch,
  governanceIssueMessage,
  type HealthSpec,
  mailIntent,
  normalizeDbSpec,
  parseDurationMs,
  previewAuthMode,
  previewEnvIssueMessage,
  previewVolumeIssueMessage,
  requiresDatabase,
  resolveDbRoles,
  seedRequiresDatabaseMessage,
} from "@sprout/preview-env";
import { eq } from "drizzle-orm";
import {
  mailNotConfiguredDetail,
  postgresNotConfiguredDetail,
  previewAuthNotConfiguredDetail,
} from "../../env.ts";
import { resolveLabelCollisions } from "../../libs/app-deployment/label-collisions.ts";
import { wildcardSuffix } from "../../libs/app-deployment/labels.ts";
import { previewAccessForKeys } from "../../libs/app-deployment/preview-auth.ts";
import type { SeedImageSpec } from "../../libs/app-deployment/seed.ts";
import { repos } from "../../libs/db/schema.ts";
import { checkDeployAdmission } from "../../libs/preview/admission.ts";
import { acceptAsyncDeploy, runAsyncDeploy } from "../../libs/preview/async-deploy.ts";
import { parseBringUpPlan } from "../../libs/preview/bring-up.ts";
import { type LifecycleDeps, teardownPreview } from "../../libs/preview/lifecycle.ts";
import type { Result } from "../../libs/preview/result.ts";
import { type PreviewMaterializationCtx, resolvePreviewPlan } from "../../libs/preview/runtime.ts";
import { presentPreviewSnapshot } from "../../libs/preview/snapshot.ts";
import type { PreviewSnapshot, TeardownSnapshot } from "../../libs/preview/types.ts";
import { validatePreviewIdentity } from "../../libs/preview-db/names.ts";
import { requirePreviewTarget, requireReadablePreviewRow } from "../../libs/result-map.ts";
import type { TelemetryDeployHook } from "../../libs/telemetry/contract.ts";
import type { AuthContext } from "../../plugins/auth.ts";
import type * as DeployModel from "./model.ts";

export type DeploySpecs = {
  spec: DbSpec;
  connectionEnv?: PreviewEnvMap;
  mail?: MailSpec;
  roles: DbRolesMode;
};

function normalizeDbRequest(db: DeployModel.DeployPost["Body"]["db"]): DbSpec {
  const defaults = normalizeDbSpec(undefined);
  if (db === undefined) return defaults;
  const provider = (db.provider?.trim() ?? defaults.provider) as DbProvider;
  const rawPath = db.path?.trim();
  const path =
    rawPath === undefined
      ? defaults.path
      : rawPath.length > 1
        ? rawPath.replace(/\/+$/, "")
        : rawPath;
  const file = db.file?.trim() ?? defaults.file;
  const roles = db.roles?.trim() as DbRolesMode | undefined;
  return { provider, path, file, ...(roles !== undefined ? { roles } : {}) };
}

function normalizeMailRequest(mail: DeployModel.DeployPost["Body"]["mail"]): MailSpec | undefined {
  if (mail === undefined) return undefined;
  if (typeof mail === "string") return { mode: mail.trim() as "enabled" | "none" };
  const obj = mail as { mode?: string; from?: string };
  const mode = (obj.mode?.trim() ?? "enabled") as "enabled" | "none";
  const from = obj.from?.trim();
  return { mode, ...(from !== undefined ? { from } : {}) };
}

function normalizePreviewEnvRequest(
  env: DeployModel.DeployPost["Body"]["env"],
  provider: DbProvider,
):
  | { ok: true; value: PreviewEnvMap | undefined }
  | { ok: false; status: number; error: string; detail?: string } {
  if (env === undefined) return { ok: true, value: undefined };
  const entries = Object.entries(env);
  if (entries.length === 0) return { ok: true, value: undefined };
  const out: Partial<Record<PreviewEnvKey, string>> = {};
  const seenTargets = new Map<string, string>();
  for (const [key, raw] of entries) {
    const target = raw.trim();
    const prior = seenTargets.get(target);
    if (prior !== undefined) {
      return { ok: false, status: 422, error: "env_target_collision" };
    }
    seenTargets.set(target, key);
    out[key as PreviewEnvKey] = target;
  }
  const value = out as PreviewEnvMap;
  const mismatch = envProviderMismatch(value, provider);
  if (mismatch) {
    return {
      ok: false,
      status: 422,
      error: "invalid_env_for_provider",
      detail: previewEnvIssueMessage("preview.env", {
        code: "env_requires_provider",
        ...mismatch,
      }),
    };
  }
  return { ok: true, value };
}

/**
 * One validation pipeline for db + env: normalize the db block, enforce the
 * postgres gate, then normalize and provider-scope the env map. A single call
 * site maps the result to a status, so the wire codes stay in one place.
 *
 * Postgres presence lives only on the materialization context; the gate
 * reads it from there so deploy has a single source of truth.
 */
function resolveDeploySpecs(
  body: Pick<DeployModel.DeployPost["Body"], "db" | "env" | "mail">,
  materialization: PreviewMaterializationCtx,
  repo: string,
):
  | { ok: true; value: DeploySpecs }
  | { ok: false; status: number; error: string; detail?: string } {
  const spec = normalizeDbRequest(body.db);
  if (spec.provider === "postgres" && !materialization.postgres) {
    return {
      ok: false,
      status: 500,
      error: "postgres_not_configured",
      detail: postgresNotConfiguredDetail(undefined, repo),
    };
  }
  const mail = normalizeMailRequest(body.mail);
  // Mail intent is tri-state: omitted means opportunistic (inject when the
  // gateway configures mail, silently skip when not); explicit enabled
  // means required (fail when unconfigured); none means off. This gate is
  // the single place that maps required-without-config to a status; the
  // plan layer treats any unconfigured gateway as skip.
  if (mailIntent(mail) === "required" && !materialization.mail) {
    return {
      ok: false,
      status: 500,
      error: "mail_not_configured",
      detail: mailNotConfiguredDetail(repo),
    };
  }
  const connectionEnv = normalizePreviewEnvRequest(body.env, spec.provider);
  if (!connectionEnv.ok) return connectionEnv;
  const roles = resolveDbRoles(spec, connectionEnv.value);
  if (!roles.ok) {
    if (roles.issue.code === "db_roles_requires_provider") {
      return {
        ok: false,
        status: 422,
        error: "invalid_db",
        detail: dbRolesIssueMessage(roles.issue),
      };
    }
    return {
      ok: false,
      status: 422,
      error: "invalid_db_roles",
      detail: dbRolesIssueMessage(roles.issue),
    };
  }
  return {
    ok: true,
    value: {
      spec,
      connectionEnv: connectionEnv.value,
      mail,
      roles: roles.value,
    },
  };
}

function resolveSeedRequest(
  body: Pick<
    DeployModel.DeployPost["Body"],
    "seed_image" | "seed_env" | "seed_arg" | "health" | "reseed"
  >,
  provider: DbSpec["provider"],
): { ok: true; value: SeedImageSpec | undefined } | { ok: false; error: string; detail?: string } {
  const seedImage = body.seed_image?.trim();
  const seedEnv = body.seed_env ?? [];
  const seedArg = body.seed_arg ?? [];

  // None previews have no database for a seed job to populate.
  if (
    !requiresDatabase(provider) &&
    (seedImage || body.reseed === true || seedEnv.length > 0 || seedArg.length > 0)
  ) {
    return {
      ok: false,
      error: "seed_requires_database",
      detail: seedRequiresDatabaseMessage(),
    };
  }

  if (!seedImage) {
    if (body.reseed) {
      return { ok: false, error: "seed_image_required_for_reseed" };
    }
    if (seedEnv.length > 0 || seedArg.length > 0) {
      return { ok: false, error: "seed_image_required_for_seed_options" };
    }
    return { ok: true, value: undefined };
  }
  if (!body.health) {
    return { ok: false, error: "health_required_for_seed" };
  }
  return {
    ok: true,
    value: {
      image: seedImage,
      env: seedEnv,
      args: seedArg,
    },
  };
}

function resolveAppEnvRequest(
  body: Pick<DeployModel.DeployPost["Body"], "app_env">,
): { ok: true; value: string[] } | { ok: false; error: string } {
  return { ok: true, value: body.app_env ?? [] };
}

export function resolveServicesRequest(
  body: Pick<DeployModel.DeployPost["Body"], "services">,
):
  | { ok: true; value: PreviewServiceSpec[] | undefined }
  | { ok: false; error: string; detail?: string } {
  if (body.services === undefined) {
    return { ok: true, value: undefined };
  }
  const seen = new Set<string>();
  const out: PreviewServiceSpec[] = [];
  for (const entry of body.services) {
    const name = entry.name.trim();
    const image = entry.image.trim();
    if (seen.has(name)) {
      return { ok: false, error: "duplicate_service_name" };
    }
    seen.add(name);
    const spec: PreviewServiceSpec = { name, image };
    const hostname = entry.hostname?.trim();
    if (hostname) spec.hostname = hostname;
    const path = entry.path?.trim();
    if (path) spec.path = path;
    if (entry.port !== undefined) spec.port = entry.port;
    if (entry.env !== undefined && Object.keys(entry.env).length > 0) {
      spec.env = { ...entry.env };
    }
    if (entry.labels !== undefined && Object.keys(entry.labels).length > 0) {
      spec.labels = { ...entry.labels };
    }
    out.push(spec);
  }
  return { ok: true, value: out };
}

function normalizeAuthRequest(
  auth: DeployModel.DeployPost["Body"]["auth"],
): PreviewAuthSpec | undefined {
  if (auth === undefined) return undefined;
  const mode = (typeof auth === "string" ? auth : (auth.mode ?? "none")).trim();
  if (mode === "none") return undefined;
  return { mode: mode as PreviewAuthMode };
}

export function resolvePreviewAuthRequest(
  body: Pick<DeployModel.DeployPost["Body"], "auth">,
  gatewayPreviewAuth: { address: string } | undefined,
  repo: string,
):
  | { ok: true; value: PreviewAuthSpec | undefined }
  | { ok: false; status: number; error: string; detail?: string } {
  const parsed = normalizeAuthRequest(body.auth);
  if (previewAuthMode(parsed) === "link" && !gatewayPreviewAuth) {
    return {
      ok: false,
      status: 500,
      error: "preview_auth_not_configured",
      detail: previewAuthNotConfiguredDetail(repo),
    };
  }
  return { ok: true, value: parsed };
}

export function resolvePreviewLabelsRequest(
  body: Pick<DeployModel.DeployPost["Body"], "labels">,
): { ok: true; value: PreviewLabels | undefined } | { ok: false; error: string; detail?: string } {
  if (body.labels === undefined || Object.keys(body.labels).length === 0) {
    return { ok: true, value: undefined };
  }
  return { ok: true, value: { ...body.labels } };
}

function normalizeVolumePath(path: string): string {
  return path.replace(/\/+$/, "") || "/";
}

function isSameOrNestedVolume(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function resolvePreviewVolumesRequest(
  body: Pick<DeployModel.DeployPost["Body"], "volumes">,
  spec: DbSpec,
): { ok: true; value: string[] } | { ok: false; error: string; detail?: string } {
  const raw = body.volumes ?? [];
  if (raw.length === 0) return { ok: true, value: [] };
  const out: string[] = [];
  const dbPath = spec.provider === "sqlite" ? normalizeVolumePath(spec.path) : undefined;
  const fail = (issue: PreviewVolumeIssue) => ({
    ok: false as const,
    error: "invalid_volumes",
    detail: previewVolumeIssueMessage("preview.volumes", issue),
  });
  for (let index = 0; index < raw.length; index++) {
    const entry = raw[index]!;
    const normalized = normalizeVolumePath(entry.trim());
    for (const prior of out) {
      if (normalized === prior) {
        return fail({ code: "volume_duplicate", index, path: entry });
      }
      if (isSameOrNestedVolume(normalized, prior)) {
        return fail({ code: "volume_overlaps", index, path: entry, other: prior });
      }
    }
    if (dbPath !== undefined && isSameOrNestedVolume(normalized, dbPath)) {
      return fail({ code: "volume_collides_db_path", index, path: entry });
    }
    out.push(normalized);
  }
  return { ok: true, value: out };
}

type ResolvedGovernanceField =
  { ok: true; value?: { ms: number | null } } | { ok: false; raw: string };

function resolveGovernanceField(raw: string | undefined): ResolvedGovernanceField {
  if (raw === undefined) return { ok: true };
  const trimmed = raw.trim();
  if (trimmed.toLowerCase() === "off") return { ok: true, value: { ms: null } };
  const ms = parseDurationMs(trimmed);
  if (ms === null) return { ok: false, raw };
  return { ok: true, value: { ms } };
}

export function resolveGovernanceRequest(
  body: Pick<DeployModel.DeployPost["Body"], "ttl" | "idle_teardown">,
): { ok: true; value: GovernanceManifest } | { ok: false; error: string; detail?: string } {
  const ttl = resolveGovernanceField(body.ttl);
  if (!ttl.ok) {
    return {
      ok: false,
      error: "invalid_ttl",
      detail: governanceIssueMessage("preview.ttl", ttl.raw),
    };
  }
  const idle = resolveGovernanceField(body.idle_teardown);
  if (!idle.ok) {
    return {
      ok: false,
      error: "invalid_idle_teardown",
      detail: governanceIssueMessage("preview.idle_teardown", idle.raw),
    };
  }
  return {
    ok: true,
    value: {
      ...(ttl.value !== undefined ? { ttlMs: ttl.value.ms } : {}),
      ...(idle.value !== undefined ? { idleMs: idle.value.ms } : {}),
    },
  };
}

/** Wildcard mode needs a derivable suffix per routed hostname. */
export function resolveWildcardHostnameGate(input: {
  hostname: string;
  services: PreviewServiceSpec[] | undefined;
  wildcard: boolean;
}): { ok: true } | { ok: false; error: string; detail: string } {
  if (!input.wildcard) return { ok: true };
  const hostnames = [
    input.hostname,
    ...(input.services ?? [])
      .map((service) => service.hostname)
      .filter((name): name is string => name !== undefined),
  ];
  for (const name of hostnames) {
    try {
      wildcardSuffix(name);
    } catch (err) {
      return {
        ok: false,
        error: "invalid_wildcard_hostname",
        detail: (err as Error).message,
      };
    }
  }
  return { ok: true };
}

export type DeployDeps = LifecycleDeps & {
  materialization: PreviewMaterializationCtx;
  telemetry: TelemetryDeployHook;
  governance: GovernanceConfig;
};

export type DeployOutcome =
  | { ok: true; status: 202; body: PreviewSnapshot & { superseded?: true } }
  | { ok: false; status: number; error: string; detail?: string };

function failure(status: number, error: string, detail?: string): DeployOutcome {
  return { ok: false, status, error, ...(detail !== undefined ? { detail } : {}) };
}

function fromResult(result: { status: number; error: string; detail?: string }): DeployOutcome {
  return failure(result.status, result.error, result.detail);
}

function resolveHealthRequest(
  health: DeployModel.DeployPost["Body"]["health"],
):
  | { ok: true; value: HealthSpec }
  | { ok: false; issue: { code: "invalid_health_interval" | "invalid_health_timeout" } } {
  if (!health) return { ok: true, value: { ...DEFAULT_HEALTH } };
  const intervalMs = parseDurationMs(health.interval.trim());
  if (intervalMs === null) return { ok: false, issue: { code: "invalid_health_interval" } };
  const timeoutMs = parseDurationMs(health.timeout.trim());
  if (timeoutMs === null) return { ok: false, issue: { code: "invalid_health_timeout" } };
  return {
    ok: true,
    value: {
      path: health.path.trim(),
      intervalMs,
      timeoutMs,
      expectStatus: health.expect,
    },
  };
}

export async function deployPreview(
  deps: DeployDeps,
  input: { auth: AuthContext | null; body: DeployModel.DeployPost["Body"] },
): Promise<DeployOutcome> {
  const { body, auth } = input;
  const target = requirePreviewTarget(auth, body.canonical_repo_id, body.pr_id);
  if (!target.ok) return fromResult(target);
  const deploySpecs = resolveDeploySpecs(body, deps.materialization, target.value.repo);
  if (!deploySpecs.ok) return fromResult(deploySpecs);
  const identityErr = validatePreviewIdentity(
    body.slug,
    target.value.prId,
    deploySpecs.value.roles,
  );
  if (identityErr) {
    return failure(422, identityErr);
  }
  const hostname = body.hostname.trim();
  const [registered] = await deps.db
    .select({ slug: repos.slug })
    .from(repos)
    .where(eq(repos.canonicalId, target.value.repo))
    .limit(1);
  if (registered) {
    if (registered.slug !== body.slug) {
      return failure(422, "slug_not_owned", `repo is registered with slug "${registered.slug}"`);
    }
  } else if (auth?.scope === "deploy") {
    return failure(500, "repo_not_registered", "deploy token has no registered repo slug");
  }
  const seed = resolveSeedRequest(body, deploySpecs.value.spec.provider);
  if (!seed.ok) {
    return failure(422, seed.error, seed.detail);
  }
  const appEnv = resolveAppEnvRequest(body);
  if (!appEnv.ok) {
    return failure(422, appEnv.error);
  }
  const services = resolveServicesRequest(body);
  if (!services.ok) {
    return failure(422, services.error, services.detail);
  }
  const wildcardGate = resolveWildcardHostnameGate({
    hostname,
    services: services.value,
    wildcard: deps.materialization.traefikTls?.wildcard === true,
  });
  if (!wildcardGate.ok) {
    return failure(422, wildcardGate.error, wildcardGate.detail);
  }
  const labels = resolvePreviewLabelsRequest(body);
  if (!labels.ok) {
    return failure(422, labels.error, labels.detail);
  }
  const access = resolvePreviewAuthRequest(
    body,
    deps.materialization.previewAuth,
    target.value.repo,
  );
  if (!access.ok) return fromResult(access);
  const volumes = resolvePreviewVolumesRequest(body, deploySpecs.value.spec);
  if (!volumes.ok) {
    return failure(422, volumes.error, volumes.detail);
  }
  const governance = resolveGovernanceRequest(body);
  if (!governance.ok) {
    return failure(422, governance.error, governance.detail);
  }
  const admission = await checkDeployAdmission(
    deps.db,
    { repo: target.value.repo, prId: target.value.prId },
    deps.governance,
    governance.value,
  );
  if (!admission.ok) return fromResult(admission);
  const governanceMs = admission.value;
  const plan = resolvePreviewPlan(deps.materialization, {
    spec: deploySpecs.value.spec,
    slug: body.slug,
    prId: target.value.prId,
    connectionEnv: deploySpecs.value.connectionEnv,
    mail: deploySpecs.value.mail,
    roles: deploySpecs.value.roles,
    dataVolumePaths: volumes.value,
  });
  const collisions = resolveLabelCollisions({
    slug: body.slug,
    prId: target.value.prId,
    hostname,
    labels: labels.value,
    services: services.value,
    policy: deps.materialization,
    access: previewAccessForKeys({
      slug: body.slug,
      prId: target.value.prId,
      mode: previewAuthMode(access.value),
      ...(deps.materialization.previewAuth
        ? { address: deps.materialization.previewAuth.address }
        : {}),
    }),
  });
  if (!collisions.ok) {
    return failure(422, collisions.error, collisions.detail);
  }
  const health = resolveHealthRequest(body.health);
  if (!health.ok) {
    return failure(422, health.issue.code);
  }

  const deployInput = {
    repo: target.value.repo,
    prId: target.value.prId,
    slug: body.slug,
    hostname,
    appImage: body.app_image,
    health: health.value,
    seed: seed.value,
    appEnv: appEnv.value,
    services: services.value,
    ...(labels.value !== undefined ? { labels: labels.value } : {}),
    ...(access.value !== undefined ? { auth: access.value } : {}),
    ...(deps.materialization.previewAuth !== undefined
      ? { previewAuth: deps.materialization.previewAuth }
      : {}),
    plan,
    reseed: body.reseed === true,
    governanceMs,
    ...(deps.materialization.traefikTls !== undefined
      ? { traefikTls: deps.materialization.traefikTls }
      : {}),
    ...(deps.materialization.traefikForwardAuth !== undefined
      ? { traefikForwardAuth: deps.materialization.traefikForwardAuth }
      : {}),
  };

  // 202 before pull/health/seed so Cloudflare (~100s) cannot kill the POST.
  // Mailbox presentation applies once at the edge; lifecycle snapshots
  // carry only stored mail_from.
  const accepted = await acceptAsyncDeploy(deps, deployInput);
  if (!accepted.ok) return fromResult(accepted);

  if (accepted.value.launch) {
    // The claimed row carries the stored plan, so the background deploy
    // reports it without a second row read.
    const bringUpPlan = parseBringUpPlan(accepted.value.row.bringUpPlan);
    void runAsyncDeploy(deps, deployInput, bringUpPlan);
  }
  const snapshot = presentPreviewSnapshot(
    accepted.value.row,
    deps.materialization.mail?.uiUrl,
    deps.legacyTtlMs,
  );
  return {
    ok: true,
    status: 202,
    body: accepted.value.superseded ? { ...snapshot, superseded: true } : snapshot,
  };
}

export async function getPreviewSnapshot(
  deps: LifecycleDeps,
  input: {
    auth: AuthContext | null;
    query: DeployModel.PreviewGet["Query"];
    mailboxUrl?: string;
  },
): Promise<Result<PreviewSnapshot>> {
  const result = await requireReadablePreviewRow(
    deps,
    input.auth,
    input.query.canonical_repo_id,
    input.query.pr_id,
  );
  if (!result.ok) return result;
  return {
    ok: true,
    value: presentPreviewSnapshot(result.value, input.mailboxUrl, deps.legacyTtlMs),
  };
}

export async function teardownPreviewFor(
  deps: LifecycleDeps,
  input: { auth: AuthContext | null; body: DeployModel.TeardownPost["Body"] },
): Promise<Result<TeardownSnapshot>> {
  const target = requirePreviewTarget(input.auth, input.body.canonical_repo_id, input.body.pr_id);
  if (!target.ok) return target;
  return teardownPreview(deps, {
    repo: target.value.repo,
    prId: target.value.prId,
  });
}
