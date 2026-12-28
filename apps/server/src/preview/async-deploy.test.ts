import { afterEach, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "../http/test-helpers.ts";
import type { StateDb } from "../infrastructure/db/client.ts";
import { previews } from "../infrastructure/db/schema.ts";
import type { TelemetryDeployOutcome } from "../telemetry/contract.ts";
import { type AsyncDeployDeps, acceptAsyncDeploy, runAsyncDeploy } from "./async-deploy.ts";
import { getPreviewRow } from "./lifecycle.ts";
import type { ProvisionInput } from "./types.ts";

const REPO = "https://github.com/org/repo";
const PR_ID = 42;

let testDb: TestDb | undefined;

afterEach(async () => {
  await testDb?.cleanup();
  testDb = undefined;
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function baseInput(overrides: Partial<ProvisionInput> = {}): ProvisionInput {
  return {
    repo: REPO,
    prId: PR_ID,
    slug: "myapp",
    hostname: "pr-42.myapp.preview.example.com",
    appImage: "ghcr.io/org/myapp:sha-1",
    health: { path: "/health", intervalMs: 2_000, timeoutMs: 120_000, expectStatus: 200 },
    appEnv: ["B=2", "A=1"],
    plan: {
      provider: "postgres",
      dbName: "sprout_myapp_pr42",
      roles: "single",
      gatewayEnv: ["PGHOST=postgres"],
      volumes: [],
      appNetworks: ["sprout-traefik", "sprout-postgres"],
      seedNetworks: ["sprout-postgres"],
    },
    governanceMs: { ttlMs: null, idleMs: null },
    ...overrides,
  };
}

async function markRunning(db: StateDb, input: ProvisionInput): Promise<void> {
  await db
    .update(previews)
    .set({
      status: "running",
      appImage: input.appImage,
      containerId: `fake-${input.appImage}`,
      bringUpPlan: null,
      lastError: null,
      lastErrorDetail: null,
      failureFamily: null,
      updatedAt: new Date().toISOString(),
    })
    .where(and(eq(previews.canonicalRepoId, input.repo), eq(previews.prId, input.prId)));
}

async function setup(
  provision: AsyncDeployDeps["provisionPreview"],
): Promise<{ deps: AsyncDeployDeps; outcomes: TelemetryDeployOutcome[] }> {
  testDb = await createTestDb();
  const outcomes: TelemetryDeployOutcome[] = [];
  const deps = {
    db: testDb.db,
    previewDb: {},
    app: {},
    dataVolumes: {},
    legacyTtlMs: 72 * 3600_000,
    telemetry: {
      reportDeployOutcome: (outcome: TelemetryDeployOutcome) => outcomes.push(outcome),
    },
    provisionPreview: provision,
  } as unknown as AsyncDeployDeps;
  return { deps, outcomes };
}

describe("acceptAsyncDeploy intent dedup", () => {
  test("different intent runs after the in-flight deploy and ends on the newest image", async () => {
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const provisioned: ProvisionInput[] = [];
    let calls = 0;
    const { deps, outcomes } = await setup(async (provisionDeps, input) => {
      provisioned.push(input);
      calls += 1;
      if (calls === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      await markRunning(provisionDeps.db, input);
      return { ok: true, value: { ok: true } } as never;
    });

    const first = baseInput();
    const acceptedFirst = await acceptAsyncDeploy(deps, first);
    expect(acceptedFirst).toMatchObject({ ok: true, value: { launch: true } });
    const run = runAsyncDeploy(deps, first, "full_replace");
    await firstStarted.promise;

    const second = baseInput({ appImage: "ghcr.io/org/myapp:sha-2" });
    const acceptedSecond = await acceptAsyncDeploy(deps, second);
    expect(acceptedSecond).toMatchObject({
      ok: true,
      value: { launch: false, superseded: true },
    });

    releaseFirst.resolve();
    await run;

    expect(provisioned.map((input) => input.appImage)).toEqual([
      "ghcr.io/org/myapp:sha-1",
      "ghcr.io/org/myapp:sha-2",
    ]);
    const row = await getPreviewRow(deps.db, REPO, PR_ID);
    expect(row).toMatchObject({ status: "running", appImage: "ghcr.io/org/myapp:sha-2" });
    expect(outcomes.map((outcome) => outcome.outcome)).toEqual(["running", "running"]);
  });

  test("identical intent dedups with one provision and no superseded flag", async () => {
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const provisioned: ProvisionInput[] = [];
    const { deps } = await setup(async (provisionDeps, input) => {
      provisioned.push(input);
      firstStarted.resolve();
      await releaseFirst.promise;
      await markRunning(provisionDeps.db, input);
      return { ok: true, value: { ok: true } } as never;
    });

    const first = baseInput({ appEnv: ["B=2", "A=1"] });
    expect(await acceptAsyncDeploy(deps, first)).toMatchObject({
      ok: true,
      value: { launch: true },
    });
    const run = runAsyncDeploy(deps, first, "full_replace");
    await firstStarted.promise;

    const same = baseInput({ appEnv: ["A=1", "B=2"] });
    const acceptedSame = await acceptAsyncDeploy(deps, same);
    expect(acceptedSame.ok).toBe(true);
    if (acceptedSame.ok) {
      expect(acceptedSame.value).toMatchObject({ launch: false });
      expect("superseded" in acceptedSame.value).toBe(false);
    }

    releaseFirst.resolve();
    await run;
    expect(provisioned).toHaveLength(1);
  });

  test("reseed true queued mid-deploy runs after the in-flight deploy", async () => {
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const provisioned: ProvisionInput[] = [];
    let calls = 0;
    const { deps } = await setup(async (provisionDeps, input) => {
      provisioned.push(input);
      calls += 1;
      if (calls === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      await markRunning(provisionDeps.db, input);
      return { ok: true, value: { ok: true } } as never;
    });

    const seed = { image: "ghcr.io/org/myapp-seed:sha-1", env: [], args: [] };
    const first = baseInput({ seed });
    expect(await acceptAsyncDeploy(deps, first)).toMatchObject({
      ok: true,
      value: { launch: true },
    });
    const run = runAsyncDeploy(deps, first, "full_replace");
    await firstStarted.promise;

    const reseed = baseInput({ seed, reseed: true });
    const accepted = await acceptAsyncDeploy(deps, reseed);
    expect(accepted).toMatchObject({
      ok: true,
      value: { launch: false, superseded: true },
    });

    releaseFirst.resolve();
    await run;
    expect(provisioned).toHaveLength(2);
    expect(provisioned[1]).toMatchObject({ reseed: true, seed });
  });

  test("chain cap marks the row failed with preview_deploy_superseded", async () => {
    const gates = [deferred(), deferred(), deferred(), deferred()];
    const started = gates.map(() => deferred());
    const provisioned: ProvisionInput[] = [];
    let calls = 0;
    const { deps, outcomes } = await setup(async (provisionDeps, input) => {
      const index = calls;
      calls += 1;
      provisioned.push(input);
      started[index]!.resolve();
      await gates[index]!.promise;
      await markRunning(provisionDeps.db, input);
      return { ok: true, value: { ok: true } } as never;
    });

    const first = baseInput();
    expect(await acceptAsyncDeploy(deps, first)).toMatchObject({
      ok: true,
      value: { launch: true },
    });
    const run = runAsyncDeploy(deps, first, "full_replace");
    await started[0]!.promise;

    const second = baseInput({ appImage: "ghcr.io/org/myapp:sha-2" });
    expect(await acceptAsyncDeploy(deps, second)).toMatchObject({
      ok: true,
      value: { launch: false, superseded: true },
    });
    gates[0]!.resolve();
    await started[1]!.promise;

    const third = baseInput({ appImage: "ghcr.io/org/myapp:sha-3" });
    expect(await acceptAsyncDeploy(deps, third)).toMatchObject({
      ok: true,
      value: { launch: false, superseded: true },
    });
    gates[1]!.resolve();
    await started[2]!.promise;

    const fourth = baseInput({ appImage: "ghcr.io/org/myapp:sha-4" });
    expect(await acceptAsyncDeploy(deps, fourth)).toMatchObject({
      ok: true,
      value: { launch: false, superseded: true },
    });
    gates[2]!.resolve();
    await run;

    expect(provisioned.map((input) => input.appImage)).toEqual([
      "ghcr.io/org/myapp:sha-1",
      "ghcr.io/org/myapp:sha-2",
      "ghcr.io/org/myapp:sha-3",
    ]);
    const row = await getPreviewRow(deps.db, REPO, PR_ID);
    expect(row).toMatchObject({ status: "failed", lastError: "preview_deploy_superseded" });
    expect(row?.lastErrorDetail).toContain("follow-ups");
    expect(outcomes.map((outcome) => outcome.outcome)).toEqual([
      "running",
      "running",
      "running",
      "failed",
    ]);
    expect(outcomes[3]).toMatchObject({
      outcome: "failed",
      failureClass: "preview_deploy_superseded",
    });
  });

  test("accept during attempt completion keeps its own in-flight marker", async () => {
    const secondStarted = deferred();
    const releaseSecond = deferred();
    const provisioned: ProvisionInput[] = [];
    let calls = 0;
    let acceptedDuringFinish: ReturnType<typeof acceptAsyncDeploy> | undefined;
    let secondRun: Promise<void> | undefined;
    let notifyReport!: () => void;
    const firstReported = new Promise<void>((resolve) => {
      notifyReport = resolve;
    });
    const { deps, outcomes } = await setup(async (provisionDeps, input) => {
      provisioned.push(input);
      calls += 1;
      if (calls === 2) {
        secondStarted.resolve();
        await releaseSecond.promise;
      }
      await markRunning(provisionDeps.db, input);
      return { ok: true, value: { ok: true } } as never;
    });
    const second = baseInput({ appImage: "ghcr.io/org/myapp:sha-2" });
    const originalTelemetry = deps.telemetry;
    deps.telemetry = {
      reportDeployOutcome: (outcome) => {
        originalTelemetry.reportDeployOutcome(outcome);
        if (!acceptedDuringFinish) {
          acceptedDuringFinish = acceptAsyncDeploy(deps, second).then((accepted) => {
            if (accepted.ok && accepted.value.launch) {
              secondRun = runAsyncDeploy(deps, second, "full_replace");
            }
            return accepted;
          });
          notifyReport();
        }
      },
    };

    const first = baseInput();
    expect(await acceptAsyncDeploy(deps, first)).toMatchObject({
      ok: true,
      value: { launch: true },
    });
    const firstRun = runAsyncDeploy(deps, first, "full_replace");
    await firstReported;
    const acceptedSecond = await acceptedDuringFinish!;
    expect(acceptedSecond).toMatchObject({ ok: true, value: { launch: true } });
    await secondStarted.promise;
    await firstRun;

    const third = baseInput({ appImage: "ghcr.io/org/myapp:sha-3" });
    const acceptedThird = await acceptAsyncDeploy(deps, third);
    expect(acceptedThird).toMatchObject({
      ok: true,
      value: { launch: false, superseded: true },
    });

    releaseSecond.resolve();
    await secondRun;
    expect(provisioned.map((input) => input.appImage)).toEqual([
      "ghcr.io/org/myapp:sha-1",
      "ghcr.io/org/myapp:sha-2",
      "ghcr.io/org/myapp:sha-3",
    ]);
    expect(outcomes.map((outcome) => outcome.outcome)).toEqual(["running", "running", "running"]);
  });

  test("failed follow-up claim marks the row failed and reports telemetry", async () => {
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const provisioned: ProvisionInput[] = [];
    const { deps, outcomes } = await setup(async (provisionDeps, input) => {
      provisioned.push(input);
      if (provisioned.length === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      await markRunning(provisionDeps.db, input);
      return { ok: true, value: { ok: true } } as never;
    });

    const first = baseInput();
    expect(await acceptAsyncDeploy(deps, first)).toMatchObject({
      ok: true,
      value: { launch: true },
    });
    const run = runAsyncDeploy(deps, first, "full_replace");
    await firstStarted.promise;

    const queuedHostname = "pr-42.taken.preview.example.com";
    const second = baseInput({
      appImage: "ghcr.io/org/myapp:sha-2",
      hostname: queuedHostname,
    });
    expect(await acceptAsyncDeploy(deps, second)).toMatchObject({
      ok: true,
      value: { launch: false, superseded: true },
    });
    await deps.db.insert(previews).values({
      canonicalRepoId: "https://github.com/org/other",
      prId: 7,
      slug: "other",
      hostname: queuedHostname,
      status: "running",
    });

    releaseFirst.resolve();
    await run;

    expect(provisioned).toHaveLength(1);
    const row = await getPreviewRow(deps.db, REPO, PR_ID);
    expect(row).toMatchObject({ status: "failed", lastError: "preview_deploy_claim_failed" });
    expect(row?.lastErrorDetail).toContain("hostname_taken");
    expect(outcomes.map((outcome) => outcome.outcome)).toEqual(["running", "failed"]);
    expect(outcomes[1]).toMatchObject({
      outcome: "failed",
      failureClass: "preview_deploy_claim_failed",
    });
  });

  test("provider conflict returns 409 preview_deploy_in_progress with detail", async () => {
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const { deps } = await setup(async (provisionDeps, input) => {
      firstStarted.resolve();
      await releaseFirst.promise;
      await markRunning(provisionDeps.db, input);
      return { ok: true, value: { ok: true } } as never;
    });

    const first = baseInput();
    await acceptAsyncDeploy(deps, first);
    const run = runAsyncDeploy(deps, first, "full_replace");
    await firstStarted.promise;

    const sqlite = baseInput({
      plan: { ...baseInput().plan, provider: "sqlite", dbName: "sprout_myapp_pr42" },
    });
    const rejected = await acceptAsyncDeploy(deps, sqlite);
    expect(rejected).toMatchObject({
      ok: false,
      status: 409,
      error: "preview_deploy_in_progress",
    });
    if (!rejected.ok) {
      expect(rejected.detail).toContain("plan.provider");
    }

    releaseFirst.resolve();
    await run;
  });
});
