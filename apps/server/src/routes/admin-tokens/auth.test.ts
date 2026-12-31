import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createApp } from "../../app.ts";
import { testConfig } from "../../env.fixtures.ts";
import { ensureAdminToken, revokeToken } from "../../libs/auth/store.ts";
import { hashToken } from "../../libs/auth/tokens.ts";
import { repos } from "../../libs/db/schema.ts";
import { createFakeDockerClient } from "../../libs/docker/fake.ts";
import { bindPreviewDataVolumes } from "../../libs/preview/data-volumes.ts";
import { governanceConfig } from "../../libs/preview/governance-fixtures.ts";
import { createFakePreviewDb } from "../../libs/preview-db/fake.ts";
import { NO_TELEMETRY } from "../../libs/telemetry/contract.ts";
import {
  bearer,
  bindTestPreviewApp,
  createTestApp,
  createTestDb,
  postDeployToken,
  type TestApp,
  type TestDb,
} from "../../test-helpers.ts";

const REPO = "https://github.com/org/repo";

let testApp: TestApp | undefined;
let testDb: TestDb | undefined;

afterEach(async () => {
  await testApp?.cleanup();
  testApp = undefined;
  await testDb?.cleanup();
  testDb = undefined;
});

describe("createApp", () => {
  test("GET /healthz returns ok without auth", async () => {
    testApp = await createTestApp();
    const res = await testApp.app.handle(new Request("http://localhost/healthz"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  test("HEAD /healthz returns 200 without auth", async () => {
    testApp = await createTestApp();
    const res = await testApp.app.handle(
      new Request("http://localhost/healthz", { method: "HEAD" }),
    );
    expect(res.status).toBe(200);
  });
});

describe("bearer auth", () => {
  test("rejects missing token on /v1/* with 401", async () => {
    testApp = await createTestApp();
    const res = await testApp.app.handle(new Request("http://localhost/v1/admin/tokens"));
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    expect(await res.json()).toEqual({
      type: "unauthorized",
      code: "unauthorized",
      title: "Unauthorized",
      status: 401,
    });
  });

  test("rejects invalid token with 401", async () => {
    testApp = await createTestApp();
    const res = await testApp.app.handle(
      new Request("http://localhost/v1/admin/tokens", {
        headers: bearer("not-a-real-token"),
      }),
    );
    expect(res.status).toBe(401);
  });

  test("admin token lists tokens", async () => {
    testApp = await createTestApp();
    const res = await testApp.app.handle(
      new Request("http://localhost/v1/admin/tokens", {
        headers: bearer(testApp.adminToken),
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.tokens).toHaveLength(1);
    expect(body.tokens[0].scope).toBe("admin");
    expect(body.tokens[0].token).toBeUndefined();
  });

  test("creates deploy token bound to canonical repo and auto-registers repo", async () => {
    testApp = await createTestApp();
    const { status, body: created } = await postDeployToken(testApp, {
      canonical_repo_id: REPO,
      slug: "myapp",
    });
    expect(status).toBe(201);
    expect(created.scope).toBe("deploy");
    expect(created.canonical_repo_id).toBe(REPO);
    expect(typeof created.token).toBe("string");
    expect(created.token.length).toBeGreaterThan(10);
    expect(created.id).toBeDefined();

    const listRes = await testApp.app.handle(
      new Request("http://localhost/v1/admin/tokens", {
        headers: bearer(testApp.adminToken),
      }),
    );
    const listed = await listRes.json();
    const deploy = listed.tokens.find((t: { scope: string }) => t.scope === "deploy");
    expect(deploy).toBeDefined();
    expect(deploy.token).toBeUndefined();
    expect(deploy.canonical_repo_id).toBe(REPO);

    const [repo] = await testApp.db
      .select()
      .from(repos)
      .where(eq(repos.canonicalId, REPO))
      .limit(1);
    expect(repo?.slug).toBe("myapp");
  });

  test("rejects second deploy token with conflicting slug", async () => {
    testApp = await createTestApp();
    const first = await postDeployToken(testApp, {
      canonical_repo_id: REPO,
      slug: "myapp",
    });
    expect(first.status).toBe(201);

    const second = await postDeployToken(testApp, {
      canonical_repo_id: REPO,
      slug: "other",
    });
    expect(second.status).toBe(409);
    expect(second.body).toMatchObject({ code: "slug conflict" });
  });

  test("allows second deploy token with same slug", async () => {
    testApp = await createTestApp();
    const first = await postDeployToken(testApp, {
      canonical_repo_id: REPO,
      slug: "myapp",
    });
    const second = await postDeployToken(testApp, {
      canonical_repo_id: REPO,
      slug: "myapp",
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.token).not.toBe(first.body.token);
  });

  test("rejects unauthenticated unknown /v1 routes with 401", async () => {
    testApp = await createTestApp();
    const res = await testApp.app.handle(new Request("http://localhost/v1/unknown"));
    expect(res.status).toBe(401);
  });

  test("revokes token via DELETE /v1/admin/tokens/:id", async () => {
    testApp = await createTestApp();
    const { body: created } = await postDeployToken(testApp, {
      canonical_repo_id: REPO,
      slug: "myapp",
    });

    const deleteRes = await testApp.app.handle(
      new Request(`http://localhost/v1/admin/tokens/${created.id}`, {
        method: "DELETE",
        headers: bearer(testApp.adminToken),
      }),
    );
    expect(deleteRes.status).toBe(200);

    const useRes = await testApp.app.handle(
      new Request("http://localhost/v1/deploy", {
        headers: bearer(created.token),
      }),
    );
    expect(useRes.status).toBe(401);
  });

  test("rejects malformed token id and slug with validation problem documents", async () => {
    testApp = await createTestApp();
    const badId = await testApp.app.handle(
      new Request("http://localhost/v1/admin/tokens/not-a-token-hash", {
        method: "DELETE",
        headers: bearer(testApp.adminToken),
      }),
    );
    expect(badId.status).toBe(422);
    expect(badId.headers.get("content-type")).toBe("application/problem+json");
    expect(await badId.json()).toMatchObject({
      type: "validation",
      code: "validation",
      status: 422,
      on: "params",
      property: "/id",
    });

    const badSlug = await testApp.app.handle(
      new Request("http://localhost/v1/admin/tokens", {
        method: "POST",
        headers: { ...bearer(testApp.adminToken), "content-type": "application/json" },
        body: JSON.stringify({ canonical_repo_id: REPO, slug: "Bad_Slug" }),
      }),
    );
    expect(badSlug.status).toBe(422);
    expect(badSlug.headers.get("content-type")).toBe("application/problem+json");
    expect(await badSlug.json()).toMatchObject({
      type: "validation",
      code: "validation",
      status: 422,
      on: "body",
      property: "/slug",
    });
  });

  test("deploy token cannot call admin routes", async () => {
    testApp = await createTestApp();
    const { body } = await postDeployToken(testApp, {
      canonical_repo_id: REPO,
      slug: "myapp",
    });

    const res = await testApp.app.handle(
      new Request("http://localhost/v1/admin/tokens", {
        headers: bearer(body.token),
      }),
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    expect(await res.json()).toEqual({
      type: "forbidden",
      code: "forbidden",
      title: "Forbidden",
      status: 403,
    });
  });

  test("deploy token cannot call /v1/previews or /v1/doctor", async () => {
    testApp = await createTestApp();
    const { body } = await postDeployToken(testApp, {
      canonical_repo_id: REPO,
      slug: "myapp",
    });

    for (const path of ["/v1/previews", "/v1/doctor"]) {
      const res = await testApp.app.handle(
        new Request(`http://localhost${path}`, {
          headers: bearer(body.token),
        }),
      );
      expect(res.status).toBe(403);
    }
  });

  test("deploy token cannot call /v1/drop", async () => {
    testApp = await createTestApp();
    const { body } = await postDeployToken(testApp, {
      canonical_repo_id: REPO,
      slug: "myapp",
    });

    const res = await testApp.app.handle(
      new Request("http://localhost/v1/drop", {
        method: "POST",
        headers: {
          ...bearer(body.token),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          canonical_repo_id: REPO,
          pr_id: 1,
          yes: true,
        }),
      }),
    );
    expect(res.status).toBe(403);
  });

  test("admin token can reach non-admin /v1 routes", async () => {
    testApp = await createTestApp();
    const res = await testApp.app.handle(
      new Request("http://localhost/v1/deploy", {
        method: "POST",
        headers: {
          ...bearer(testApp.adminToken),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          canonical_repo_id: REPO,
          pr_id: 1,
          slug: "myapp",
          hostname: "pr-1.example.com",
          app_image: "ghcr.io/org/myapp:test",
        }),
      }),
    );
    expect(res.status).toBe(202);
  });

  test("deploy token can reach deploy routes", async () => {
    testApp = await createTestApp();
    const { body } = await postDeployToken(testApp, {
      canonical_repo_id: REPO,
      slug: "myapp",
    });

    const res = await testApp.app.handle(
      new Request("http://localhost/v1/deploy", {
        method: "POST",
        headers: {
          ...bearer(body.token),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          canonical_repo_id: REPO,
          pr_id: 1,
          slug: "myapp",
          hostname: "pr-1.example.com",
          app_image: "ghcr.io/org/myapp:test",
        }),
      }),
    );
    expect(res.status).toBe(202);
  });

  test("deploy token can run the reset sequence (teardown + deploy) without admin", async () => {
    testApp = await createTestApp();
    const { body } = await postDeployToken(testApp, {
      canonical_repo_id: REPO,
      slug: "myapp",
    });

    const torn = await testApp.app.handle(
      new Request("http://localhost/v1/teardown", {
        method: "POST",
        headers: {
          ...bearer(body.token),
          "content-type": "application/json",
        },
        body: JSON.stringify({ canonical_repo_id: REPO, pr_id: 1 }),
      }),
    );
    expect(torn.status).toBe(200);

    const deployed = await testApp.app.handle(
      new Request("http://localhost/v1/deploy", {
        method: "POST",
        headers: {
          ...bearer(body.token),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          canonical_repo_id: REPO,
          pr_id: 1,
          slug: "myapp",
          hostname: "pr-1.example.com",
          app_image: "ghcr.io/org/myapp:test",
        }),
      }),
    );
    expect(deployed.status).toBe(202);
  });
});

describe("problem document contract", () => {
  test("validation failures render Elysia's ValidationError problem document", async () => {
    testApp = await createTestApp();
    const res = await testApp.app.handle(
      new Request("http://localhost/v1/admin/tokens", {
        method: "POST",
        headers: { ...bearer(testApp.adminToken), "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(res.status).toBe(422);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    const body = await res.json();
    expect(body).toMatchObject({
      type: "validation",
      code: "validation",
      title: "Validation Error",
      status: 422,
      on: "body",
    });
    expect(body.errors[0].message).toBeString();
  });

  test("unhandled errors render a 500 problem document; production hides detail", async () => {
    const saved = process.env.NODE_ENV;
    try {
      testApp = await createTestApp();
      testApp.db.select = (() => {
        throw new Error("boom detail marker");
      }) as typeof testApp.db.select;
      const request = () =>
        testApp!.app.handle(
          new Request("http://localhost/v1/admin/tokens", {
            headers: bearer(testApp!.adminToken),
          }),
        );
      const dev = await request();
      expect(dev.status).toBe(500);
      expect(dev.headers.get("content-type")).toBe("application/problem+json");
      expect(await dev.json()).toEqual({
        type: "internal-server-error",
        code: "internal-server-error",
        title: "Internal Server Error",
        status: 500,
        detail: "boom detail marker",
        name: "Error",
      });
      process.env.NODE_ENV = "production";
      const prod = await request();
      expect(prod.status).toBe(500);
      expect(prod.headers.get("content-type")).toBe("application/problem+json");
      expect(await prod.json()).toEqual({
        type: "internal-server-error",
        code: "internal-server-error",
        title: "Internal Server Error",
        status: 500,
      });
    } finally {
      if (saved === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = saved;
    }
  });
});

describe("ensureAdminToken", () => {
  test("configured token inserts admin hash idempotently and authenticates", async () => {
    testApp = await createTestApp("configured-admin");
    await ensureAdminToken(testApp.db, "configured-admin");
    await ensureAdminToken(testApp.db, "configured-admin");

    const generated = await ensureAdminToken(testApp.db);
    expect(generated).toEqual({ status: "existing" });

    const res = await testApp.app.handle(
      new Request("http://localhost/v1/admin/tokens", {
        headers: bearer("configured-admin"),
      }),
    );
    expect(res.status).toBe(200);
  });

  test("auto-generates admin token when none configured", async () => {
    testDb = await createTestDb();
    const generated = await ensureAdminToken(testDb.db);
    expect(generated.status).toBe("generated");
    if (generated.status !== "generated") throw new Error("expected generated");
    expect(generated.raw.startsWith("sprout_")).toBe(true);

    const again = await ensureAdminToken(testDb.db);
    expect(again).toEqual({ status: "existing" });

    const docker = createFakeDockerClient();
    const app = createApp({
      config: testConfig({
        governance: governanceConfig(),
        legacyTtlMs: 72 * 3600_000,
      }),
      db: testDb.db,
      previewDb: createFakePreviewDb(),
      app: bindTestPreviewApp(docker),
      dataVolumes: bindPreviewDataVolumes(docker),
      materialization: { traefikNetwork: "sprout-traefik" },
      telemetry: NO_TELEMETRY,
    });
    const res = await app.handle(
      new Request("http://localhost/v1/admin/tokens", {
        headers: bearer(generated.raw),
      }),
    );
    expect(res.status).toBe(200);
  });

  test("revives revoked configured admin token on ensure", async () => {
    const token = "revive-me-admin";
    testApp = await createTestApp(token);
    await revokeToken(testApp.db, hashToken(token));

    const denied = await testApp.app.handle(
      new Request("http://localhost/v1/admin/tokens", {
        headers: bearer(token),
      }),
    );
    expect(denied.status).toBe(401);

    const generated = await ensureAdminToken(testApp.db, token);
    expect(generated).toEqual({ status: "pinned", raw: token });

    const ok = await testApp.app.handle(
      new Request("http://localhost/v1/admin/tokens", {
        headers: bearer(token),
      }),
    );
    expect(ok.status).toBe(200);
  });
});
