import type { LifecycleDeps } from "../../libs/preview/lifecycle.ts";
import { readPreviewLogs } from "../../libs/preview/preview-logs.ts";
import type { Result } from "../../libs/preview/result.ts";
import { requireReadablePreviewRow } from "../../libs/result-map.ts";
import type { AuthContext } from "../../plugins/auth.ts";

export const DEFAULT_LOG_TAIL = 100;
export const MAX_LOG_TAIL = 10_000;

export type PreviewLogsSnapshot = {
  ok: true;
  canonical_repo_id: string;
  pr_id: number;
  tail: number;
  app: string;
  seed: string;
};

function parseTail(raw: string | undefined): Result<number> {
  if (raw === undefined || raw.trim() === "") {
    return { ok: true, value: DEFAULT_LOG_TAIL };
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    return { ok: false, status: 422, error: "invalid_tail" };
  }
  return { ok: true, value: Math.min(n, MAX_LOG_TAIL) };
}

export async function getPreviewLogs(
  deps: LifecycleDeps,
  input: {
    auth: AuthContext | null;
    id: string;
    canonical_repo_id: string;
    tail?: string;
  },
): Promise<Result<PreviewLogsSnapshot>> {
  const preview = await requireReadablePreviewRow(
    deps,
    input.auth,
    input.canonical_repo_id,
    input.id,
  );
  if (!preview.ok) return preview;

  const tail = parseTail(input.tail);
  if (!tail.ok) return tail;

  const { app, seed } = await readPreviewLogs(deps, {
    slug: preview.value.slug,
    prId: preview.value.prId,
    tail: tail.value,
    storedSeedLog: preview.value.seedLog,
  });
  return {
    ok: true,
    value: {
      ok: true,
      canonical_repo_id: preview.value.canonicalRepoId,
      pr_id: preview.value.prId,
      tail: tail.value,
      app,
      seed,
    },
  };
}
