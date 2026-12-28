import { type Span, SpanStatusCode, trace } from "@opentelemetry/api";
import type { TelemetryDeployHook, TelemetryDeployOutcome } from "../telemetry/contract.ts";
import { TRACER_NAME } from "../telemetry/tracer-name.ts";
import { parseBringUpPlan } from "./bring-up.ts";
import { deployIntentFingerprint } from "./deploy-intent.ts";
import { captureDeployOutcome } from "./deploy-outcome.ts";
import {
  claimDeployIntent,
  provisionPreview as defaultProvisionPreview,
  getPreviewRow,
  type LifecycleDeps,
  markPreviewFailed,
  type PreviewRow,
  type ProvisionInput,
  withPreviewLock,
} from "./lifecycle.ts";
import type { Result } from "./result.ts";
import { parsePreviewStatus } from "./snapshot.ts";
import { createPhaseCollector } from "./timing.ts";
import type { BringUpPlan } from "./types.ts";

export { deployIntentFingerprint };

/**
 * Deploy dedup and follow-up chaining are process-local: one gateway
 * replica owns a preview's deploy chain while replicas do not share this map.
 */
const inFlightDeploys = new Map<string, InFlightDeploy>();
const MAX_DEPLOY_FOLLOW_UPS = 2;
let nextInFlightToken = 1;

type InFlightDeploy = {
  token: number;
  slug: string;
  dbName: string | null;
  provider: ProvisionInput["plan"]["provider"];
  fingerprint: string;
  next?: ProvisionInput;
  followUps: number;
};

export type AcceptDeployOutcome = {
  row: PreviewRow;
  launch: boolean;
  superseded?: true;
};

function previewKey(repo: string, prId: number): string {
  return `${repo}\0${prId}`;
}

function intentConflict(pending: InFlightDeploy, input: ProvisionInput): string | null {
  if (pending.provider !== input.plan.provider) {
    return `plan.provider changed from ${pending.provider} to ${input.plan.provider} while a deploy is in progress`;
  }
  if (pending.slug !== input.slug) {
    return `slug changed from ${pending.slug} to ${input.slug} while a deploy is in progress`;
  }
  if (pending.dbName !== input.plan.dbName) {
    return `plan.dbName changed from ${pending.dbName ?? "null"} to ${input.plan.dbName ?? "null"} while a deploy is in progress`;
  }
  return null;
}

async function claimAndMarkInFlightLocked(
  deps: LifecycleDeps,
  input: ProvisionInput,
  followUps: number,
): Promise<Result<{ row: PreviewRow; plan: BringUpPlan; token: number }>> {
  const claimed = await claimDeployIntent(deps, input);
  if (!claimed.ok) return claimed;
  const token = nextInFlightToken++;
  inFlightDeploys.set(previewKey(input.repo, input.prId), {
    token,
    slug: input.slug,
    dbName: input.plan.dbName,
    provider: input.plan.provider,
    fingerprint: deployIntentFingerprint(input),
    followUps,
  });
  return {
    ok: true,
    value: { row: claimed.value, plan: parseBringUpPlan(claimed.value.bringUpPlan), token },
  };
}

export async function acceptAsyncDeploy(
  deps: LifecycleDeps,
  input: ProvisionInput,
): Promise<Result<AcceptDeployOutcome>> {
  return withPreviewLock(input.repo, input.prId, async () => {
    const key = previewKey(input.repo, input.prId);
    for (;;) {
      const pending = inFlightDeploys.get(key);

      if (pending) {
        const conflict = intentConflict(pending, input);
        if (conflict !== null) {
          return {
            ok: false,
            status: 409,
            error: "preview_deploy_in_progress",
            detail: conflict,
          };
        }
        const row = await getPreviewRow(deps.db, input.repo, input.prId);
        // Finishing an attempt may drop its marker without taking this lock;
        // if that happened while we awaited the row, start over as a fresh claim.
        if (inFlightDeploys.get(key) !== pending) continue;
        if (!row || row.status === "removed") {
          return {
            ok: false,
            status: 409,
            error: "preview_deploy_in_progress",
            detail: "preview row is unavailable while a deploy is in progress",
          };
        }
        if (deployIntentFingerprint(input) === pending.fingerprint) {
          pending.next = undefined;
          return { ok: true, value: { row, launch: false } };
        }
        pending.next = input;
        return { ok: true, value: { row, launch: false, superseded: true } };
      }

      const claimed = await claimAndMarkInFlightLocked(deps, input, 0);
      if (!claimed.ok) return claimed;
      return { ok: true, value: { row: claimed.value.row, launch: true } };
    }
  });
}

