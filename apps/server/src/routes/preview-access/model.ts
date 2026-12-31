import { t, type UnwrapModels } from "elysia";

export const PreviewsAccessGet = {
  Query: t.Object({
    canonical_repo_id: t.String({ minLength: 1 }),
    pr_id: t.String({ minLength: 1 }),
    expires: t.Optional(t.String({ minLength: 1 })),
  }),
} as const;

export type PreviewsAccessGet = UnwrapModels<typeof PreviewsAccessGet>;

export const PreviewsAccessRevokePost = {
  Body: t.Object({
    canonical_repo_id: t.String({ minLength: 1 }),
    pr_id: t.Number(),
  }),
} as const;

export type PreviewsAccessRevokePost = UnwrapModels<typeof PreviewsAccessRevokePost>;
