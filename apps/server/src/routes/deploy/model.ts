import { t, type UnwrapModels } from "elysia";

const SLUG_PATTERN = "^[a-z][a-z0-9]*$";
const HOSTNAME_PATTERN =
  "^\\s*(?=.{1,253}\\s*$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\\s*$";
const DURATION_PATTERN = "^\\s*0*[1-9][0-9]*[smhd]\\s*$";
const GOVERNANCE_PATTERN = "^\\s*(?:[oO][fF][fF]|0*[1-9][0-9]*[smhd])\\s*$";
const KV_ENTRY_PATTERN = "^[^=]+=[\\s\\S]*$";
const SERVICE_PATH_PATTERN =
  "^\\s*(?:|/|(?=/)(?=.{1,256}\\s*$)(?!.*(?:^|/)\\.\\.(?:/|\\s|$))(?!.*/\\s*$)[A-Za-z0-9._~/-]+)\\s*$";
const VOLUME_PATTERN =
  "^\\s*/(?=[\\s\\S]*[^\\s/])(?!\\.\\.(?:/|\\s|$))(?![\\s\\S]*/\\.\\.(?:/|\\s|$))[\\s\\S]*$";
const ENV_TARGET_PATTERN = "^\\s*[A-Za-z_][A-Za-z0-9_]*\\s*$";
const ENV_KEY_PATTERN = "^[A-Za-z_][A-Za-z0-9_]*$";
const LABEL_KEY_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._/-]*$";
const DB_PROVIDER_PATTERN = "^\\s*(?:postgres|sqlite|none)\\s*$";
const DB_ROLES_PATTERN = "^\\s*(?:single|dual)\\s*$";
const DB_PATH_PATTERN = "^\\s*/[\\s\\S]*$";
const DB_FILE_PATTERN = "^\\s*[^/\\s](?:[^/]*[^/\\s])?\\s*$";
const HEALTH_PATH_PATTERN = "^\\s*/[\\s\\S]*$";
const MAIL_FROM_PATTERN =
  "^\\s*(?=[^\\s]*\\{pr_id\\})(?:[^\\s@{}]|\\{pr_id\\})+@(?:[^\\s@.{}]|\\{pr_id\\})+(?:\\.(?:[^\\s@.{}]|\\{pr_id\\})+)(?:\\.(?:[^\\s@.{}]|\\{pr_id\\})+)*\\s*$";
const PREVIEW_ENV_KEY_PATTERN =
  "^(?:PGHOST|PGPORT|PGUSER|PGPASSWORD|PGDATABASE|PGAPPUSER|PGAPPPASSWORD|DATABASE_URL|MAILHOST|MAILPORT|MAILUSER|MAILPASSWORD|MAILSECURE|MAILUIURL|MAILFROM|MAILFROMNAME|MAILREPLYTO)$";

const labelsSchema = t.Record(t.String(), t.String({ pattern: "\\S" }), {
  propertyNames: t.String({ pattern: LABEL_KEY_PATTERN }),
});

const serviceEnvSchema = t.Record(t.String(), t.String(), {
  propertyNames: t.String({ pattern: ENV_KEY_PATTERN }),
});

const previewEnvSchema = t.Record(t.String(), t.String({ pattern: ENV_TARGET_PATTERN }), {
  propertyNames: t.String({ pattern: PREVIEW_ENV_KEY_PATTERN }),
});

const healthBody = t.Object({
  path: t.String({ pattern: HEALTH_PATH_PATTERN }),
  interval: t.String({ pattern: DURATION_PATTERN }),
  timeout: t.String({ pattern: DURATION_PATTERN }),
  expect: t.Integer({ minimum: 100, maximum: 599 }),
});

const serviceBody = t.Object({
  name: t.String({ pattern: "^\\s*[a-z][a-z0-9]*\\s*$" }),
  image: t.String({ pattern: "\\S" }),
  hostname: t.Optional(t.String({ pattern: HOSTNAME_PATTERN })),
  path: t.Optional(t.String({ pattern: SERVICE_PATH_PATTERN })),
  port: t.Optional(t.Integer({ minimum: 1, maximum: 65535 })),
  env: t.Optional(serviceEnvSchema),
  labels: t.Optional(labelsSchema),
});

const dbBody = t.Object(
  {
    provider: t.Optional(t.String({ pattern: DB_PROVIDER_PATTERN })),
    path: t.Optional(t.String({ pattern: DB_PATH_PATTERN })),
    file: t.Optional(t.String({ pattern: DB_FILE_PATTERN })),
    roles: t.Optional(t.String({ pattern: DB_ROLES_PATTERN })),
  },
  { additionalProperties: t.Never() },
);

const mailFrom = t.String({ pattern: MAIL_FROM_PATTERN });
const mailBody = t.Union([
  t.String({ pattern: "^\\s*(?:enabled|none)\\s*$" }),
  t.Object({ mode: t.String({ pattern: "^\\s*none\\s*$" }) }, { additionalProperties: t.Never() }),
  t.Object(
    {
      mode: t.Optional(t.String({ pattern: "^\\s*enabled\\s*$" })),
      from: t.Optional(mailFrom),
    },
    { additionalProperties: t.Never() },
  ),
]);

const authModePattern = "^\\s*(?:none|basic|link)\\s*$";
const authBody = t.Union([
  t.String({ pattern: authModePattern }),
  t.Object(
    { mode: t.Optional(t.String({ pattern: authModePattern })) },
    { additionalProperties: t.Never() },
  ),
]);

export const DeployPost = {
  Body: t.Object({
    canonical_repo_id: t.String({ minLength: 1 }),
    pr_id: t.Integer({ minimum: 1 }),
    slug: t.String({ pattern: SLUG_PATTERN }),
    hostname: t.String({ pattern: HOSTNAME_PATTERN }),
    app_image: t.String({ minLength: 1 }),
    env: t.Optional(previewEnvSchema),
    db: t.Optional(dbBody),
    mail: t.Optional(mailBody),
    auth: t.Optional(authBody),
    health: t.Optional(healthBody),
    seed_image: t.Optional(t.String({ minLength: 1 })),
    seed_env: t.Optional(t.Array(t.String({ pattern: KV_ENTRY_PATTERN }), { maxItems: 16 })),
    seed_arg: t.Optional(t.Array(t.String(), { maxItems: 16 })),
    app_env: t.Optional(t.Array(t.String({ pattern: KV_ENTRY_PATTERN }), { maxItems: 32 })),
    services: t.Optional(t.Array(serviceBody, { maxItems: 8 })),
    labels: t.Optional(labelsSchema),
    volumes: t.Optional(t.Array(t.String({ pattern: VOLUME_PATTERN }))),
    reseed: t.Optional(t.Boolean()),
    ttl: t.Optional(t.String({ pattern: GOVERNANCE_PATTERN })),
    idle_teardown: t.Optional(t.String({ pattern: GOVERNANCE_PATTERN })),
  }),
} as const;

export type DeployPost = UnwrapModels<typeof DeployPost>;

export const PreviewGet = {
  Query: t.Object({
    canonical_repo_id: t.String({ minLength: 1 }),
    pr_id: t.Integer({ minimum: 1 }),
  }),
} as const;

export type PreviewGet = UnwrapModels<typeof PreviewGet>;

export const TeardownPost = {
  Body: t.Object({
    canonical_repo_id: t.String({ minLength: 1 }),
    pr_id: t.Integer({ minimum: 1 }),
  }),
} as const;

export type TeardownPost = UnwrapModels<typeof TeardownPost>;
