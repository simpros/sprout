import { afterEach, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { previews } from "../../libs/db/schema.ts";
import { createFakeDockerClient, type FakeDockerClient } from "../../libs/docker/fake.ts";
import { createFakePreviewDb, type FakePreviewDb } from "../../libs/preview-db/fake.ts";
import {
  TEST_APP_IMAGE as APP_IMAGE,
  bearer,
  createTestApp,
  deployBody,
  postDeployToken,
  TEST_REPO as REPO,
  type TestApp,
} from "../../test-helpers.ts";

const NEXT_IMAGE = "ghcr.io/org/myapp:sha-next";

let testApp: TestApp | undefined;
let fakePreviewDb: FakePreviewDb | undefined;
let fakeDocker: FakeDockerClient | undefined;

afterEach(async () => {
  await testApp?.cleanup();
  testApp = undefined;
  fakePreviewDb = undefined;
  fakeDocker = undefined;
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function setup() {
  fakePreviewDb = createFakePreviewDb();
  fakeDocker = createFakeDockerClient({
    exposedPorts: { [APP_IMAGE]: 3000, [NEXT_IMAGE]: 3000 },
  });
  testApp = await createTestApp({ previewDb: fakePreviewDb, docker: fakeDocker });
  const { body } = await postDeployToken(testApp, {
    canonical_repo_id: REPO,
    slug: "myapp",
  });
  return { deployToken: body.token as string };
}

async function postDeploy(token: string, body: Record<string, unknown>) {
  const res = await testApp!.app.handle(
    new Request("http://localhost/v1/deploy", {
      method: "POST",
      headers: { ...bearer(token), "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function waitForRunningImage(image: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const [row] = await testApp!.db
      .select()
      .from(previews)
      .where(and(eq(previews.canonicalRepoId, REPO), eq(previews.prId, 42)))
      .limit(1);
    if (row?.status === "running" && row.appImage === image) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`preview did not reach running with ${image}`);
}

describe("POST /v1/deploy intent serialization", () => {
  test("superseded accept maps superseded: true and the newest image deploys next", async () => {
    const { deployToken } = await setup();
    const pullStarted = deferred();
    const releasePull = deferred();
    const originalPull = fakeDocker!.pullImage.bind(fakeDocker);
    fakeDocker!.pullImage = async (image) => {
      if (image === APP_IMAGE) {
        pullStarted.resolve();
        await releasePull.promise;
      }
      await originalPull(image);
    };

    const first = await postDeploy(deployToken, deployBody());
    expect(first.status).toBe(202);
    expect("superseded" in first.body).toBe(false);
    await pullStarted.promise;

    const second = await postDeploy(deployToken, deployBody({ app_image: NEXT_IMAGE }));
    expect(second.status).toBe(202);
    expect(second.body).toMatchObject({
      status: "provisioning",
      superseded: true,
    });

    releasePull.resolve();
    await waitForRunningImage(NEXT_IMAGE);
    expect(fakeDocker!.creates.map((create) => create.image)).toEqual([APP_IMAGE, NEXT_IMAGE]);
  });

  test("provider change mid-deploy returns 409 preview_deploy_in_progress with detail", async () => {
    const { deployToken } = await setup();
    const pullStarted = deferred();
    const releasePull = deferred();
    const originalPull = fakeDocker!.pullImage.bind(fakeDocker);
    fakeDocker!.pullImage = async (image) => {
      if (image === APP_IMAGE) {
        pullStarted.resolve();
        await releasePull.promise;
      }
      await originalPull(image);
    };

    const first = await postDeploy(deployToken, deployBody());
    expect(first.status).toBe(202);
    await pullStarted.promise;

    const conflict = await postDeploy(
      deployToken,
      deployBody({ app_image: NEXT_IMAGE, db: { provider: "sqlite" } }),
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({
      code: "preview_deploy_in_progress",
    });
    expect(String(conflict.body.detail)).toContain("plan.provider");

    releasePull.resolve();
    await waitForRunningImage(APP_IMAGE);
  });
});
