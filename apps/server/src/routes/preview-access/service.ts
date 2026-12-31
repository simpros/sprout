import { and, eq, sql } from "drizzle-orm";
import { previews } from "../../libs/db/schema.ts";
import {
  generateBasicPassword,
  generatePreviewAuthSecret,
  linkExpiryAtMs,
  mintPreviewLinkToken,
  PREVIEW_AUTH_COOKIE,
  PREVIEW_AUTH_PATH,
  safeEqualSecret,
  shareableLink,
  verifyPreviewLinkToken,
} from "../../libs/preview/auth.ts";
import { getPreviewRow, type LifecycleDeps } from "../../libs/preview/lifecycle.ts";
import type { Result } from "../../libs/preview/result.ts";
import { updatePreviewRow } from "../../libs/preview/row.ts";
import { requirePreviewTarget, requireReadablePreviewRow } from "../../libs/result-map.ts";
import type { AuthContext } from "../../plugins/auth.ts";

export type AccessDeps = Pick<LifecycleDeps, "db"> & {
  previewAuth?: { secret: string; address: string };
};

export type ForwardAuthInput = {
  host: string;
  uri: string;
  proto: string;
  cookie: string;
  authorization: string;
};

export type VerifyAccessOutcome =
  | {
      kind: "deny";
      reason: string;
      log: { host: string; repo: string; prId: number };
      headers?: Record<string, string>;
    }
  | { kind: "redirect"; location: string; cookie: string }
  | { kind: "ok" };

