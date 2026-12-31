import { Elysia, problem } from "elysia";
import type { LifecycleDeps } from "../../libs/preview/lifecycle.ts";
import { mapResult } from "../../libs/result-map.ts";
import { requireAdmin } from "../../plugins/auth.ts";
import * as IntrospectionModel from "./model.ts";
import * as introspectionService from "./service.ts";

export type IntrospectionDeps = LifecycleDeps & {
  mailboxUrl?: string;
  legacyTtlMs: number;
};

export function introspectionRoutes(deps: IntrospectionDeps) {
  return new Elysia()
    .get("/previews", { beforeHandle: requireAdmin }, async () =>
      mapResult(
        await introspectionService.listPreviews(deps.db, deps.mailboxUrl, deps.legacyTtlMs),
      ),
    )
    .get("/doctor", { beforeHandle: requireAdmin }, async () => {
      const result = await introspectionService.doctor(deps);
      if (result.ok) {
        return {
          ok: true,
          postgres: result.postgres,
          docker: result.docker,
          orphans: result.orphans,
        };
      }
      return problem(503, {
        type: "doctor_failed",
        code: "doctor_failed",
        ok: false,
        postgres: result.postgres,
        docker: result.docker,
        orphans: result.orphans,
      });
    })
    .post(
      "/drop",
      {
        beforeHandle: requireAdmin,
        body: IntrospectionModel.DropPost.Body,
      },
      async ({ body }) => {
        const outcome = await introspectionService.drop(deps, body);
        if (outcome.ok) return outcome.body;
        return problem(outcome.status, {
          type: outcome.error,
          code: outcome.error,
          ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}),
          ...(outcome.plan !== undefined ? { plan: outcome.plan } : {}),
        });
      },
    );
}
