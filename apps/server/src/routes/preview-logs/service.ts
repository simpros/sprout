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

export async function getPreviewLogs(
  deps: LifecycleDeps,
  input: {
    auth: AuthContext | null;
    id: number;
    canonical_repo_id: string;
    tail?: number;
  },
): Promise<Result<PreviewLogsSnapshot>> {
  const preview = await requireReadablePreviewRow(
    deps,
    input.auth,
    input.canonical_repo_id,
    input.id,
  );
  if (!preview.ok) return preview;

  const tail = Math.min(input.tail ?? DEFAULT_LOG_TAIL, MAX_LOG_TAIL);

  const { app, seed } = await readPreviewLogs(deps, {
    slug: preview.value.slug,
    prId: preview.value.prId,
    tail,
    storedSeedLog: preview.value.seedLog,
  });
  return {
    ok: true,
    value: {
      ok: true,
      canonical_repo_id: preview.value.canonicalRepoId,
      pr_id: preview.value.prId,
      tail,
      app,
      seed,
    },
  };
}
