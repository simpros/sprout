import { t, type UnwrapModels } from "elysia";

export const Post = {
  Body: t.Object({
    canonical_repo_id: t.String({ minLength: 1 }),
    slug: t.String({ pattern: "^[a-z][a-z0-9]*$" }),
  }),
} as const;

export type Post = UnwrapModels<typeof Post>;

export const TokenByIdDelete = {
  Params: t.Object({
    id: t.String({ pattern: "^[a-f0-9]{64}$" }),
  }),
} as const;

export type TokenByIdDelete = UnwrapModels<typeof TokenByIdDelete>;
