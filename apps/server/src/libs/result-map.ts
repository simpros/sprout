import { problem } from "elysia";
import type { AuthContext } from "../plugins/auth.ts";
import { gateReadablePreviewRow } from "./preview/async-deploy.ts";
import { getPreviewRow, type LifecycleDeps, type PreviewRow } from "./preview/lifecycle.ts";
import type { Result } from "./preview/result.ts";
import { validatePrId } from "./preview-db/names.ts";

export function resolveRepo(auth: AuthContext, requested: string): Result<string> {
  if (auth.scope === "deploy" && auth.canonicalRepoId !== requested) {
    return { ok: false, status: 403, error: "forbidden" };
  }
  return { ok: true, value: requested };
}

/** Shared auth + repo + pr guard for preview endpoints. */
export function requirePreviewTarget(
  auth: AuthContext | null,
  repoId: string,
  prId: number,
): Result<{ repo: string; prId: number }> {
  if (!auth) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  const repo = resolveRepo(auth, repoId);
  if (!repo.ok) return repo;
  const prErr = validatePrId(prId);
  if (prErr) {
    return { ok: false, status: 422, error: prErr };
  }
  return { ok: true, value: { repo: repo.value, prId } };
}

export async function requireReadablePreviewRow(
  deps: Pick<LifecycleDeps, "db">,
  auth: AuthContext | null,
  repoId: string,
  prRaw: string | number,
): Promise<Result<PreviewRow>> {
  const target = requirePreviewTarget(auth, repoId, Number(prRaw));
  if (!target.ok) return target;
  const row = await getPreviewRow(deps.db, target.value.repo, target.value.prId);
  return gateReadablePreviewRow(row);
}

export function mapResult<T>(result: Result<T>) {
  if (!result.ok) {
    return problem(result.status, {
      type: result.error,
      code: result.error,
      ...(result.detail !== undefined ? { detail: result.detail } : {}),
    });
  }
  return result.value;
}

export function stubNotImplemented() {
  return problem(501, { type: "not implemented", code: "not implemented" });
}
