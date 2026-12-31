import { t, type UnwrapModels } from "elysia";

export const PreviewsAccessGet = {
  Query: t.Object({
    canonical_repo_id: t.String({ minLength: 1 }),
    pr_id: t.Integer({ minimum: 1 }),
    expires: t.Optional(
      t.Union([
        t.String({ pattern: "^-?\\d+[smhd]$" }),
        t.String({ format: "date-time" }),
        t.String({ format: "date" }),
      ]),
    ),
  }),
} as const;

export type PreviewsAccessGet = UnwrapModels<typeof PreviewsAccessGet>;

export const PreviewsAccessRevokePost = {
  Body: t.Object({
    canonical_repo_id: t.String({ minLength: 1 }),
    pr_id: t.Integer({ minimum: 1 }),
  }),
} as const;

export type PreviewsAccessRevokePost = UnwrapModels<typeof PreviewsAccessRevokePost>;

export const InternalPreviewAuthGet = {
  Headers: t.Object({
    "x-forwarded-host": t.Optional(t.String()),
    host: t.Optional(t.String()),
    "x-forwarded-uri": t.Optional(t.String()),
    "x-forwarded-proto": t.Optional(t.String()),
    cookie: t.Optional(t.String()),
    authorization: t.Optional(t.String()),
  }),
} as const;

export type InternalPreviewAuthGet = UnwrapModels<typeof InternalPreviewAuthGet>;
