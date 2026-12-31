import { problem, status, t } from "elysia";
import {
  issueDeployToken,
  listTokens as listTokenRows,
  revokeToken as revokeTokenRow,
  type TokenRow,
} from "../auth/store.ts";
import type { StateDb } from "../infrastructure/db/client.ts";

function tokenResponse(row: TokenRow) {
  return {
    id: row.tokenHash,
    scope: row.scope,
    canonical_repo_id: row.canonicalRepoId,
    created_at: row.createdAt,
    revoked_at: row.revokedAt,
  };
}

export const createDeployTokenBody = t.Object({
  canonical_repo_id: t.String({ minLength: 1 }),
  slug: t.String({ minLength: 1 }),
});

export function listTokens(db: StateDb) {
  return async () => {
    const rows = await listTokenRows(db);
    return { tokens: rows.map(tokenResponse) };
  };
}

export function createDeployToken(db: StateDb) {
  return async ({ body }: { body: { canonical_repo_id: string; slug: string } }) => {
    const result = await issueDeployToken(db, {
      canonicalRepoId: body.canonical_repo_id,
      slug: body.slug,
    });
    if (!result.ok) {
      const code = result.error === "slug_taken" ? "slug_taken" : "slug conflict";
      return problem(409, { type: code, code });
    }
    return status(201, { ...tokenResponse(result.row), token: result.raw });
  };
}

export function revokeToken(db: StateDb) {
  return async ({ params }: { params: { id: string } }) => {
    const found = await revokeTokenRow(db, params.id);
    if (!found) {
      return problem(404, { type: "not found", code: "not found" });
    }
    return { ok: true };
  };
}
