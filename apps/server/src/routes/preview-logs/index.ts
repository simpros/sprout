import { Elysia } from "elysia";
import type { LifecycleDeps } from "../../libs/preview/lifecycle.ts";
import { mapResult } from "../../libs/result-map.ts";
import type { AuthContext } from "../../plugins/auth.ts";
import * as PreviewLogsModel from "./model.ts";
import * as previewLogsService from "./service.ts";

export function previewLogsRoutes(deps: LifecycleDeps) {
  return new Elysia().get(
    "/previews/:id/logs",
    {
      params: PreviewLogsModel.PreviewsByIdLogsGet.Params,
      query: PreviewLogsModel.PreviewsByIdLogsGet.Query,
    },
    async ({
      params,
      query,
      auth,
    }: {
      params: PreviewLogsModel.PreviewsByIdLogsGet["Params"];
      query: PreviewLogsModel.PreviewsByIdLogsGet["Query"];
      auth?: AuthContext | null;
    }) =>
      mapResult(
        await previewLogsService.getPreviewLogs(deps, {
          auth: auth ?? null,
          id: params.id,
          canonical_repo_id: query.canonical_repo_id,
          tail: query.tail,
        }),
      ),
  );
}
