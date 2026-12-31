import { afterEach, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { previews, repos } from "../../libs/db/schema.ts";
import { createFakeDockerClient, type FakeDockerClient } from "../../libs/docker/fake.ts";
import { createFakePreviewDb, type FakePreviewDb } from "../../libs/preview-db/fake.ts";
import {
  bearer,
  createTestApp,
  deployBody,
  postDeployAndSettle,
  postDeployToken,
  TEST_REPO as REPO,
  TEST_APP_IMAGE,
  type TestApp,
} from "../../test-helpers.ts";

const OTHER_REPO = "https://github.com/org/other";
const HOSTNAME = "pr-42.myapp.preview.example.com";

const PREVIEW_AUTH = {
  secret: "test-gateway-secret",
  address: "http://gateway:7331/v1/internal/preview-auth",
};

let testApp: TestApp | undefined;
let fakePreviewDb: FakePreviewDb | undefined;
let fakeDocker: FakeDockerClient | undefined;

afterEach(async () => {
  await testApp?.cleanup();
  testApp = undefined;
  fakePreviewDb = undefined;
  fakeDocker = undefined;
});

async function setup(options?: { previewAuth?: boolean; otherSlug?: string }) {
  fakePreviewDb = createFakePreviewDb();
  fakeDocker = createFakeDockerClient({ exposedPorts: { [TEST_APP_IMAGE]: 3000 } });
  testApp = await createTestApp({
    previewDb: fakePreviewDb,
    docker: fakeDocker,
    ...(options?.previewAuth ? { previewAuth: PREVIEW_AUTH } : {}),
  });
  const mine = await postDeployToken(testApp, {
    canonical_repo_id: REPO,
    slug: "myapp",
  });
  const other = await postDeployToken(testApp, {
    canonical_repo_id: OTHER_REPO,
    slug: options?.otherSlug ?? "other",
  });
  return {
    deployToken: mine.body.token as string,
    otherToken: other.body.token as string,
  };
}

async function postDeploy(token: string, body: Record<string, unknown>) {
  return postDeployAndSettle(testApp!, token, body);
}

async function postTeardown(token: string, repo: string, prId: number) {
  const res = await testApp!.app.handle(
    new Request("http://localhost/v1/teardown", {
      method: "POST",
      headers: { ...bearer(token), "content-type": "application/json" },
      body: JSON.stringify({ canonical_repo_id: repo, pr_id: prId }),
    }),
  );
  return { status: res.status, body: await res.json() };
}

async function forwardAuth(input: { host: string; uri?: string; cookie?: string }) {
  const headers: Record<string, string> = {
    "x-forwarded-host": input.host,
    "x-forwarded-uri": input.uri ?? "/",
    "x-forwarded-method": "GET",
    "x-forwarded-proto": "https",
  };
  if (input.cookie) headers.cookie = input.cookie;
  const res = await testApp!.app.handle(
    new Request("http://gateway:7331/v1/internal/preview-auth", { headers }),
  );
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, headers: res.headers, body };
}

describe("slug ownership", () => {
  test("deploy with another slug is rejected before claim or container work", async () => {
    const { deployToken } = await setup();
    const res = await postDeploy(
      deployToken,
      deployBody({ slug: "other", hostname: "pr-42.other.preview.example.com" }),
    );
    expect(res.settleStatus).toBe(422);
    expect(res.body).toMatchObject({
      code: "slug_not_owned",
      detail: 'repo is registered with slug "myapp"',
    });
    expect(String(res.body.detail)).not.toContain(OTHER_REPO);
    expect(fakePreviewDb!.created).toEqual([]);
    expect(fakeDocker!.creates).toEqual([]);
  });

  test("a deploy token without a repos row fails as a server invariant", async () => {
    const { deployToken } = await setup();
    await testApp!.db.delete(repos).where(eq(repos.canonicalId, REPO));
    const res = await postDeploy(deployToken, deployBody());
    expect(res.settleStatus).toBe(500);
    expect(res.body).toMatchObject({ code: "repo_not_registered" });
    expect(fakePreviewDb!.created).toEqual([]);
    expect(fakeDocker!.creates).toEqual([]);
  });

  test("slug_taken rejects a second repo claiming a registered slug", async () => {
    await setup();
    const res = await postDeployToken(testApp!, {
      canonical_repo_id: "https://github.com/org/third",
      slug: "myapp",
    });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "slug_taken" });
  });

  test("same repo changing slug keeps the existing slug_conflict response", async () => {
    await setup();
    const res = await postDeployToken(testApp!, {
      canonical_repo_id: REPO,
      slug: "other",
    });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "slug conflict" });
  });
});

