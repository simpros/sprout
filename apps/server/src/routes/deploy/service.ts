import type { GovernanceConfig } from "@sprout/preview-env";
import {
  authSpecIssueMessage,
  type DbRolesMode,
  type DbSpec,
  dbRolesIssueMessage,
  dbSpecIssueMessage,
  type GovernanceManifest,
  governanceIssueMessage,
  isServicePort,
  labelIssueMessage,
  MAX_SERVICES,
  type MailSpec,
  mailIntent,
  mailSpecIssueMessage,
  normalizeDbSpec,
  type PreviewAuthSpec,
  type PreviewEnvMap,
  type PreviewLabels,
  type PreviewServiceSpec,
  parseDbSpec,
  parseLabelMap,
  parseMailSpec,
  parsePreviewAuthSpec,
  parsePreviewEnvForProvider,
  parsePreviewGovernanceField,
  parsePreviewVolumes,
  parseServiceEnvMap,
  parseServicePath,
  previewAuthMode,
  previewEnvIssueMessage,
  previewVolumeIssueMessage,
  requiresDatabase,
  resolveDbRoles,
  resolveHealthSpec,
  seedRequiresDatabaseMessage,
  servicePathIssueMessage,
  validateHostname,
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
import { validatePreviewIdentity, validateServiceName } from "../../libs/preview-db/names.ts";
import { requirePreviewTarget, requireReadablePreviewRow } from "../../libs/result-map.ts";
import type { TelemetryDeployHook } from "../../libs/telemetry/contract.ts";
import type { AuthContext } from "../../plugins/auth.ts";
import type * as DeployModel from "./model.ts";

const MAX_SEED_ENV = 16;
const MAX_SEED_ARG = 16;
const MAX_APP_ENV = 32;

export type DeploySpecs = {
  spec: DbSpec;
  connectionEnv?: PreviewEnvMap;
  mail?: MailSpec;
  roles: DbRolesMode;
};

/**
 * One validation pipeline for db + env: parse the db block, enforce the
 * postgres gate, then parse and provider-scope the env map. A single call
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
  const parsed = parseDbSpec(body.db);
  if (!parsed.ok) {
    return {
      ok: false,
      status: 422,
      error: "invalid_db",
      detail: dbSpecIssueMessage(parsed.issue),
    };
  }
  const spec = normalizeDbSpec(parsed.value);
  if (spec.provider === "postgres" && !materialization.postgres) {
    return {
      ok: false,
      status: 500,
      error: "postgres_not_configured",
      detail: postgresNotConfiguredDetail(undefined, repo),
    };
  }
  const mailParsed = parseMailSpec(body.mail);
  if (!mailParsed.ok) {
    return {
      ok: false,
      status: 422,
      error: "invalid_mail",
      detail: mailSpecIssueMessage(mailParsed.issue),
    };
  }
  const mail = mailParsed.value;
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
  const connectionEnv = parsePreviewEnvForProvider(body.env, spec.provider);
  if (!connectionEnv.ok) {
    if (connectionEnv.issue.code === "env_requires_provider") {
      return {
        ok: false,
        status: 422,
        error: "invalid_env_for_provider",
        detail: previewEnvIssueMessage("preview.env", connectionEnv.issue),
      };
    }
    if (connectionEnv.issue.code === "empty_env_target") {
      return { ok: false, status: 422, error: "invalid_env_target" };
    }
    return { ok: false, status: 422, error: connectionEnv.issue.code };
  }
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

function validateKvEnvEntries(
  entries: string[],
  opts: { max: number; tooMany: string; invalid: string },
): { ok: true } | { ok: false; error: string } {
  if (entries.length > opts.max) {
    return { ok: false, error: opts.tooMany };
  }
  for (const entry of entries) {
    if (entry.indexOf("=") <= 0) {
      return { ok: false, error: opts.invalid };
    }
  }
  return { ok: true };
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
  if (seedArg.length > MAX_SEED_ARG) {
    return { ok: false, error: "too_many_seed_arg" };
  }
  const envCheck = validateKvEnvEntries(seedEnv, {
    max: MAX_SEED_ENV,
    tooMany: "too_many_seed_env",
    invalid: "invalid_seed_env",
  });
  if (!envCheck.ok) return envCheck;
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
  const appEnv = body.app_env ?? [];
  const check = validateKvEnvEntries(appEnv, {
    max: MAX_APP_ENV,
    tooMany: "too_many_app_env",
    invalid: "invalid_app_env",
  });
  if (!check.ok) return check;
  return { ok: true, value: appEnv };
}

export function resolveServicesRequest(
  body: Pick<DeployModel.DeployPost["Body"], "services">,
):
  | { ok: true; value: PreviewServiceSpec[] | undefined }
  | { ok: false; error: string; detail?: string } {
  if (body.services === undefined) {
    return { ok: true, value: undefined };
  }
  const raw = body.services;
  if (raw.length > MAX_SERVICES) {
    return { ok: false, error: "too_many_services" };
  }
  const seen = new Set<string>();
  const out: PreviewServiceSpec[] = [];
  for (const [index, entry] of raw.entries()) {
    const name = entry.name.trim();
    const image = entry.image.trim();
    if (!name || !image) {
      return { ok: false, error: "invalid_service" };
    }
    if (validateServiceName(name)) {
      return { ok: false, error: "invalid_service_name" };
    }
    if (seen.has(name)) {
      return { ok: false, error: "duplicate_service_name" };
    }
    seen.add(name);
    const hostname = entry.hostname?.trim();
    const rawPath = entry.path?.trim();
    let path: string | undefined;
    if (rawPath != null && rawPath !== "") {
      const parsedPath = parseServicePath(rawPath);
      if (!parsedPath.ok) {
        return {
          ok: false,
          error: "invalid_service_path",
          detail: servicePathIssueMessage(`preview.services[${index}].path`, parsedPath.issue),
        };
      }
      path = parsedPath.value;
    }
    const spec: PreviewServiceSpec = { name, image };
    if (hostname) {
      if (!validateHostname(hostname).ok) {
        return { ok: false, error: "invalid_service_hostname" };
      }
      spec.hostname = hostname;
    }
    if (path) spec.path = path;
    if (entry.port !== undefined) {
      if (!isServicePort(entry.port)) {
        return { ok: false, error: "invalid_service_port" };
      }
      spec.port = entry.port;
    }
    const parsedEnv = parseServiceEnvMap(entry.env);
    if (!parsedEnv.ok) {
      return { ok: false, error: "invalid_service_env" };
    }
    if (parsedEnv.value !== undefined) spec.env = parsedEnv.value;
    const parsedLabels = parseLabelMap(entry.labels);
    if (!parsedLabels.ok) {
      return {
        ok: false,
        error: "invalid_service_labels",
        detail: labelIssueMessage(`preview.services[${index}].labels`, parsedLabels.issue),
      };
    }
    if (parsedLabels.value !== undefined) spec.labels = parsedLabels.value;
    out.push(spec);
  }
  return { ok: true, value: out };
}

export function resolvePreviewAuthRequest(
  body: Pick<DeployModel.DeployPost["Body"], "auth">,
  gatewayPreviewAuth: { address: string } | undefined,
  repo: string,
):
  | { ok: true; value: PreviewAuthSpec | undefined }
  | { ok: false; status: number; error: string; detail?: string } {
  const parsed = parsePreviewAuthSpec(body.auth);
  if (!parsed.ok) {
    return {
      ok: false,
      status: 422,
      error: "invalid_auth",
      detail: authSpecIssueMessage(parsed.issue),
    };
  }
  if (previewAuthMode(parsed.value) === "link" && !gatewayPreviewAuth) {
    return {
      ok: false,
      status: 500,
      error: "preview_auth_not_configured",
      detail: previewAuthNotConfiguredDetail(repo),
    };
  }
  return { ok: true, value: parsed.value };
}

export function resolvePreviewLabelsRequest(
  body: Pick<DeployModel.DeployPost["Body"], "labels">,
): { ok: true; value: PreviewLabels | undefined } | { ok: false; error: string; detail?: string } {
  if (body.labels === undefined) {
    return { ok: true, value: undefined };
  }
  const parsed = parseLabelMap(body.labels);
  if (!parsed.ok) {
    return {
      ok: false,
      error: "invalid_labels",
      detail: labelIssueMessage("preview.labels", parsed.issue),
    };
  }
  return { ok: true, value: parsed.value };
}

export function resolvePreviewVolumesRequest(
  body: Pick<DeployModel.DeployPost["Body"], "volumes">,
  spec: DbSpec,
): { ok: true; value: string[] } | { ok: false; error: string; detail?: string } {
  const parsed = parsePreviewVolumes(body.volumes, spec);
  if (parsed.ok) return parsed;
  return {
    ok: false,
    error: "invalid_volumes",
    detail: previewVolumeIssueMessage("preview.volumes", parsed.issue),
  };
}

export function resolveGovernanceRequest(
  body: Pick<DeployModel.DeployPost["Body"], "ttl" | "idle_teardown">,
): { ok: true; value: GovernanceManifest } | { ok: false; error: string; detail?: string } {
  const ttl = parsePreviewGovernanceField(body.ttl);
  if (!ttl.ok) {
    return {
      ok: false,
      error: "invalid_ttl",
      detail: governanceIssueMessage("preview.ttl", ttl.raw),
    };
  }
  const idle = parsePreviewGovernanceField(body.idle_teardown);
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
  if (!validateHostname(hostname).ok) {
    return failure(422, "invalid_hostname");
  }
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
  const health = resolveHealthSpec(body.health);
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
