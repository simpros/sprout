import { t, type UnwrapModels } from "elysia";

export const Post = {
  Body: t.Object({
    canonical_repo_id: t.String({ minLength: 1 }),
    slug: t.String({ minLength: 1 }),
  }),
} as const;

export type Post = UnwrapModels<typeof Post>;
