import type { GovernanceConfig } from "@sprout/preview-env";
import {
  authSpecIssueMessage,
  type DbRolesMode,
  type DbSpec,
  dbRolesIssueMessage,
  dbSpecIssueMessage,
  type GovernanceManifest,
  governanceIssueMessage,
  type HealthRequest,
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
import { t } from "elysia";
import { resolveLabelCollisions } from "../app-deployment/label-collisions.ts";
import { wildcardSuffix } from "../app-deployment/labels.ts";
import { previewAccessForKeys } from "../app-deployment/preview-auth.ts";
import type { SeedImageSpec } from "../app-deployment/seed.ts";
import type { AuthContext } from "../auth/middleware.ts";
import {
  mailNotConfiguredDetail,
  postgresNotConfiguredDetail,
  previewAuthNotConfiguredDetail,
} from "../config.ts";
import { repos } from "../infrastructure/db/schema.ts";
import { checkDeployAdmission } from "../preview/admission.ts";
import { acceptAsyncDeploy, runAsyncDeploy } from "../preview/async-deploy.ts";
import { parseBringUpPlan } from "../preview/bring-up.ts";
import { type LifecycleDeps, type PreviewSnapshot, teardownPreview } from "../preview/lifecycle.ts";
import { type PreviewMaterializationCtx, resolvePreviewPlan } from "../preview/runtime.ts";
import { presentPreviewSnapshot } from "../preview/snapshot.ts";
import { validatePreviewIdentity, validateServiceName } from "../preview-db/names.ts";
import type { TelemetryDeployHook } from "../telemetry/contract.ts";
import { mapResult, requirePreviewTarget, requireReadablePreviewRow } from "./result-map.ts";

const healthBody = t.Object({
  path: t.String({ minLength: 1 }),
  interval: t.String({ minLength: 1 }),
  timeout: t.String({ minLength: 1 }),
  expect: t.Number(),
});

const serviceBody = t.Object({
  name: t.String({ minLength: 1 }),
  image: t.String({ minLength: 1 }),
  hostname: t.Optional(t.String({ minLength: 1 })),
  path: t.Optional(t.String({ minLength: 1 })),
  port: t.Optional(t.Integer({ minimum: 1, maximum: 65535 })),
  env: t.Optional(t.Record(t.String(), t.String())),
  labels: t.Optional(t.Record(t.String(), t.String())),
});

const MAX_SEED_ENV = 16;
const MAX_SEED_ARG = 16;
const MAX_APP_ENV = 32;

const dbBody = t.Object({
  provider: t.Optional(t.String()),
  path: t.Optional(t.String()),
  file: t.Optional(t.String()),
  roles: t.Optional(t.String()),
});

const mailBody = t.Union([
  t.String(),
  t.Object({
    mode: t.Optional(t.String()),
    from: t.Optional(t.String()),
  }),
]);

const authBody = t.Union([
  t.String(),
  t.Object({
    mode: t.Optional(t.String()),
  }),
]);

export const deployBody = t.Object({
  canonical_repo_id: t.String({ minLength: 1 }),
  pr_id: t.Number(),
  slug: t.String({ minLength: 1 }),
  hostname: t.String({ minLength: 1 }),
  app_image: t.String({ minLength: 1 }),
  env: t.Optional(t.Record(t.String(), t.String())),
  db: t.Optional(dbBody),
  mail: t.Optional(mailBody),
  auth: t.Optional(authBody),
  health: t.Optional(healthBody),
  seed_image: t.Optional(t.String({ minLength: 1 })),
  seed_env: t.Optional(t.Array(t.String())),
  seed_arg: t.Optional(t.Array(t.String())),
  app_env: t.Optional(t.Array(t.String())),
  services: t.Optional(t.Array(serviceBody)),
  labels: t.Optional(t.Record(t.String(), t.String())),
  volumes: t.Optional(t.Array(t.String())),
  reseed: t.Optional(t.Boolean()),
  ttl: t.Optional(t.String({ minLength: 1 })),
  idle_teardown: t.Optional(t.String({ minLength: 1 })),
});

export const teardownBody = t.Object({
  canonical_repo_id: t.String({ minLength: 1 }),
  pr_id: t.Number(),
});

export const previewQuery = t.Object({
  canonical_repo_id: t.String({ minLength: 1 }),
  pr_id: t.String({ minLength: 1 }),
});

export type DeployBody = {
  canonical_repo_id: string;
  pr_id: number;
  slug: string;
  hostname: string;
  app_image: string;
  env?: Record<string, string>;
  db?: { provider?: string; path?: string; file?: string; roles?: string };
  mail?: string | { mode?: string; from?: string };
  auth?: string | { mode?: string };
  health?: HealthRequest;
  seed_image?: string;
  seed_env?: string[];
  seed_arg?: string[];
  app_env?: string[];
  services?: PreviewServiceSpec[];
  labels?: PreviewLabels;
  volumes?: string[];
  reseed?: boolean;
  ttl?: string;
  idle_teardown?: string;
};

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
  body: Pick<DeployBody, "db" | "env" | "mail">,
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
  body: Pick<DeployBody, "seed_image" | "seed_env" | "seed_arg" | "health" | "reseed">,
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
  body: Pick<DeployBody, "app_env">,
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
  body: Pick<DeployBody, "services">,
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
  body: Pick<DeployBody, "auth">,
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
  body: Pick<DeployBody, "labels">,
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
  body: Pick<DeployBody, "volumes">,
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
  body: Pick<DeployBody, "ttl" | "idle_teardown">,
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

export type TeardownBody = {
  canonical_repo_id: string;
  pr_id: number;
};

export type PreviewQuery = {
  canonical_repo_id: string;
  pr_id: string;
};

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

/** Single 422 mapper for the request resolvers below. */
function unprocessable(
  set: { status?: number | string },
  result: { error: string; detail?: string },
): { error: string; detail?: string } {
  set.status = 422;
  return result.detail != null
    ? { error: result.error, detail: result.detail }
    : { error: result.error };
}

export function deploy(
  deps: LifecycleDeps & {
    materialization: PreviewMaterializationCtx;
    telemetry: TelemetryDeployHook;
    governance: GovernanceConfig;
  },
) {
  return async ({
    body,
    auth,
    set,
  }: {
    body: DeployBody;
    auth: AuthContext | null;
    set: { status?: number | string };
  }): Promise<(PreviewSnapshot & { superseded?: true }) | { error: string; detail?: string }> => {
    const target = requirePreviewTarget(auth, body.canonical_repo_id, body.pr_id);
    if (!target.ok) return mapResult(target, set);
    const deploySpecs = resolveDeploySpecs(body, deps.materialization, target.value.repo);
    if (!deploySpecs.ok) {
      set.status = deploySpecs.status;
      return deploySpecs.detail
        ? { error: deploySpecs.error, detail: deploySpecs.detail }
        : { error: deploySpecs.error };
    }
    const identityErr = validatePreviewIdentity(
      body.slug,
      target.value.prId,
      deploySpecs.value.roles,
    );
    if (identityErr) {
      set.status = 422;
      return { error: identityErr };
    }
    const hostname = body.hostname.trim();
    if (!validateHostname(hostname).ok) {
      set.status = 422;
      return { error: "invalid_hostname" };
    }
    const [registered] = await deps.db
      .select({ slug: repos.slug })
      .from(repos)
      .where(eq(repos.canonicalId, target.value.repo))
      .limit(1);
    if (registered) {
      if (registered.slug !== body.slug) {
        set.status = 422;
        return {
          error: "slug_not_owned",
          detail: `repo is registered with slug "${registered.slug}"`,
        };
      }
    } else if (auth?.scope === "deploy") {
      set.status = 500;
      return {
        error: "repo_not_registered",
        detail: "deploy token has no registered repo slug",
      };
    }
    const seed = resolveSeedRequest(body, deploySpecs.value.spec.provider);
    if (!seed.ok) {
      return unprocessable(set, seed);
    }
    const appEnv = resolveAppEnvRequest(body);
    if (!appEnv.ok) {
      set.status = 422;
      return { error: appEnv.error };
    }
    const services = resolveServicesRequest(body);
    if (!services.ok) {
      return unprocessable(set, services);
    }
    const wildcardGate = resolveWildcardHostnameGate({
      hostname,
      services: services.value,
      wildcard: deps.materialization.traefikTls?.wildcard === true,
    });
    if (!wildcardGate.ok) {
      return unprocessable(set, wildcardGate);
    }
    const labels = resolvePreviewLabelsRequest(body);
    if (!labels.ok) {
      return unprocessable(set, labels);
    }
    const access = resolvePreviewAuthRequest(
      body,
      deps.materialization.previewAuth,
      target.value.repo,
    );
    if (!access.ok) {
      set.status = access.status;
      return access.detail
        ? { error: access.error, detail: access.detail }
        : { error: access.error };
    }
    const volumes = resolvePreviewVolumesRequest(body, deploySpecs.value.spec);
    if (!volumes.ok) {
      return unprocessable(set, volumes);
    }
    const governance = resolveGovernanceRequest(body);
    if (!governance.ok) {
      return unprocessable(set, governance);
    }
    const admission = await checkDeployAdmission(
      deps.db,
      { repo: target.value.repo, prId: target.value.prId },
      deps.governance,
      governance.value,
    );
    if (!admission.ok) return mapResult(admission, set);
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
      set.status = 422;
      return { error: collisions.error, detail: collisions.detail };
    }
    const health = resolveHealthSpec(body.health);
    if (!health.ok) {
      set.status = 422;
      return { error: health.issue.code };
    }

    const input = {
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
    const accepted = await acceptAsyncDeploy(deps, input);
    if (!accepted.ok) return mapResult(accepted, set);

    set.status = 202;
    if (accepted.value.launch) {
      // The claimed row carries the stored plan, so the background deploy
      // reports it without a second row read.
      const plan = parseBringUpPlan(accepted.value.row.bringUpPlan);
      void runAsyncDeploy(deps, input, plan);
    }
    const snapshot = presentPreviewSnapshot(
      accepted.value.row,
      deps.materialization.mail?.uiUrl,
      deps.legacyTtlMs,
    );
    if (accepted.value.superseded) {
      return { ...snapshot, superseded: true };
    }
    return snapshot;
  };
}

export function getPreview(deps: LifecycleDeps, mailboxUrl: string | undefined) {
  return async ({
    query,
    auth,
    set,
  }: {
    query: PreviewQuery;
    auth: AuthContext | null;
    set: { status?: number | string };
  }) => {
    const result = await requireReadablePreviewRow(
      deps,
      auth,
      query.canonical_repo_id,
      query.pr_id,
    );
    if (!result.ok) return mapResult(result, set);
    return presentPreviewSnapshot(result.value, mailboxUrl, deps.legacyTtlMs);
  };
}

export function teardown(deps: LifecycleDeps) {
  return async ({
    body,
    auth,
    set,
  }: {
    body: TeardownBody;
    auth: AuthContext | null;
    set: { status?: number | string };
  }) => {
    const target = requirePreviewTarget(auth, body.canonical_repo_id, body.pr_id);
    if (!target.ok) return mapResult(target, set);

    return mapResult(
      await teardownPreview(deps, {
        repo: target.value.repo,
        prId: target.value.prId,
      }),
      set,
    );
  };
}
