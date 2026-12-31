import { t, type UnwrapModels } from "elysia";
import { repoIdSchema, slugSchema } from "../../libs/schemas.ts";

export const Post = {
  Body: t.Object({
    canonical_repo_id: repoIdSchema,
    slug: slugSchema,
  }),
} as const;

export type Post = UnwrapModels<typeof Post>;

export const TokenByIdDelete = {
  Params: t.Object({
    id: t.String({ pattern: "^[a-f0-9]{64}$" }),
  }),
} as const;

export type TokenByIdDelete = UnwrapModels<typeof TokenByIdDelete>;
