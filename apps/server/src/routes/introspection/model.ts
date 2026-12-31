import { t, type UnwrapModels } from "elysia";

export const DropPost = {
  Body: t.Object({
    canonical_repo_id: t.String({ minLength: 1 }),
    pr_id: t.Integer({ minimum: 1 }),
    yes: t.Optional(t.Boolean()),
  }),
} as const;

export type DropPost = UnwrapModels<typeof DropPost>;
