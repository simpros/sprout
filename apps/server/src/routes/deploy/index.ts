import { Elysia, problem, status } from "elysia";
import { mapResult } from "../../libs/result-map.ts";
import type { AuthContext } from "../../plugins/auth.ts";
import * as DeployModel from "./model.ts";
import * as deployService from "./service.ts";

export function deployRoutes(deps: deployService.DeployDeps) {
  return new Elysia()
    .post(
      "/deploy",
      { body: DeployModel.DeployPost.Body },
      async ({
        body,
        auth,
      }: {
        body: DeployModel.DeployPost["Body"];
        auth?: AuthContext | null;
      }) => {
        const outcome = await deployService.deployPreview(deps, { auth: auth ?? null, body });
        if (!outcome.ok) {
          return problem(outcome.status, {
            type: outcome.error,
            code: outcome.error,
            ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}),
          });
        }
        return status(outcome.status, outcome.body);
      },
    )
    .get(
      "/preview",
      { query: DeployModel.PreviewGet.Query },
      async ({
        query,
        auth,
      }: {
        query: DeployModel.PreviewGet["Query"];
        auth?: AuthContext | null;
      }) =>
        mapResult(
          await deployService.getPreviewSnapshot(deps, {
            auth: auth ?? null,
            query,
            mailboxUrl: deps.materialization.mail?.uiUrl,
          }),
        ),
    )
    .post(
      "/teardown",
      { body: DeployModel.TeardownPost.Body },
      async ({
        body,
        auth,
      }: {
        body: DeployModel.TeardownPost["Body"];
        auth?: AuthContext | null;
      }) => mapResult(await deployService.teardownPreviewFor(deps, { auth: auth ?? null, body })),
    );
}
