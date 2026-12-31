import { Elysia, problem, status } from "elysia";
import type { StateDb } from "../../libs/db/client.ts";
import { requireAdmin } from "../../plugins/auth.ts";
import * as AdminTokensModel from "./model.ts";
import * as adminTokensService from "./service.ts";

export function adminTokensRoutes(db: StateDb) {
  return new Elysia({ prefix: "/admin" })
    .onBeforeHandle(requireAdmin)
    .get("/tokens", () => adminTokensService.listTokens(db))
    .post("/tokens", { body: AdminTokensModel.Post.Body }, async ({ body }) => {
      const result = await adminTokensService.createDeployToken(db, body);
      if (!result.ok) return problem(409, { type: result.code, code: result.code });
      return status(201, result.token);
    })
    .delete(
      "/tokens/:id",
      { params: AdminTokensModel.TokenByIdDelete.Params },
      async ({ params }) => {
        const found = await adminTokensService.revokeToken(db, params.id);
        if (!found) return problem(404, { type: "not found", code: "not found" });
        return { ok: true };
      },
    );
}
