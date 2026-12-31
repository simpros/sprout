import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { previews } from "../../libs/db/schema.ts";
import { createFakeDockerClient, type FakeDockerClient } from "../../libs/docker/fake.ts";
import { createFakePreviewDb, type FakePreviewDb } from "../../libs/preview-db/fake.ts";
import {
  TEST_APP_IMAGE as APP_IMAGE,
  bearer,
  createTestApp,
  deployBody,
  postDeployAndSettle,
  postDeployToken,
  TEST_REPO as REPO,
  type TestApp,
} from "../../test-helpers.ts";

let testApp: TestApp | undefined;
let fakePreviewDb: FakePreviewDb | undefined;
let fakeDocker: FakeDockerClient | undefined;

afterEach(async () => {
  setSystemTime();
  await testApp?.cleanup();
  testApp = undefined;
  fakePreviewDb = undefined;
  fakeDocker = undefined;
});

async function setup(options?: { exposedPorts?: Record<string, number | null> }) {
  fakePreviewDb = createFakePreviewDb();
  fakeDocker = createFakeDockerClient({
    exposedPorts: options?.exposedPorts ?? { [APP_IMAGE]: 3000 },
  });
  testApp = await createTestApp({
    previewDb: fakePreviewDb,
    docker: fakeDocker,
  });
  const { body } = await postDeployToken(testApp, {
    canonical_repo_id: REPO,
    slug: "myapp",
  });
  return { deployToken: body.token as string };
}

function teardownBody(overrides: Record<string, unknown> = {}) {
  return {
    canonical_repo_id: REPO,
    pr_id: 42,
    ...overrides,
  };
}

async function postDeploy(token: string, body: Record<string, unknown>) {
  return postDeployAndSettle(testApp!, token, body);
}

