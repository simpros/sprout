import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GovernanceConfig } from "@sprout/preview-env";
import { createApp } from "./app.ts";
import { testConfig } from "./env.fixtures.ts";
import type { DashboardConfig, MailConfig, PostgresConfig, PreviewAuthConfig } from "./env.ts";
import type { HealthClock, HealthProbe } from "./libs/app-deployment/health.ts";
import type { TraefikForwardAuth, TraefikTls } from "./libs/app-deployment/labels.ts";
import {
  type BindPreviewOpsDeps,
  bindPreviewOps,
  type PreviewAppOps,
} from "./libs/app-deployment/ops.ts";
import { ensureAdminToken } from "./libs/auth/store.ts";
import { connectState, type StateDb } from "./libs/db/client.ts";
import { createFakeDockerClient, type FakeDockerClient } from "./libs/docker/fake.ts";
import type { PreviewDocker } from "./libs/docker/port.ts";
import { bindPreviewDataVolumes } from "./libs/preview/data-volumes.ts";
import { governanceConfig } from "./libs/preview/governance-fixtures.ts";
import type { PreviewMaterializationCtx } from "./libs/preview/runtime.ts";
import { createFakePreviewDb } from "./libs/preview-db/fake.ts";
import type { PreviewDbRouter } from "./libs/preview-db/routing.ts";
import { NO_TELEMETRY, type TelemetryDeployHook } from "./libs/telemetry/contract.ts";
import type { TracesHandle } from "./plugins/traces.ts";
import { runMigrations } from "./scripts/migrate.ts";

export type TestDb = {
  db: StateDb;
  cleanup: () => Promise<void>;
};

export type TestApp = {
  app: ReturnType<typeof createApp>;
  db: StateDb;
  adminToken: string;
  previewDb: PreviewDbRouter;
  docker: FakeDockerClient | PreviewDocker;
  cleanup: () => Promise<void>;
};

const defaultOpsDeps: Omit<BindPreviewOpsDeps, "docker"> = {
  previewPortDefault: 8080,
  seedTimeoutMs: 180_000,
};

const defaultTestPostgres: PostgresConfig = {
  url: "postgres://sprout_preview:preview-secret@postgres:5432/sprout",
  host: "postgres",
  port: 5432,
  user: "sprout_preview",
  password: "preview-secret",
  network: "sprout-postgres",
};

export function bindTestPreviewApp(
  docker: PreviewDocker,
  opsDeps?: Partial<Omit<BindPreviewOpsDeps, "docker">>,
): PreviewAppOps {
  return bindPreviewOps({
    docker,
    ...defaultOpsDeps,
    ...opsDeps,
  });
}

let migratedTemplate: Promise<Uint8Array> | undefined;

