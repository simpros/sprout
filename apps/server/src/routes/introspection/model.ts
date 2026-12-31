import { t, type UnwrapModels } from "elysia";
import { positiveIntSchema, repoIdSchema } from "../../libs/schemas.ts";

export const DropPost = {
  Body: t.Object({
    canonical_repo_id: repoIdSchema,
    pr_id: positiveIntSchema,
    yes: t.Optional(t.Boolean()),
  }),
} as const;

export type DropPost = UnwrapModels<typeof DropPost>;