export type AsyncDeployDeps = LifecycleDeps & {
  telemetry: TelemetryDeployHook;
  provisionPreview?: typeof defaultProvisionPreview;
};

type DeployStep = {
  input: ProvisionInput;
  plan: BringUpPlan;
  token: number | undefined;
};

export async function runAsyncDeploy(
  deps: AsyncDeployDeps,
  input: ProvisionInput,
  plan: BringUpPlan,
): Promise<void> {
  let step: DeployStep | null = {
    input,
    plan,
    token: inFlightDeploys.get(previewKey(input.repo, input.prId))?.token,
  };
  while (step !== null) {
    const current = step;
    try {
      await runDeployAttempt(deps, current.input, current.plan, current.token);
    } catch (err) {
      await withPreviewLock(current.input.repo, current.input.prId, async () => {
        const key = previewKey(current.input.repo, current.input.prId);
        const entry = inFlightDeploys.get(key);
        if (entry !== undefined && entry.token === current.token) {
          inFlightDeploys.delete(key);
        }
      });
      throw err;
    }
    step = await advanceDeployChain(deps, current.input, current.token);
  }
}

async function runDeployAttempt(
  deps: AsyncDeployDeps,
  input: ProvisionInput,
  plan: BringUpPlan,
  token: number | undefined,
): Promise<void> {
  const startedAt = Date.now();
  const phases = createPhaseCollector();
  const tracer = trace.getTracer(TRACER_NAME);
  await tracer.startActiveSpan(
    "preview.deploy",
    {
      // Detached from the accepting request span: its own root trace,
      // correlated by sprout.* attributes rather than the trace id.
      root: true,
      attributes: {
        "sprout.repo": input.repo,
        "sprout.pr": input.prId,
        "sprout.slug": input.slug,
        "sprout.plan": plan,
      },
    },
    async (span) => {
      const { outcome, caught } = await attemptDeploy(deps, input, plan, token, {
        startedAt,
        phases,
      });
      applyDeploySpanStatus(span, outcome, caught);
      span.end();
    },
  );
}

async function reportQueuedFailure(
  deps: AsyncDeployDeps,
  input: ProvisionInput,
  plan: BringUpPlan,
): Promise<void> {
  const outcome = await captureDeployOutcome(deps.db, {
    repo: input.repo,
    prId: input.prId,
    plan,
    startedAt: Date.now(),
    phaseMs: {},
  });
  if (outcome) deps.telemetry.reportDeployOutcome(outcome);
}