// Held in memory rather than on disk: bun test never fires process "exit",
// so a template file could not be cleaned up.
function migratedTemplateBytes(): Promise<Uint8Array> {
  migratedTemplate ??= (async () => {
    const dir = mkdtempSync(join(tmpdir(), "sprout-template-"));
    try {
      const path = join(dir, "template.db");
      const { sql } = connectState(path);
      try {
        await runMigrations(sql);
      } finally {
        await sql.close();
      }
      return readFileSync(path);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
  return migratedTemplate;
}

export async function createTestDb(): Promise<TestDb> {
  const template = await migratedTemplateBytes();
  const dir = mkdtempSync(join(tmpdir(), "sprout-auth-"));
  const path = join(dir, "state.db");
  writeFileSync(path, template);
  const { sql, db } = connectState(path);
  return {
    db,
    cleanup: async () => {
      await sql.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const defaultHealthProbe: HealthProbe = {
  async getStatus() {
    return 200;
  },
};

export async function createTestApp(
  options:
    | {
        adminToken?: string;
        previewDb?: PreviewDbRouter;
        docker?: PreviewDocker;
        replaceDeps?: Partial<Omit<BindPreviewOpsDeps, "docker">>;
        traefikTls?: TraefikTls;
        traefikForwardAuth?: TraefikForwardAuth;
        healthProbe?: HealthProbe;
        healthClock?: HealthClock;
        postgres?: PostgresConfig;
        mail?: MailConfig;
        previewAuth?: PreviewAuthConfig;
        dashboard?: DashboardConfig;
        extraGitlabHosts?: ReadonlySet<string>;
        telemetry?: TelemetryDeployHook;
        tracesPlugin?: TracesHandle["plugin"];
        governance?: GovernanceConfig;
        legacyTtlMs?: number;
      }
    | string = {},
): Promise<TestApp> {
  const opts = typeof options === "string" ? { adminToken: options } : options;
  const adminToken = opts.adminToken ?? "test-admin-token";
  const previewDb = opts.previewDb ?? createFakePreviewDb();
  const docker = opts.docker ?? createFakeDockerClient();
  const { db, cleanup } = await createTestDb();
  await ensureAdminToken(db, adminToken);
  // Postgres presence lives only on the materialization context: an explicit
  // `postgres: undefined` opts into a sqlite-only gateway with no pg block.
  const pg = "postgres" in opts ? opts.postgres : defaultTestPostgres;
  const mail = "mail" in opts ? opts.mail : undefined;
  const previewAuth = "previewAuth" in opts ? opts.previewAuth : undefined;
  // The Traefik policy lives only on the materialization context: the
  // deploy route validates adopter labels against it and forwards it
  // per-deploy into the container inputs, so ops take no policy of their own.
  const traefikTls = opts.traefikTls;
  const traefikForwardAuth = opts.traefikForwardAuth;
  const appOps = bindTestPreviewApp(docker, {
    ...opts.replaceDeps,
    healthProbe: opts.healthProbe ?? defaultHealthProbe,
    healthClock: opts.healthClock,
  });
  const materialization: PreviewMaterializationCtx = {
    traefikNetwork: "sprout-traefik",
    ...(pg
      ? {
          postgres: {
            pg: {
              host: pg.host,
              port: pg.port,
              user: pg.user,
              password: pg.password,
            },
            network: pg.network,
          },
        }
      : {}),
    ...(mail ? { mail } : {}),
    ...(previewAuth ? { previewAuth } : {}),
    ...(traefikTls ? { traefikTls } : {}),
    ...(traefikForwardAuth ? { traefikForwardAuth } : {}),
  };
  const dataVolumes = bindPreviewDataVolumes(docker);
  return {
    app: createApp({
      config: testConfig({
        ...(opts.dashboard !== undefined ? { dashboard: opts.dashboard } : {}),
        ...(opts.extraGitlabHosts !== undefined ? { extraGitlabHosts: opts.extraGitlabHosts } : {}),
        governance: opts.governance ?? governanceConfig(),
        legacyTtlMs: opts.legacyTtlMs ?? 72 * 3600_000,
      }),
      db,
      previewDb,
      app: appOps,
      dataVolumes,
      materialization,
      telemetry: opts.telemetry ?? NO_TELEMETRY,
      ...(opts.tracesPlugin ? { tracesPlugin: opts.tracesPlugin } : {}),
    }),
    db,
    adminToken,
    previewDb,
    docker,
    cleanup,
  };
}

export function bearer(token: string): HeadersInit {
  return { authorization: `Bearer ${token}` };
}

export const TEST_REPO = "https://github.com/org/repo";
export const TEST_APP_IMAGE = "ghcr.io/org/myapp:sha-abc";
const TEST_HOSTNAME = "pr-42.myapp.preview.example.com";

export function deployBody(overrides: Record<string, unknown> = {}) {
  return {
    canonical_repo_id: TEST_REPO,
    pr_id: 42,
    slug: "myapp",
    hostname: TEST_HOSTNAME,
    app_image: TEST_APP_IMAGE,
    ...overrides,
  };
}

export async function postDeployToken(
  app: TestApp,
  body: { canonical_repo_id: string; slug: string },
) {
  const res = await app.app.handle(
    new Request("http://localhost/v1/admin/tokens", {
      method: "POST",
      headers: {
        ...bearer(app.adminToken),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: await res.json() };
}

function snapshotDeployOutcome(data: Record<string, unknown>): "ready" | "failed" | "pending" {
  if (typeof data.last_error === "string") return "failed";
  if (data.status === "failed") return "failed";
  if (
    data.status === "running" &&
    typeof data.preview_url === "string" &&
    data.preview_url.length > 0
  ) {
    return "ready";
  }
  return "pending";
}

export async function postDeployAndSettle(
  app: TestApp,
  token: string,
  body: Record<string, unknown>,
): Promise<{
  acceptStatus: number;
  settleStatus: number;
  outcome: "ready" | "failed" | "rejected";
  body: Record<string, unknown>;
}> {
  const res = await app.app.handle(
    new Request("http://localhost/v1/deploy", {
      method: "POST",
      headers: {
        ...bearer(token),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
  const acceptStatus = res.status;
  const json: unknown = await res.json();
  const asRecord = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : { value };
  if (acceptStatus !== 202) {
    return {
      acceptStatus,
      settleStatus: acceptStatus,
      outcome: "rejected",
      body: asRecord(json),
    };
  }

  const repo = String(body.canonical_repo_id);
  const prId = Number(body.pr_id);

  for (let i = 0; i < 500; i++) {
    const poll = await app.app.handle(
      new Request(
        `http://localhost/v1/preview?canonical_repo_id=${encodeURIComponent(repo)}&pr_id=${prId}`,
        { headers: bearer(token) },
      ),
    );
    const pollBody = asRecord(await poll.json());
    if (poll.status === 200) {
      const outcome = snapshotDeployOutcome(pollBody);
      if (outcome === "ready") {
        return {
          acceptStatus,
          settleStatus: 200,
          outcome,
          body: pollBody,
        };
      }
      if (outcome === "failed") {
        return {
          acceptStatus,
          settleStatus: acceptStatus,
          outcome,
          body: pollBody,
        };
      }
    } else if (poll.status >= 400) {
      return {
        acceptStatus,
        settleStatus: poll.status,
        outcome: "rejected",
        body: pollBody,
      };
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`deploy did not settle for ${repo} pr=${prId}; last=${JSON.stringify(json)}`);
}

export type { FakeDockerClient };
