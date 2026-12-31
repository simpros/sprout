import { Elysia } from "elysia";
import {
  type Config,
  configSummary,
  governanceUnboundedWarning,
  loadConfig,
  traefikWildcardWarning,
} from "./env.ts";
import { bindPreviewOps, type PreviewAppOps } from "./libs/app-deployment/ops.ts";
import { bootstrapAdminToken } from "./libs/auth/bootstrap-admin.ts";
import { connectState, type StateDb } from "./libs/db/client.ts";
import { createDockerEngineClient } from "./libs/docker/engine.ts";
import { bindPreviewDataVolumes, type PreviewDataVolumes } from "./libs/preview/data-volumes.ts";
import type { LifecycleDeps } from "./libs/preview/lifecycle.ts";
import { buildMaterializationCtx, type PreviewMaterializationCtx } from "./libs/preview/runtime.ts";
import { createPostgresPreviewDb } from "./libs/preview-db/postgres.ts";
import type { PreviewDbRouter } from "./libs/preview-db/routing.ts";
import { createRoutingPreviewDb } from "./libs/preview-db/routing.ts";
import { createSqlitePreviewDb } from "./libs/preview-db/sqlite.ts";
import { stubNotImplemented } from "./libs/result-map.ts";
import { NO_TELEMETRY, type TelemetryDeployHook } from "./libs/telemetry/contract.ts";
import { createTelemetryReporter } from "./libs/telemetry/reporter.ts";
import { authPlugin, requireAuth } from "./plugins/auth.ts";
import { createTraces, type TracesHandle } from "./plugins/traces.ts";
import { adminTokensRoutes } from "./routes/admin-tokens/index.ts";
import { dashboardRoutes } from "./routes/dashboard/index.ts";
import { deployRoutes } from "./routes/deploy/index.ts";
import { healthRoutes } from "./routes/health/index.ts";
import { introspectionRoutes } from "./routes/introspection/index.ts";
import { previewAccessInternalRoutes, previewAccessRoutes } from "./routes/preview-access/index.ts";
import { previewLogsRoutes } from "./routes/preview-logs/index.ts";
import { runMigrations } from "./scripts/migrate.ts";

export type ServerDeps = {
  config: Config;
  db: StateDb;
  previewDb: PreviewDbRouter;
  app: PreviewAppOps;
  dataVolumes: PreviewDataVolumes;
  materialization: PreviewMaterializationCtx;
  telemetry?: TelemetryDeployHook;
  tracesPlugin?: TracesHandle["plugin"];
};

export function createApp(deps: ServerDeps) {
  const lifecycle: LifecycleDeps = {
    db: deps.db,
    previewDb: deps.previewDb,
    app: deps.app,
    dataVolumes: deps.dataVolumes,
    legacyTtlMs: deps.config.legacyTtlMs,
  };
  const deployDeps = {
    ...lifecycle,
    materialization: deps.materialization,
    telemetry: deps.telemetry ?? NO_TELEMETRY,
    governance: deps.config.governance,
  };
  const mailboxUrl = deps.materialization.mail?.uiUrl;
  const accessDeps = {
    db: deps.db,
    ...(deps.materialization.previewAuth ? { previewAuth: deps.materialization.previewAuth } : {}),
  };
  const base = new Elysia()
    .use(deps.tracesPlugin ?? new Elysia())
    .use(healthRoutes)
    .use(previewAccessInternalRoutes(accessDeps));
  if (deps.config.dashboard.enabled) {
    // The page is HTML behind basic auth, so its routes stay out of the Eden surface.
    base.use(
      dashboardRoutes({
        db: deps.db,
        dashboard: deps.config.dashboard,
        mailboxUrl,
        extraGitlabHosts: deps.config.extraGitlabHosts,
      }),
    );
  }
  const v1 = new Elysia({ prefix: "/v1" })
    .use(authPlugin(deps.db))
    .onBeforeHandle(requireAuth)
    .use(adminTokensRoutes(deps.db))
    .use(
      introspectionRoutes({
        ...lifecycle,
        mailboxUrl,
        legacyTtlMs: deps.config.legacyTtlMs,
      }),
    )
    .use(previewAccessRoutes(accessDeps))
    .use(previewLogsRoutes(lifecycle))
    .use(deployRoutes(deployDeps))
    .all("/*", stubNotImplemented);
  return base.use(v1);
}

export type App = ReturnType<typeof createApp>;

export type ProductionServer = {
  app: App;
  config: Config;
  db: StateDb;
  previewDb: PreviewDbRouter;
  previewApp: PreviewAppOps;
  dataVolumes: PreviewDataVolumes;
};

export async function createProductionServer(): Promise<ProductionServer> {
  const config = loadConfig();
  console.log("sprout starting", configSummary(config));
  const unbounded = governanceUnboundedWarning(config);
  if (unbounded) console.warn(unbounded);
  const wildcardWarning = traefikWildcardWarning(config);
  if (wildcardWarning) console.warn(wildcardWarning);

  const traces = createTraces(config);

  const { sql, db } = connectState(config.stateDbPath);
  await runMigrations(sql);

  await bootstrapAdminToken(db, config.adminToken, config.adminTokenPath);

  const docker = createDockerEngineClient({
    registryPullAuth: config.registryPullAuth,
  });

  // Only this wiring decides which database adapters exist; per-deploy
  // dispatch lives in the PreviewDb / plan-resolution seam modules.
  const postgresDb = config.postgres
    ? createPostgresPreviewDb({
        url: config.postgres.url,
        previewRole: config.postgres.user,
        previewPassword: config.postgres.password,
      })
    : undefined;
  if (postgresDb) await postgresDb.ensurePreviewRole();

  const previewDb = createRoutingPreviewDb({
    postgres: postgresDb,
    sqlite: createSqlitePreviewDb(docker),
  });

  // The single materialization input every deploy resolves its plan from.
  // Postgres presence lives only here; the deploy gate reads ctx.postgres.
  // Mail presence lives only here too; it never provisions, only injects.
  const materialization = buildMaterializationCtx(config);

  const previewApp = bindPreviewOps({
    docker,
    previewPortDefault: config.previewPortDefault,
    seedTimeoutMs: config.seedTimeout * 1000,
  });
  const dataVolumes = bindPreviewDataVolumes(docker);

  const telemetry = createTelemetryReporter({
    config,
    db,
    stateDbPath: config.stateDbPath,
  });
  console.log(`telemetry ${telemetry.describe()}`);
  telemetry.startHeartbeat();

  const app = createApp({
    config,
    db,
    previewDb,
    app: previewApp,
    dataVolumes,
    materialization,
    telemetry,
    ...(traces.plugin ? { tracesPlugin: traces.plugin } : {}),
  });

  return { app, config, db, previewDb, previewApp, dataVolumes };
}