describe("hostname ownership", () => {
  test("a different repo cannot claim a live hostname", async () => {
    const { deployToken, otherToken } = await setup();
    const first = await postDeploy(deployToken, deployBody());
    expect(first.settleStatus).toBe(200);
    expect(fakeDocker!.creates).toHaveLength(1);

    const takeover = await postDeploy(
      otherToken,
      deployBody({
        canonical_repo_id: OTHER_REPO,
        pr_id: 7,
        slug: "other",
        hostname: HOSTNAME,
      }),
    );
    expect(takeover.settleStatus).toBe(409);
    expect(takeover.body).toMatchObject({ code: "hostname_taken" });
    expect(fakeDocker!.creates).toHaveLength(1);
    expect(fakePreviewDb!.created).toEqual(["sprout_myapp_pr42"]);
    const rows = await testApp!.db
      .select()
      .from(previews)
      .where(eq(previews.canonicalRepoId, OTHER_REPO));
    expect(rows).toEqual([]);

    const statusRes = await testApp!.app.handle(
      new Request(
        `http://localhost/v1/preview?canonical_repo_id=${encodeURIComponent(REPO)}&pr_id=42`,
        { headers: bearer(deployToken) },
      ),
    );
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({
      canonical_repo_id: REPO,
      pr_id: 42,
      status: "running",
      hostname: HOSTNAME,
    });
  });

  test("same repo different PR cannot claim a live hostname", async () => {
    const { deployToken } = await setup();
    expect((await postDeploy(deployToken, deployBody())).settleStatus).toBe(200);
    const takeover = await postDeploy(deployToken, deployBody({ pr_id: 43, hostname: HOSTNAME }));
    expect(takeover.settleStatus).toBe(409);
    expect(takeover.body).toMatchObject({ code: "hostname_taken" });
    expect(fakeDocker!.creates).toHaveLength(1);
  });

  test("hostname move on an existing preview maps the unique violation to 409", async () => {
    const { deployToken, otherToken } = await setup();
    expect(
      (
        await postDeploy(
          otherToken,
          deployBody({
            canonical_repo_id: OTHER_REPO,
            pr_id: 7,
            slug: "other",
            hostname: "pr-7.other.preview.example.com",
          }),
        )
      ).settleStatus,
    ).toBe(200);
    expect((await postDeploy(deployToken, deployBody())).settleStatus).toBe(200);

    const move = await postDeploy(
      deployToken,
      deployBody({ hostname: "pr-7.other.preview.example.com" }),
    );
    expect(move.settleStatus).toBe(409);
    expect(move.body).toMatchObject({ code: "hostname_taken" });

    const [row] = await testApp!.db
      .select()
      .from(previews)
      .where(and(eq(previews.canonicalRepoId, REPO), eq(previews.prId, 42)));
    expect(row?.hostname).toBe(HOSTNAME);
    expect(row?.status).toBe("running");
  });

  test("same repo same PR same hostname redeploy has no conflict", async () => {
    const { deployToken } = await setup();
    const first = await postDeploy(deployToken, deployBody());
    expect(first.settleStatus).toBe(200);
    const second = await postDeploy(deployToken, deployBody());
    expect(second.settleStatus).toBe(200);
    expect(second.body).toMatchObject({ status: "running", hostname: HOSTNAME });
  });

  test("a hostname becomes reusable after the old preview is removed", async () => {
    const { deployToken, otherToken } = await setup();
    expect((await postDeploy(deployToken, deployBody())).settleStatus).toBe(200);
    const torn = await postTeardown(deployToken, REPO, 42);
    expect(torn.status).toBe(200);
    expect(torn.body).toEqual({ ok: true, status: "removed" });

    const reuse = await postDeploy(
      otherToken,
      deployBody({
        canonical_repo_id: OTHER_REPO,
        pr_id: 7,
        slug: "other",
        hostname: HOSTNAME,
      }),
    );
    expect(reuse.settleStatus).toBe(200);
    expect(reuse.body).toMatchObject({
      canonical_repo_id: OTHER_REPO,
      pr_id: 7,
      slug: "other",
      hostname: HOSTNAME,
      status: "running",
    });

    const [oldRow] = await testApp!.db
      .select()
      .from(previews)
      .where(and(eq(previews.canonicalRepoId, REPO), eq(previews.prId, 42)));
    expect(oldRow?.status).toBe("removed");
  });

  test("a reused hostname resolves to the new live preview, not the removed tombstone", async () => {
    const { deployToken, otherToken } = await setup({ previewAuth: true });
    const deployedA = await postDeploy(deployToken, deployBody({ auth: "link" }));
    expect(deployedA.outcome).toBe("ready");

    const accessARes = await testApp!.app.handle(
      new Request(
        `http://localhost/v1/previews/access?canonical_repo_id=${encodeURIComponent(REPO)}&pr_id=42`,
        { headers: bearer(deployToken) },
      ),
    );
    expect(accessARes.status).toBe(200);
    const accessA = (await accessARes.json()) as { url: string; hostname: string };
    expect(accessA.hostname).toBe(HOSTNAME);
    const oldToken = new URL(accessA.url).searchParams.get("t")!;

    const torn = await postTeardown(deployToken, REPO, 42);
    expect(torn.status).toBe(200);
    expect(torn.body).toEqual({ ok: true, status: "removed" });

    const deployedB = await postDeploy(
      otherToken,
      deployBody({
        canonical_repo_id: OTHER_REPO,
        pr_id: 7,
        slug: "other",
        hostname: HOSTNAME,
        auth: "link",
      }),
    );
    expect(deployedB.outcome).toBe("ready");
    expect(deployedB.body).toMatchObject({
      canonical_repo_id: OTHER_REPO,
      pr_id: 7,
      hostname: HOSTNAME,
      status: "running",
    });

    const accessBRes = await testApp!.app.handle(
      new Request(
        `http://localhost/v1/previews/access?canonical_repo_id=${encodeURIComponent(OTHER_REPO)}&pr_id=7`,
        { headers: bearer(otherToken) },
      ),
    );
    expect(accessBRes.status).toBe(200);
    const accessB = (await accessBRes.json()) as { url: string; hostname: string };
    expect(accessB.hostname).toBe(HOSTNAME);
    const newToken = new URL(accessB.url).searchParams.get("t")!;

    const ungated = await forwardAuth({ host: HOSTNAME });
    expect(ungated.status).toBe(401);
    expect(ungated.headers.get("content-type")).toBe("application/problem+json");
    expect(ungated.body).toEqual({
      type: "preview_auth_required",
      code: "preview_auth_required",
      title: "Unauthorized",
      status: 401,
      reason: "missing",
    });

    const oldAttempt = await forwardAuth({
      host: HOSTNAME,
      uri: `/__sprout/auth?t=${oldToken}`,
    });
    expect(oldAttempt.status).toBe(401);
    expect(oldAttempt.body).toMatchObject({
      code: "preview_auth_required",
      reason: "wrong_preview",
    });

    const consume = await forwardAuth({
      host: HOSTNAME,
      uri: `/__sprout/auth?t=${newToken}`,
    });
    expect(consume.status).toBe(302);
    const cookie = (consume.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(cookie.startsWith("sprout_preview_auth=")).toBe(true);

    const authed = await forwardAuth({ host: HOSTNAME, cookie });
    expect(authed.status).toBe(200);
    expect(authed.body).toEqual({ ok: true });
  });

  test("after a rejected takeover the host still resolves to the original identity and link", async () => {
    const { deployToken, otherToken } = await setup({ previewAuth: true });
    const deployed = await postDeploy(deployToken, deployBody({ auth: "link" }));
    expect(deployed.outcome).toBe("ready");

    const accessRes = await testApp!.app.handle(
      new Request(
        `http://localhost/v1/previews/access?canonical_repo_id=${encodeURIComponent(REPO)}&pr_id=42`,
        { headers: bearer(deployToken) },
      ),
    );
    expect(accessRes.status).toBe(200);
    const access = (await accessRes.json()) as { url: string; hostname: string };
    expect(access.hostname).toBe(HOSTNAME);
    const token = new URL(access.url).searchParams.get("t")!;

    const takeover = await postDeploy(
      otherToken,
      deployBody({
        canonical_repo_id: OTHER_REPO,
        pr_id: 7,
        slug: "other",
        hostname: HOSTNAME,
        auth: "none",
      }),
    );
    expect(takeover.settleStatus).toBe(409);
    expect(takeover.body).toMatchObject({ code: "hostname_taken" });

    const consume = await forwardAuth({
      host: HOSTNAME,
      uri: `/__sprout/auth?t=${token}`,
    });
    expect(consume.status).toBe(302);
    const cookie = (consume.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(cookie.startsWith("sprout_preview_auth=")).toBe(true);

    const authed = await forwardAuth({ host: HOSTNAME, cookie });
    expect(authed.status).toBe(200);
    expect(authed.body).toEqual({ ok: true });
  });
});