export async function verifyPreviewAccess(
  deps: AccessDeps,
  input: ForwardAuthInput,
): Promise<VerifyAccessOutcome> {
  const { host, uri, proto } = input;
  const deny = (
    reason: string,
    identity?: { repo: string; prId: number },
    headers?: Record<string, string>,
  ): VerifyAccessOutcome => ({
    kind: "deny",
    reason,
    log: { host, repo: identity?.repo ?? "", prId: identity?.prId ?? 0 },
    ...(headers ? { headers } : {}),
  });
  if (!deps.previewAuth) {
    return deny("preview_auth_not_configured");
  }
  if (!host) return deny("unknown_preview");
  const [row] = await deps.db
    .select({
      status: previews.status,
      authMode: previews.authMode,
      authSecret: previews.authSecret,
      authBasicUser: previews.authBasicUser,
      authBasicPassword: previews.authBasicPassword,
      canonicalRepoId: previews.canonicalRepoId,
      prId: previews.prId,
    })
    .from(previews)
    .where(and(eq(previews.hostname, host), sql`${previews.status} NOT IN ('removed')`))
    .limit(1);
  if (!row || row.status === "removed" || row.status === "removing") {
    return deny("unknown_preview");
  }
  const identity = { repo: row.canonicalRepoId, prId: row.prId };
  const mode = row.authMode ?? "none";
  if (mode !== "link" && mode !== "basic") {
    return deny("preview_not_gated", identity);
  }
  const path = uri.split("?")[0] ?? "/";
  if (path === PREVIEW_AUTH_PATH) {
    const query = uri.includes("?") ? uri.slice(uri.indexOf("?") + 1) : "";
    const token = new URLSearchParams(query).get("t") ?? "";
    if (!token) return deny("missing", identity);
    if (mode !== "link" || !row.authSecret) {
      return deny("preview_not_gated", identity);
    }
    const checked = verifyPreviewLinkToken({
      gatewaySecret: deps.previewAuth.secret,
      token,
      repo: row.canonicalRepoId,
      prId: row.prId,
      version: row.authSecret,
    });
    if (!checked.ok) return deny(checked.reason, identity);
    const cookie = `${PREVIEW_AUTH_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax`;
    return { kind: "redirect", location: `${proto}://${host}/`, cookie };
  }
  const cookie = input.cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${PREVIEW_AUTH_COOKIE}=`))
    ?.slice(PREVIEW_AUTH_COOKIE.length + 1);
  if (cookie) {
    if (mode !== "link" || !row.authSecret) {
      return deny("preview_not_gated", identity);
    }
    const checked = verifyPreviewLinkToken({
      gatewaySecret: deps.previewAuth.secret,
      token: cookie,
      repo: row.canonicalRepoId,
      prId: row.prId,
      version: row.authSecret,
    });
    if (!checked.ok) return deny(checked.reason, identity);
    return { kind: "ok" };
  }
  if (mode === "basic") {
    const match = /^Basic (.+)$/.exec(input.authorization.trim());
    if (match) {
      const decoded = Buffer.from(match[1]!, "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      const user = sep >= 0 ? decoded.slice(0, sep) : "";
      const password = sep >= 0 ? decoded.slice(sep + 1) : "";
      if (
        row.authBasicUser &&
        row.authBasicPassword &&
        safeEqualSecret(user, row.authBasicUser) &&
        safeEqualSecret(password, row.authBasicPassword)
      ) {
        return { kind: "ok" };
      }
      return deny("basic_rejected", identity);
    }
  }
  return deny("missing", identity, { "www-authenticate": 'Basic realm="preview"' });
}

export type PreviewAccessBody =
  | {
      ok: true;
      auth: "basic";
      username: string;
      password: string;
      hostname: string;
    }
  | {
      ok: true;
      auth: "link";
      url: string;
      expires_at: string;
      hostname: string;
    }
  | {
      ok: true;
      auth: "none";
      hostname: string;
      preview_url: string;
    };

export async function getPreviewAccess(
  deps: AccessDeps,
  input: {
    auth: AuthContext | null;
    query: { canonical_repo_id: string; pr_id: number; expires?: string };
  },
): Promise<Result<PreviewAccessBody>> {
  const result = await requireReadablePreviewRow(
    deps,
    input.auth,
    input.query.canonical_repo_id,
    input.query.pr_id,
  );
  if (!result.ok) return result;
  const row = result.value;
  const mode = row.authMode ?? "none";
  if (mode === "basic") {
    if (!row.authBasicUser || !row.authBasicPassword) {
      return {
        ok: false,
        status: 500,
        error: "preview_auth_missing_credential",
      };
    }
    return {
      ok: true,
      value: {
        ok: true,
        auth: "basic",
        username: row.authBasicUser,
        password: row.authBasicPassword,
        hostname: row.hostname,
      },
    };
  }
  if (mode === "link") {
    if (!deps.previewAuth || !row.authSecret) {
      return {
        ok: false,
        status: 500,
        error: "preview_auth_not_configured",
      };
    }
    const expiresAtMs = linkExpiryAtMs(input.query.expires);
    if (!Number.isFinite(expiresAtMs) || Number.isNaN(new Date(expiresAtMs).getTime())) {
      return {
        ok: false,
        status: 422,
        error: "invalid_expires",
        detail: "--expires must be like 30m, 12h, 7d, or an ISO date",
      };
    }
    const token = mintPreviewLinkToken({
      gatewaySecret: deps.previewAuth.secret,
      repo: row.canonicalRepoId,
      prId: row.prId,
      version: row.authSecret,
      expiresAtMs,
    });
    return {
      ok: true,
      value: {
        ok: true,
        auth: "link",
        url: shareableLink(row.hostname, token),
        expires_at: new Date(expiresAtMs).toISOString(),
        hostname: row.hostname,
      },
    };
  }
  return {
    ok: true,
    value: {
      ok: true,
      auth: "none",
      hostname: row.hostname,
      preview_url: `https://${row.hostname}`,
    },
  };
}

export type RevokeAccessBody =
  | { ok: true; auth: "link"; revoked: true }
  | { ok: true; auth: "basic"; revoked: true; relabel_required: true };

export async function revokePreviewAccess(
  deps: AccessDeps,
  input: {
    auth: AuthContext | null;
    body: { canonical_repo_id: string; pr_id: number };
  },
): Promise<Result<RevokeAccessBody>> {
  const target = requirePreviewTarget(input.auth, input.body.canonical_repo_id, input.body.pr_id);
  if (!target.ok) return target;
  const row = await getPreviewRow(deps.db, target.value.repo, target.value.prId);
  if (!row || row.status === "removed") {
    return { ok: false, status: 404, error: "preview_not_found" };
  }
  const mode = row.authMode ?? "none";
  if (mode === "link") {
    await updatePreviewRow(
      deps.db,
      row,
      { authSecret: generatePreviewAuthSecret() },
      "preview_row_missing_on_revoke",
    );
    return { ok: true, value: { ok: true, auth: "link", revoked: true } };
  }
  if (mode === "basic") {
    await updatePreviewRow(
      deps.db,
      row,
      { authBasicPassword: generateBasicPassword() },
      "preview_row_missing_on_revoke",
    );
    return {
      ok: true,
      value: {
        ok: true,
        auth: "basic",
        revoked: true,
        relabel_required: true,
      },
    };
  }
  return { ok: false, status: 422, error: "access_not_gated" };
}
