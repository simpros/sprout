import { t, type UnwrapModels } from "elysia";

export const PreviewsByIdLogsGet = {
  Params: t.Object({
    id: t.Integer({ minimum: 1 }),
  }),
  Query: t.Object({
    canonical_repo_id: t.String({ minLength: 1 }),
    tail: t.Optional(t.Integer({ minimum: 1 })),
  }),
} as const;

export type PreviewsByIdLogsGet = UnwrapModels<typeof PreviewsByIdLogsGet>;
