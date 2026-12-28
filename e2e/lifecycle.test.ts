import { createApiClient } from "@sprout/api-client";
import { previewDbName } from "@sprout/preview-db";
import { describe, expect, test } from "bun:test";
import {
  COMPOSE_E2E_ENV_PATH,
  e2eConfig,
  parseEnvFile,
  requireComposeEnv,
} from "./harness/config.ts";
import { containerEnv, envMap, previewAppContainerName } from "./harness/docker.ts";
import { companionRoleExists, waitForPreviewRunning } from "./harness/stack.ts";

const enabled = process.env.SPROUT_E2E_MANAGED === "1";

const APP_IMAGE = "nginx:alpine";

const REMAP = {
  PGHOST: "DATABASE_HOST",
  PGUSER: "DATABASE_USER",
  PGPASSWORD: "DATABASE_PASSWORD",
} as const;

type PreviewApiClient = ReturnType<typeof createApiClient>;

async function deployPreview(
  client: PreviewApiClient,
  opts: {
    prId: number;
    hostname: string;
    db: { provider: "postgres"; roles: "dual" | "single" };
    env?: Record<string, string>;
  },
): Promise<void> {
  const deployed = await client.v1.deploy.post({
    canonical_repo_id: e2eConfig.canonicalRepoId,
    pr_id: opts.prId,
    slug: e2eConfig.slug,
    hostname: opts.hostname,
    app_image: APP_IMAGE,
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    db: opts.db,
    health: {
      path: "/",
      interval: "2s",
      timeout: "90s",
      expect: 200,
    },
  });
  expect(deployed.error).toBeNull();
  expect(deployed.status).toBe(202);
}

describe.skipIf(!enabled)("preview lifecycle", () => {
  test("dual deploy with preview.env remap exposes adopter names on the app container", async () => {
    const composeEnv = parseEnvFile(COMPOSE_E2E_ENV_PATH);
    const expectedHost = requireComposeEnv(composeEnv, "SPROUT_PG_HOST");
    const expectedUser = requireComposeEnv(composeEnv, "SPROUT_PG_USER");
    const expectedPort = requireComposeEnv(composeEnv, "SPROUT_PG_PORT");

    const admin = createApiClient(e2eConfig.gatewayUrl, {
      headers: { authorization: `Bearer ${e2eConfig.adminToken}` },
    });
    const minted = await admin.v1.admin.tokens.post({
      canonical_repo_id: e2eConfig.canonicalRepoId,
      slug: e2eConfig.slug,
    });
    expect(minted.status).toBe(201);
    expect(minted.data?.token).toBeTruthy();
    const deployToken = minted.data!.token;

    const client = createApiClient(e2eConfig.gatewayUrl, {
      headers: { authorization: `Bearer ${deployToken}` },
    });
    const prId = 55;
    const hostname = `pr-${prId}.e2e-remap.preview.example.com`;

    await deployPreview(client, {
      prId,
      hostname,
      env: { ...REMAP },
      db: { provider: "postgres", roles: "dual" },
    });
    await waitForPreviewRunning(client, e2eConfig.canonicalRepoId, prId);

    try {
      const name = previewAppContainerName(e2eConfig.slug, prId);
      const env = envMap(await containerEnv(name));

      expect(env.get("DATABASE_HOST")).toBe(expectedHost);
      expect(env.get("DATABASE_USER")).toBe(expectedUser);
      expect(env.has("DATABASE_PASSWORD")).toBe(true);
      expect(env.get("DATABASE_PASSWORD")).not.toBe("");

      expect(env.get("PGPORT")).toBe(expectedPort);
      expect(env.has("PGDATABASE")).toBe(true);
      expect(env.has("PGAPPUSER")).toBe(true);
      expect(env.has("PGAPPPASSWORD")).toBe(true);
      expect(env.get("PGAPPUSER")).toMatch(/_app$/);
      expect(env.has("PGHOST")).toBe(false);
      expect(env.has("PGUSER")).toBe(false);
      expect(env.has("PGPASSWORD")).toBe(false);

      const dbName = previewDbName(e2eConfig.slug, prId);
      expect(await companionRoleExists(dbName)).toBe(true);
    } finally {
      const torn = await client.v1.teardown.post({
        canonical_repo_id: e2eConfig.canonicalRepoId,
        pr_id: prId,
      });
      expect(torn.status).toBe(200);
    }
  });

  test("single deploy omits PGAPP* and creates no companion role", async () => {
    const admin = createApiClient(e2eConfig.gatewayUrl, {
      headers: { authorization: `Bearer ${e2eConfig.adminToken}` },
    });
    const minted = await admin.v1.admin.tokens.post({
      canonical_repo_id: e2eConfig.canonicalRepoId,
      slug: e2eConfig.slug,
    });
    expect(minted.status).toBe(201);
    const deployToken = minted.data!.token;

    const client = createApiClient(e2eConfig.gatewayUrl, {
      headers: { authorization: `Bearer ${deployToken}` },
    });
    const prId = 56;
    const hostname = `pr-${prId}.e2e-single.preview.example.com`;

    await deployPreview(client, {
      prId,
      hostname,
      db: { provider: "postgres", roles: "single" },
    });
    await waitForPreviewRunning(client, e2eConfig.canonicalRepoId, prId);

    try {
      const name = previewAppContainerName(e2eConfig.slug, prId);
      const env = envMap(await containerEnv(name));

      expect(env.has("PGDATABASE")).toBe(true);
      expect(env.has("PGAPPUSER")).toBe(false);
      expect(env.has("PGAPPPASSWORD")).toBe(false);

      const dbName = previewDbName(e2eConfig.slug, prId);
      expect(await companionRoleExists(dbName)).toBe(false);
    } finally {
      const torn = await client.v1.teardown.post({
        canonical_repo_id: e2eConfig.canonicalRepoId,
        pr_id: prId,
      });
      expect(torn.status).toBe(200);
    }
  });
});