async function postTeardown(token: string, body: Record<string, unknown>) {
  const res = await testApp!.app.handle(
    new Request("http://localhost/v1/teardown", {
      method: "POST",
      headers: {
        ...bearer(token),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: await res.json() };
}

describe("POST /v1/deploy services", () => {
  test("deploys app + service sharing PGDATABASE; teardown removes all", async () => {
    const SVC = "ghcr.io/org/api:sha";
    const { deployToken } = await setup({
      exposedPorts: { [APP_IMAGE]: 3000, [SVC]: 4000 },
    });
    const res = await postDeploy(
      deployToken,
      deployBody({
        services: [
          {
            name: "api",
            image: SVC,
            hostname: "api-pr-42.myapp.preview.example.com",
          },
        ],
      }),
    );
    expect(res.settleStatus).toBe(200);
    expect(res.body).toMatchObject({ status: "running" });
    expect(fakeDocker!.creates.map((c) => c.name)).toEqual([
      "sprout-myapp-pr-42",
      "sprout-myapp-pr-42-svc-api",
    ]);
    expect(fakeDocker!.creates[1]!.env).toContain("PGDATABASE=sprout_myapp_pr42");
    expect(fakeDocker!.creates[1]!.networkNames).toEqual(["sprout-traefik", "sprout-postgres"]);
    expect(fakeDocker!.creates[0]!.name).toBe("sprout-myapp-pr-42");

    const teardown = await postTeardown(deployToken, teardownBody());
    expect(teardown.status).toBe(200);
    expect(fakeDocker!.removed).toEqual(
      expect.arrayContaining(["sprout-myapp-pr-42", "sprout-myapp-pr-42-svc-api"]),
    );
    expect(fakeDocker!.running.size).toBe(0);
  });

  test("rejects invalid service names before SQL", async () => {
    const { deployToken } = await setup();
    const res = await postDeploy(
      deployToken,
      deployBody({
        services: [{ name: "Bad_Name", image: "img:1" }],
      }),
    );
    expect(res.settleStatus).toBe(422);
    expect(res.body).toMatchObject({
      type: "validation",
      code: "validation",
      status: 422,
      on: "body",
      property: "/services/0/name",
    });
    expect(fakePreviewDb!.created).toEqual([]);
  });

  test("rejects invalid service hostnames before SQL", async () => {
    const { deployToken } = await setup();
    const res = await postDeploy(
      deployToken,
      deployBody({
        services: [
          {
            name: "api",
            image: "img:1",
            hostname: "https://api-pr-42.example.com",
          },
        ],
      }),
    );
    expect(res.settleStatus).toBe(422);
    expect(res.body).toMatchObject({
      type: "validation",
      code: "validation",
      status: 422,
      on: "body",
      property: "/services/0/hostname",
    });
    expect(fakePreviewDb!.created).toEqual([]);
  });

  test("explicit port and env pass validation and reach the workload", async () => {
    const SVC = "ghcr.io/org/api:sha";
    const { deployToken } = await setup({
      exposedPorts: { [APP_IMAGE]: 3000, [SVC]: 4000 },
    });
    const res = await postDeploy(
      deployToken,
      deployBody({
        services: [
          {
            name: "api",
            image: SVC,
            hostname: "api-pr-42.myapp.preview.example.com",
            port: 4001,
            env: { API_KEY: "secret" },
          },
        ],
      }),
    );
    expect(res.settleStatus).toBe(200);
    const svc = fakeDocker!.creates.find((c) => c.name.endsWith("-svc-api"))!;
    expect(
      svc.labels["traefik.http.services.sprout-myapp-pr-42-svc-api.loadbalancer.server.port"],
    ).toBe("4001");
    expect(svc.env).toContain("API_KEY=secret");
  });

  test("rejects injecting service paths before SQL with detail", async () => {
    const { deployToken } = await setup();
    const res = await postDeploy(
      deployToken,
      deployBody({
        services: [{ name: "api", image: "img:1", path: "/x`) || PathPrefix(`/`" }],
      }),
    );
    expect(res.settleStatus).toBe(422);
    expect(res.body).toMatchObject({
      type: "validation",
      code: "validation",
      status: 422,
      on: "body",
      property: "/services/0/path",
    });
    expect(fakePreviewDb!.created).toEqual([]);
    expect(fakeDocker!.creates).toEqual([]);
    expect(await testApp!.db.select().from(previews)).toEqual([]);
  });

  test("rejects trailing-slash service paths before SQL", async () => {
    const { deployToken } = await setup();
    for (const path of ["/api/", "//", "/a//"]) {
      const res = await postDeploy(
        deployToken,
        deployBody({
          services: [{ name: "api", image: "img:1", path }],
        }),
      );
      expect(res.settleStatus).toBe(422);
      expect(res.body).toMatchObject({
        type: "validation",
        code: "validation",
        status: 422,
        on: "body",
        property: "/services/0/path",
      });
    }
    expect(fakePreviewDb!.created).toEqual([]);
    expect(fakeDocker!.creates).toEqual([]);
    expect(await testApp!.db.select().from(previews)).toEqual([]);
  });

  test("deploys two services with /api paths and one PathPrefix matcher each", async () => {
    const API_A = "ghcr.io/org/api-a:sha";
    const API_B = "ghcr.io/org/api-b:sha";
    const { deployToken } = await setup({
      exposedPorts: { [APP_IMAGE]: 3000, [API_A]: 4000, [API_B]: 4001 },
    });
    const res = await postDeploy(
      deployToken,
      deployBody({
        services: [
          {
            name: "apia",
            image: API_A,
            hostname: "apia-pr-42.myapp.preview.example.com",
            path: "/api",
          },
          {
            name: "apib",
            image: API_B,
            hostname: "apib-pr-42.myapp.preview.example.com",
            path: "/api",
          },
        ],
      }),
    );
    expect(res.settleStatus).toBe(200);
    for (const name of ["apia", "apib"]) {
      const svc = fakeDocker!.creates.find((c) => c.name.endsWith(`-svc-${name}`))!;
      const rule = svc.labels[`traefik.http.routers.sprout-myapp-pr-42-svc-${name}.rule`];
      expect(rule).toBe(
        `Host(\`${name}-pr-42.myapp.preview.example.com\`) && PathPrefix(\`/api\`)`,
      );
      expect(rule.split(" && ")).toHaveLength(2);
      expect(rule.match(/&&/g)).toHaveLength(1);
    }
  });

  test("rejects out-of-range service ports", async () => {
    const { deployToken } = await setup();
    const res = await postDeploy(
      deployToken,
      deployBody({
        services: [{ name: "api", image: "img:1", port: 99999 }],
      }),
    );
    expect(res.settleStatus).toBe(422);
    expect(fakePreviewDb!.created).toEqual([]);
  });

  test("rejects malformed service env, labels, and oversized service lists via schema", async () => {
    const { deployToken } = await setup();
    const badEnv = await postDeploy(
      deployToken,
      deployBody({ services: [{ name: "api", image: "img:1", env: { "bad-name": "x" } }] }),
    );
    expect(badEnv.settleStatus).toBe(422);
    expect(badEnv.body).toMatchObject({
      type: "validation",
      code: "validation",
      property: "/services/0/env/bad-name",
    });

    const paddedEnv = await postDeploy(
      deployToken,
      deployBody({ services: [{ name: "api", image: "img:1", env: { " FOO ": "x" } }] }),
    );
    expect(paddedEnv.settleStatus).toBe(422);
    expect(paddedEnv.body).toMatchObject({
      type: "validation",
      code: "validation",
      property: "/services/0/env/ FOO ",
    });

    const badLabels = await postDeploy(
      deployToken,
      deployBody({ services: [{ name: "api", image: "img:1", labels: { "bad key": "x" } }] }),
    );
    expect(badLabels.settleStatus).toBe(422);
    expect(badLabels.body).toMatchObject({
      type: "validation",
      code: "validation",
      property: "/services/0/labels/bad key",
    });

    const tooMany = await postDeploy(
      deployToken,
      deployBody({
        services: Array.from({ length: 9 }, (_, i) => ({ name: `s${i}`, image: "img:1" })),
      }),
    );
    expect(tooMany.settleStatus).toBe(422);
    expect(tooMany.body).toMatchObject({
      type: "validation",
      code: "validation",
      property: "/services",
    });
    expect(fakePreviewDb!.created).toEqual([]);
  });

  test("companion deploy failure keeps healthy app containerId", async () => {
    const SVC = "ghcr.io/org/api:sha";
    const { deployToken } = await setup({
      exposedPorts: { [APP_IMAGE]: 3000, [SVC]: 4000 },
    });
    const orig = fakeDocker!.createAndStart.bind(fakeDocker!);
    fakeDocker!.createAndStart = async (spec) => {
      if (spec.name.includes("-svc-")) throw new Error("svc boom");
      return orig(spec);
    };

    const res = await postDeploy(
      deployToken,
      deployBody({
        services: [{ name: "api", image: SVC }],
      }),
    );
    expect(res.outcome).toBe("failed");
    expect(res.body).toMatchObject({
      status: "failed",
      last_error: "preview_service_deploy_failed",
    });

    const [row] = await testApp!.db
      .select()
      .from(previews)
      .where(and(eq(previews.canonicalRepoId, REPO), eq(previews.prId, 42)));
    expect(row?.status).toBe("failed");
    expect(row?.lastError).toBe("preview_service_deploy_failed");
    expect(row?.failureFamily).toBe("post_healthy");
    expect(row?.bringUpPlan).toBe("sync_close");
    expect(row?.containerId).toBe("fake-1");
    expect(fakeDocker!.running.has("sprout-myapp-pr-42")).toBe(true);
    expect(fakeDocker!.running.has("sprout-myapp-pr-42-svc-api")).toBe(false);

    fakeDocker!.createAndStart = orig;
    const createsBeforeRetry = fakeDocker!.creates.length;
    const retry = await postDeploy(
      deployToken,
      deployBody({
        services: [{ name: "api", image: SVC }],
      }),
    );
    expect(retry.settleStatus).toBe(200);
    expect(retry.body).toMatchObject({ status: "running" });
    expect(retry.body).not.toHaveProperty("last_error", "seed_image_required_to_resume_seeding");
    expect(fakeDocker!.running.has("sprout-myapp-pr-42")).toBe(true);
    expect(fakeDocker!.running.has("sprout-myapp-pr-42-svc-api")).toBe(true);

    const [after] = await testApp!.db
      .select()
      .from(previews)
      .where(and(eq(previews.canonicalRepoId, REPO), eq(previews.prId, 42)));
    expect(after?.containerId).toBe("fake-1");
    expect(after?.failureFamily).toBeNull();
    expect(fakeDocker!.creates.slice(createsBeforeRetry).map((c) => c.name)).toEqual([
      "sprout-myapp-pr-42-svc-api",
    ]);
  });

  test("post_healthy retry without services stays failed (no false running)", async () => {
    const SVC = "ghcr.io/org/api:sha";
    const { deployToken } = await setup({
      exposedPorts: { [APP_IMAGE]: 3000, [SVC]: 4000 },
    });
    const orig = fakeDocker!.createAndStart.bind(fakeDocker!);
    fakeDocker!.createAndStart = async (spec) => {
      if (spec.name.includes("-svc-")) throw new Error("svc boom");
      return orig(spec);
    };

    const failed = await postDeploy(
      deployToken,
      deployBody({
        services: [{ name: "api", image: SVC }],
      }),
    );
    expect(failed.outcome).toBe("failed");
    expect(failed.body).toMatchObject({
      last_error: "preview_service_deploy_failed",
    });

    fakeDocker!.createAndStart = orig;
    const createsBefore = fakeDocker!.creates.length;
    const retry = await postDeploy(
      deployToken,
      deployBody({}), // omit services — must not clear sticky fail
    );
    expect(retry.outcome).toBe("failed");
    expect(retry.body).toMatchObject({
      status: "failed",
      last_error: "services_required_after_companion_failure",
    });
    expect(fakeDocker!.creates.slice(createsBefore)).toEqual([]);
    expect(fakeDocker!.running.has("sprout-myapp-pr-42")).toBe(true);
    expect(fakeDocker!.running.has("sprout-myapp-pr-42-svc-api")).toBe(false);

    const [row] = await testApp!.db
      .select()
      .from(previews)
      .where(and(eq(previews.canonicalRepoId, REPO), eq(previews.prId, 42)));
    expect(row?.failureFamily).toBe("post_healthy");
    expect(row?.bringUpPlan).toBe("sync_close");
    expect(row?.containerId).toBe("fake-1");
    expect(row?.status).toBe("failed");
  });

  test("crash mid-sync with omit services stays failed (no false running)", async () => {
    const SVC = "ghcr.io/org/api:sha";
    const { deployToken } = await setup({
      exposedPorts: { [APP_IMAGE]: 3000, [SVC]: 4000 },
    });
    await testApp!.db.insert(previews).values({
      canonicalRepoId: REPO,
      prId: 42,
      slug: "myapp",
      dbName: "sprout_myapp_pr42",
      hostname: "pr-42.myapp.preview.example.com",
      status: "starting",
      appImage: APP_IMAGE,
      containerId: "fake-stuck",
      bringUpPlan: "sync_close",
    });

    const createsBefore = fakeDocker!.creates.length;
    const retry = await postDeploy(
      deployToken,
      deployBody({}), // omit — must not close to running with empty fleet
    );
    expect(retry.outcome).toBe("failed");
    expect(retry.body).toMatchObject({
      status: "failed",
      last_error: "services_required_after_companion_failure",
    });
    expect(fakeDocker!.creates.slice(createsBefore)).toEqual([]);

    const [row] = await testApp!.db
      .select()
      .from(previews)
      .where(and(eq(previews.canonicalRepoId, REPO), eq(previews.prId, 42)));
    expect(row?.failureFamily).toBe("post_healthy");
    expect(row?.bringUpPlan).toBe("sync_close");
    expect(row?.containerId).toBe("fake-stuck");
    expect(row?.status).toBe("failed");
  });

  test("crash after seed before sync resumes sync_close not re-seed", async () => {
    const SVC = "ghcr.io/org/api:sha";
    const SEED = "ghcr.io/org/seed:sha";
    const { deployToken } = await setup({
      exposedPorts: { [APP_IMAGE]: 3000, [SVC]: 4000, [SEED]: 80 },
    });
    await testApp!.db.insert(previews).values({
      canonicalRepoId: REPO,
      prId: 42,
      slug: "myapp",
      dbName: "sprout_myapp_pr42",
      hostname: "pr-42.myapp.preview.example.com",
      status: "seeding",
      appImage: APP_IMAGE,
      containerId: "fake-stuck",
      seededAt: new Date().toISOString(),
      bringUpPlan: "sync_close",
    });

    const createsBefore = fakeDocker!.creates.length;
    const res = await postDeploy(
      deployToken,
      deployBody({
        seed_image: SEED,
        health: {
          path: "/health",
          interval: "1s",
          timeout: "30s",
          expect: 200,
        },
        services: [{ name: "api", image: SVC }],
      }),
    );
    expect(res.settleStatus).toBe(200);
    expect(res.body).toMatchObject({ status: "running" });
    expect(fakeDocker!.creates.slice(createsBefore).map((c) => c.name)).toEqual([
      "sprout-myapp-pr-42-svc-api",
    ]);

    const [row] = await testApp!.db
      .select()
      .from(previews)
      .where(and(eq(previews.canonicalRepoId, REPO), eq(previews.prId, 42)));
    expect(row?.status).toBe("running");
    expect(row?.containerId).toBe("fake-stuck");
    expect(row?.bringUpPlan).toBeNull();
    expect(row?.seededAt).not.toBeNull();
  });

  test("crash after healthy promote (no seed) resumes sync_close not replace", async () => {
    const SVC = "ghcr.io/org/api:sha";
    const { deployToken } = await setup({
      exposedPorts: { [APP_IMAGE]: 3000, [SVC]: 4000 },
    });
    await testApp!.db.insert(previews).values({
      canonicalRepoId: REPO,
      prId: 42,
      slug: "myapp",
      dbName: "sprout_myapp_pr42",
      hostname: "pr-42.myapp.preview.example.com",
      status: "starting",
      appImage: APP_IMAGE,
      containerId: "fake-stuck",
      bringUpPlan: "sync_close",
    });

    const createsBefore = fakeDocker!.creates.length;
    const res = await postDeploy(
      deployToken,
      deployBody({
        services: [{ name: "api", image: SVC }],
      }),
    );
    expect(res.settleStatus).toBe(200);
    expect(res.body).toMatchObject({ status: "running" });
    expect(fakeDocker!.creates.slice(createsBefore).map((c) => c.name)).toEqual([
      "sprout-myapp-pr-42-svc-api",
    ]);

    const [row] = await testApp!.db
      .select()
      .from(previews)
      .where(and(eq(previews.canonicalRepoId, REPO), eq(previews.prId, 42)));
    expect(row?.containerId).toBe("fake-stuck");
    expect(row?.bringUpPlan).toBeNull();
  });

  test("crash after seed with close plan finishes without re-seed", async () => {
    const SEED = "ghcr.io/org/seed:sha";
    const { deployToken } = await setup({
      exposedPorts: { [APP_IMAGE]: 3000, [SEED]: 80 },
    });
    await testApp!.db.insert(previews).values({
      canonicalRepoId: REPO,
      prId: 42,
      slug: "myapp",
      dbName: "sprout_myapp_pr42",
      hostname: "pr-42.myapp.preview.example.com",
      status: "seeding",
      appImage: APP_IMAGE,
      containerId: "fake-stuck",
      seededAt: new Date().toISOString(),
      bringUpPlan: "close",
    });

    const createsBefore = fakeDocker!.creates.length;
    const res = await postDeploy(deployToken, deployBody({}));
    expect(res.settleStatus).toBe(200);
    expect(res.body).toMatchObject({ status: "running" });
    expect(fakeDocker!.creates.slice(createsBefore)).toEqual([]);

    const [row] = await testApp!.db
      .select()
      .from(previews)
      .where(and(eq(previews.canonicalRepoId, REPO), eq(previews.prId, 42)));
    expect(row?.status).toBe("running");
    expect(row?.containerId).toBe("fake-stuck");
    expect(row?.bringUpPlan).toBeNull();
    expect(row?.seededAt).not.toBeNull();
  });

  test("preview labels land on every container; service labels stay local", async () => {
    const SVC = "ghcr.io/org/api:sha";
    const WORKER = "ghcr.io/org/worker:sha";
    const { deployToken } = await setup({
      exposedPorts: { [APP_IMAGE]: 3000, [SVC]: 4000, [WORKER]: 5000 },
    });
    const res = await postDeploy(
      deployToken,
      deployBody({
        labels: { "com.example.backup": "true" },
        services: [
          {
            name: "api",
            image: SVC,
            hostname: "api-pr-42.myapp.preview.example.com",
            labels: {
              "traefik.http.routers.api-pr.middlewares": "my-sso@file",
            },
          },
          { name: "worker", image: WORKER },
        ],
      }),
    );
    expect(res.settleStatus).toBe(200);
    const app = fakeDocker!.creates.find((c) => c.name === "sprout-myapp-pr-42")!;
    expect(app.labels).toMatchObject({ "com.example.backup": "true" });
    const api = fakeDocker!.creates.find((c) => c.name.endsWith("-svc-api"))!;
    expect(api.labels).toMatchObject({
      "traefik.enable": "true",
      "com.example.backup": "true",
      "traefik.http.routers.api-pr.middlewares": "my-sso@file",
    });
    const worker = fakeDocker!.creates.find((c) => c.name.endsWith("-svc-worker"))!;
    expect(worker.labels).toEqual({ "com.example.backup": "true" });
  });

  test("rejects reserved service labels before SQL", async () => {
    const SVC = "ghcr.io/org/api:sha";
    const { deployToken } = await setup({
      exposedPorts: { [APP_IMAGE]: 3000, [SVC]: 4000 },
    });
    const res = await postDeploy(
      deployToken,
      deployBody({
        services: [
          {
            name: "api",
            image: SVC,
            hostname: "api-pr-42.myapp.preview.example.com",
            labels: { "traefik.enable": "false" },
          },
        ],
      }),
    );
    expect(res.settleStatus).toBe(422);
    expect(res.body).toMatchObject({
      code: "reserved_preview_label",
      detail: "preview.services[0].labels.traefik.enable collides with a gateway label",
    });
    expect(fakePreviewDb!.created).toEqual([]);
  });

  test("seed runs before companion services on first deploy", async () => {
    const SVC = "ghcr.io/org/api:sha";
    const SEED = "ghcr.io/org/seed:sha";
    const { deployToken } = await setup({
      exposedPorts: { [APP_IMAGE]: 3000, [SVC]: 4000, [SEED]: 80 },
    });
    const res = await postDeploy(
      deployToken,
      deployBody({
        seed_image: SEED,
        health: {
          path: "/health",
          interval: "1s",
          timeout: "30s",
          expect: 200,
        },
        services: [{ name: "api", image: SVC }],
      }),
    );
    expect(res.settleStatus).toBe(200);
    expect(res.body).toMatchObject({ status: "running" });
    const names = fakeDocker!.creates.map((c) => c.name);
    expect(names).toEqual([
      "sprout-myapp-pr-42",
      "sprout-myapp-pr-42-seed",
      "sprout-myapp-pr-42-svc-api",
    ]);
  });
});
