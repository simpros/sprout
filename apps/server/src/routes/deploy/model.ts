import { t, type UnwrapModels } from "elysia";

const healthBody = t.Object({
  path: t.String({ minLength: 1 }),
  interval: t.String({ minLength: 1 }),
  timeout: t.String({ minLength: 1 }),
  expect: t.Number(),
});

const serviceBody = t.Object({
  name: t.String({ minLength: 1 }),
  image: t.String({ minLength: 1 }),
  hostname: t.Optional(t.String({ minLength: 1 })),
  path: t.Optional(t.String({ minLength: 1 })),
  port: t.Optional(t.Integer({ minimum: 1, maximum: 65535 })),
  env: t.Optional(t.Record(t.String(), t.String())),
  labels: t.Optional(t.Record(t.String(), t.String())),
});

const dbBody = t.Object({
  provider: t.Optional(t.String()),
  path: t.Optional(t.String()),
  file: t.Optional(t.String()),
  roles: t.Optional(t.String()),
});

const mailBody = t.Union([
  t.String(),
  t.Object({
    mode: t.Optional(t.String()),
    from: t.Optional(t.String()),
  }),
]);

const authBody = t.Union([
  t.String(),
  t.Object({
    mode: t.Optional(t.String()),
  }),
]);

export const DeployPost = {
  Body: t.Object({
    canonical_repo_id: t.String({ minLength: 1 }),
    pr_id: t.Number(),
    slug: t.String({ minLength: 1 }),
    hostname: t.String({ minLength: 1 }),
    app_image: t.String({ minLength: 1 }),
    env: t.Optional(t.Record(t.String(), t.String())),
    db: t.Optional(dbBody),
    mail: t.Optional(mailBody),
    auth: t.Optional(authBody),
    health: t.Optional(healthBody),
    seed_image: t.Optional(t.String({ minLength: 1 })),
    seed_env: t.Optional(t.Array(t.String())),
    seed_arg: t.Optional(t.Array(t.String())),
    app_env: t.Optional(t.Array(t.String())),
    services: t.Optional(t.Array(serviceBody)),
    labels: t.Optional(t.Record(t.String(), t.String())),
    volumes: t.Optional(t.Array(t.String())),
    reseed: t.Optional(t.Boolean()),
    ttl: t.Optional(t.String({ minLength: 1 })),
    idle_teardown: t.Optional(t.String({ minLength: 1 })),
  }),
} as const;

export type DeployPost = UnwrapModels<typeof DeployPost>;

export const PreviewGet = {
  Query: t.Object({
    canonical_repo_id: t.String({ minLength: 1 }),
    pr_id: t.String({ minLength: 1 }),
  }),
} as const;

export type PreviewGet = UnwrapModels<typeof PreviewGet>;

export const TeardownPost = {
  Body: t.Object({
    canonical_repo_id: t.String({ minLength: 1 }),
    pr_id: t.Number(),
  }),
} as const;

export type TeardownPost = UnwrapModels<typeof TeardownPost>;
