import {
  issueDeployToken,
  listTokens as listTokenRows,
  revokeToken as revokeTokenRow,
  type TokenRow,
} from "../../libs/auth/store.ts";
import type { StateDb } from "../../libs/db/client.ts";

function tokenResponse(row: TokenRow) {
  return {
    id: row.tokenHash,
    scope: row.scope,
    canonical_repo_id: row.canonicalRepoId,
    created_at: row.createdAt,
    revoked_at: row.revokedAt,
  };
}

export async function listTokens(db: StateDb) {
  const rows = await listTokenRows(db);
  return { tokens: rows.map(tokenResponse) };
}

export async function createDeployToken(
  db: StateDb,
  input: { canonical_repo_id: string; slug: string },
) {
  const result = await issueDeployToken(db, {
    canonicalRepoId: input.canonical_repo_id,
    slug: input.slug,
  });
  if (!result.ok) {
    const code = result.error === "slug_taken" ? "slug_taken" : "slug conflict";
    return { ok: false as const, code };
  }
  return {
    ok: true as const,
    token: { ...tokenResponse(result.row), token: result.raw },
  };
}

export async function revokeToken(db: StateDb, id: string): Promise<boolean> {
  return revokeTokenRow(db, id);
}
