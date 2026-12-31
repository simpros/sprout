import { t, type UnwrapModels } from "elysia";
import { positiveIntSchema, repoIdSchema } from "../../libs/schemas.ts";

export const PreviewsByIdLogsGet = {
  Params: t.Object({
    id: positiveIntSchema,
  }),
  Query: t.Object({
    canonical_repo_id: repoIdSchema,
    tail: t.Optional(positiveIntSchema),
  }),
} as const;

export type PreviewsByIdLogsGet = UnwrapModels<typeof PreviewsByIdLogsGet>;
