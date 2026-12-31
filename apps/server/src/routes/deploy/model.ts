import {
  ENV_TARGET_RE,
  LABEL_KEY_RE,
  MAX_SERVICES,
  PREVIEW_ENV_KEYS,
  SERVICE_NAME_RE,
  isDbProvider,
  isServicePort,
  parseDbSpec,
  parseDurationMs,
  parseMailSpec,
  parsePreviewAuthSpec,
  parsePreviewGovernanceField,
  parsePreviewVolumes,
  parseServicePath,
  validateHostnameValue,
} from "@sprout/preview-env";
import { t, type UnwrapModels } from "elysia";
import { positiveIntSchema, repoIdSchema, slugSchema } from "../../libs/schemas.ts";

const nonBlank = t.Refine(t.String(), (value) => value.trim() !== "");
const hostname = t.Refine(
  t.String(),
  (value) => validateHostnameValue(value.trim(), "static_or_template").ok,
);
const serviceName = t.Refine(t.String(), (value) => SERVICE_NAME_RE.test(value.trim()));
const servicePath = t.Refine(t.String(), (value) => {
  const path = value.trim();
  return path === "" || parseServicePath(path).ok;
});
const volume = t.Refine(t.String(), (value) => parsePreviewVolumes([value]).ok);
const duration = t.Refine(t.String(), (value) => parseDurationMs(value) !== null);
const governance = t.Refine(t.String(), (value) => parsePreviewGovernanceField(value).ok);
const absolutePath = t.Refine(t.String(), (value) => value.trim().startsWith("/"));
const dbProvider = t.Refine(t.String(), (value) => isDbProvider(value.trim()));
const dbFile = t.Refine(t.String(), (value) => parseDbSpec({ file: value }).ok);
const dbRoles = t.Refine(t.String(), (value) => parseDbSpec({ roles: value }).ok);
const envEntry = t.Refine(t.String(), (value) => value.indexOf("=") > 0);
const envTarget = t.Refine(t.String(), (value) => ENV_TARGET_RE.test(value.trim()));
const envKey = t.String({ pattern: ENV_TARGET_RE.source });
const labelKey = t.String({ pattern: LABEL_KEY_RE.source });
const previewEnvKey = t.UnionEnum(PREVIEW_ENV_KEYS);
const mailMode = t.Refine(t.String(), (value) => parseMailSpec(value).ok);
const mailNone = t.Refine(t.String(), (value) => value.trim() === "none");
const mailEnabled = t.Refine(t.String(), (value) => value.trim() === "enabled");
const mailFrom = t.Refine(t.String(), (value) => parseMailSpec({ from: value }).ok);
const authMode = t.Refine(t.String(), (value) => parsePreviewAuthSpec(value).ok);

const labelsSchema = t.Record(t.String(), nonBlank, {
  propertyNames: labelKey,
});

const serviceEnvSchema = t.Record(t.String(), t.String(), {
  propertyNames: envKey,
});

const previewEnvSchema = t.Record(t.String(), envTarget, {
  propertyNames: previewEnvKey,
});

const healthBody = t.Object({
  path: absolutePath,
  interval: duration,
  timeout: duration,
  expect: t.Integer({ minimum: 100, maximum: 599 }),
});

const serviceBody = t.Object({
  name: serviceName,
  image: nonBlank,
  hostname: t.Optional(hostname),
  path: t.Optional(servicePath),
  port: t.Optional(t.Refine(t.Integer(), isServicePort)),
  env: t.Optional(serviceEnvSchema),
  labels: t.Optional(labelsSchema),
});

const dbBody = t.Object(
  {
    provider: t.Optional(dbProvider),
    path: t.Optional(absolutePath),
    file: t.Optional(dbFile),
    roles: t.Optional(dbRoles),
  },
  { additionalProperties: t.Never() },
);

const mailBody = t.Union([
  mailMode,
  t.Object({ mode: mailNone }, { additionalProperties: t.Never() }),
  t.Object(
    {
      mode: t.Optional(mailEnabled),
      from: t.Optional(mailFrom),
    },
    { additionalProperties: t.Never() },
  ),
]);

const authBody = t.Union([
  authMode,
  t.Object({ mode: t.Optional(authMode) }, { additionalProperties: t.Never() }),
]);

export const DeployPost = {
  Body: t.Object({
    canonical_repo_id: repoIdSchema,
    pr_id: positiveIntSchema,
    slug: slugSchema,
    hostname,
    app_image: t.String({ minLength: 1 }),
    env: t.Optional(previewEnvSchema),
    db: t.Optional(dbBody),
    mail: t.Optional(mailBody),
    auth: t.Optional(authBody),
    health: t.Optional(healthBody),
    seed_image: t.Optional(t.String({ minLength: 1 })),
    seed_env: t.Optional(t.Array(envEntry, { maxItems: 16 })),
    seed_arg: t.Optional(t.Array(t.String(), { maxItems: 16 })),
    app_env: t.Optional(t.Array(envEntry, { maxItems: 32 })),
    services: t.Optional(t.Array(serviceBody, { maxItems: MAX_SERVICES })),
    labels: t.Optional(labelsSchema),
    volumes: t.Optional(t.Array(volume)),
    reseed: t.Optional(t.Boolean()),
    ttl: t.Optional(governance),
    idle_teardown: t.Optional(governance),
  }),
} as const;

export type DeployPost = UnwrapModels<typeof DeployPost>;

export const PreviewGet = {
  Query: t.Object({
    canonical_repo_id: repoIdSchema,
    pr_id: positiveIntSchema,
  }),
} as const;

export type PreviewGet = UnwrapModels<typeof PreviewGet>;

export const TeardownPost = {
  Body: t.Object({
    canonical_repo_id: repoIdSchema,
    pr_id: positiveIntSchema,
  }),
} as const;

export type TeardownPost = UnwrapModels<typeof TeardownPost>;
