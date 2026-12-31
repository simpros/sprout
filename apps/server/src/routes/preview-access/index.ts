import { Elysia, HTTPError } from "elysia";
import { authDenyLog } from "../../libs/preview/auth.ts";
import { mapResult } from "../../libs/result-map.ts";
import type { AuthContext } from "../../plugins/auth.ts";
import * as PreviewAccessModel from "./model.ts";
import * as previewAccessService from "./service.ts";

class PreviewAuthRequired extends HTTPError.id("preview_auth_required", 401) {
  override readonly headers?: Record<string, string>;

  constructor(
    readonly reason: string,
    headers?: Record<string, string>,
  ) {
    super();
    this.headers = headers;
  }

  extension() {
    return { reason: this.reason };
  }
}

function firstForwardedHost(value: string): string {
  return value.split(",")[0]?.trim() ?? "";
}

export function previewAccessInternalRoutes(deps: previewAccessService.AccessDeps) {
  return new Elysia().get(
    "/v1/internal/preview-auth",
    { headers: PreviewAccessModel.InternalPreviewAuthGet.Headers },
    async ({ headers }) => {
      const host =
        firstForwardedHost(headers["x-forwarded-host"] ?? headers.host ?? "").split(":")[0] ?? "";
      const uri = headers["x-forwarded-uri"] ?? "/";
      const proto = (headers["x-forwarded-proto"] ?? "https").split(",")[0]?.trim() || "https";
      const outcome = await previewAccessService.verifyPreviewAccess(deps, {
        host,
        uri,
        proto,
        cookie: headers.cookie ?? "",
        authorization: headers.authorization ?? "",
      });
      if (outcome.kind === "deny") {
        console.warn(authDenyLog({ ...outcome.log, reason: outcome.reason }));
        return new PreviewAuthRequired(outcome.reason, outcome.headers);
      }
      if (outcome.kind === "redirect") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 302,
          headers: {
            "content-type": "application/json",
            location: outcome.location,
            "set-cookie": outcome.cookie,
          },
        });
      }
      return { ok: true as const };
    },
  );
}

export function previewAccessRoutes(deps: previewAccessService.AccessDeps) {
  return new Elysia()
    .get(
      "/previews/access",
      { query: PreviewAccessModel.PreviewsAccessGet.Query },
      async ({
        query,
        auth,
      }: {
        query: PreviewAccessModel.PreviewsAccessGet["Query"];
        auth?: AuthContext | null;
      }) =>
        mapResult(await previewAccessService.getPreviewAccess(deps, { auth: auth ?? null, query })),
    )
    .post(
      "/previews/access/revoke",
      { body: PreviewAccessModel.PreviewsAccessRevokePost.Body },
      async ({
        body,
        auth,
      }: {
        body: PreviewAccessModel.PreviewsAccessRevokePost["Body"];
        auth?: AuthContext | null;
      }) =>
        mapResult(
          await previewAccessService.revokePreviewAccess(deps, { auth: auth ?? null, body }),
        ),
    );
}