async function advanceDeployChain(
  deps: AsyncDeployDeps,
  finished: ProvisionInput,
  finishedToken: number | undefined,
): Promise<DeployStep | null> {
  return withPreviewLock(finished.repo, finished.prId, async () => {
    const key = previewKey(finished.repo, finished.prId);
    const entry = inFlightDeploys.get(key);
    if (!entry || entry.token !== finishedToken) return null;

    const next = entry.next;
    if (next === undefined) {
      inFlightDeploys.delete(key);
      return null;
    }

    if (entry.followUps >= MAX_DEPLOY_FOLLOW_UPS) {
      const row = await getPreviewRow(deps.db, next.repo, next.prId);
      if (row && row.status !== "removing" && row.status !== "removed") {
        const plan = parseBringUpPlan(row.bringUpPlan);
        await markPreviewFailed(
          deps.db,
          next.repo,
          next.prId,
          "preview_deploy_superseded",
          `deploy chain reached ${MAX_DEPLOY_FOLLOW_UPS} follow-ups`,
        );
        await reportQueuedFailure(deps, next, plan);
      }
      inFlightDeploys.delete(key);
      return null;
    }

    const current = await getPreviewRow(deps.db, next.repo, next.prId);
    if (!current || current.status === "removing" || current.status === "removed") {
      inFlightDeploys.delete(key);
      return null;
    }

    const started = await claimAndMarkInFlightLocked(deps, next, entry.followUps + 1);
    if (!started.ok) {
      const detail = started.detail ? `${started.error}: ${started.detail}` : started.error;
      await markPreviewFailed(deps.db, next.repo, next.prId, "preview_deploy_claim_failed", detail);
      await reportQueuedFailure(deps, next, parseBringUpPlan(current.bringUpPlan));
      inFlightDeploys.delete(key);
      return null;
    }
    return { input: next, plan: started.value.plan, token: started.value.token };
  });
}

type AttemptClock = {
  startedAt: number;
  phases: ReturnType<typeof createPhaseCollector>;
};

async function attemptDeploy(
  deps: AsyncDeployDeps,
  input: ProvisionInput,
  plan: BringUpPlan,
  token: number | undefined,
  clock: AttemptClock,
): Promise<{ outcome: TelemetryDeployOutcome | null; caught: unknown }> {
  const key = previewKey(input.repo, input.prId);
  let caught: unknown;
  try {
    const provision = deps.provisionPreview ?? defaultProvisionPreview;
    await provision({ ...deps, phaseTimer: clock.phases.timer }, input);
  } catch (err) {
    caught = err;
    console.warn("provision:background_failed", err);
    try {
      await withPreviewLock(input.repo, input.prId, async () => {
        const row = await getPreviewRow(deps.db, input.repo, input.prId);
        if (!row || row.status === "removing" || row.status === "removed") {
          return;
        }
        await markPreviewFailed(deps.db, input.repo, input.prId, "preview_app_deploy_failed");
      });
    } catch {}
  }
  const outcome = await captureDeployOutcome(deps.db, {
    repo: input.repo,
    prId: input.prId,
    plan,
    startedAt: clock.startedAt,
    phaseMs: clock.phases.phaseMs,
  });
  const entry = inFlightDeploys.get(key);
  if (entry !== undefined && entry.token === token && entry.next === undefined) {
    inFlightDeploys.delete(key);
  }
  if (outcome) {
    // exportEvent never rejects, so there is nothing to catch here.
    deps.telemetry.reportDeployOutcome(outcome);
  }
  return { outcome, caught };
}

function applyDeploySpanStatus(
  span: Span,
  outcome: TelemetryDeployOutcome | null,
  caught: unknown,
): void {
  if (outcome) {
    span.setAttribute("sprout.status", outcome.outcome);
    if (outcome.outcome === "failed") {
      span.setStatus({ code: SpanStatusCode.ERROR });
      span.recordException(new Error(outcome.failureClass ?? "deploy_failed"));
    }
    return;
  }
  span.setAttribute("sprout.status", "unknown");
  if (caught !== undefined) {
    span.setStatus({ code: SpanStatusCode.ERROR });
    span.recordException(caught instanceof Error ? caught : new Error(String(caught)));
  }
}

export function gateReadablePreviewRow(row: PreviewRow | null): Result<PreviewRow> {
  if (!row || row.status === "removed") {
    return { ok: false, status: 404, error: "preview_not_found" };
  }

  const status = parsePreviewStatus(row.status);
  if (!status.ok) return status;

  if (status.value === "removing") {
    return {
      ok: false,
      status: 409,
      error: "preview_teardown_in_progress",
    };
  }

  return { ok: true, value: row };
}
