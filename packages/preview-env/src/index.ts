import type { DbProvider } from "./db.ts";
import type { PreviewEnvIssue, PreviewEnvMap, PreviewEnvProviderIssue } from "./env-keys.ts";
import { envProviderMismatch, parsePreviewEnvMap } from "./env-keys.ts";

export { envProviderMismatch } from "./env-keys.ts";

export {
  authSpecIssueMessage,
  type PreviewAuthMode,
  type PreviewAuthSpec,
  parsePreviewAuthSpec,
  previewAuthMode,
} from "./auth.ts";
export type {
  CanonicalEnvKey,
  MailEnvKey,
  OwnerEnvKey,
  PreviewEnvKey,
  PreviewEnvMap,
} from "./env-keys.ts";
export {
  OWNER_ENV_KEYS,
  PREVIEW_ENV_KEYS,
  previewEnvIssueMessage,
} from "./env-keys.ts";

/** Parse plus provider-scope check: the single entry both CLI and server call. */
export function parsePreviewEnvForProvider(
  raw: Record<string, unknown> | undefined,
  provider: DbProvider,
):
  | { ok: true; value: PreviewEnvMap | undefined }
  | { ok: false; issue: PreviewEnvIssue | PreviewEnvProviderIssue } {
  const parsed = parsePreviewEnvMap(raw);
  if (!parsed.ok) return parsed;
  const mismatch = envProviderMismatch(parsed.value, provider);
  if (mismatch) {
    return {
      ok: false,
      issue: { code: "env_requires_provider", ...mismatch },
    };
  }
  return parsed;
}

export {
  type DbProvider,
  type DbRolesMode,
  type DbSpec,
  dbRolesIssueMessage,
  dbSpecIssueMessage,
  defaultDbSpec,
  isDbProvider,
  normalizeDbSpec,
  parseDbSpec,
  requiresDatabase,
  resolveDbRoles,
  seedRequiresDatabaseMessage,
  sqliteDatabaseUrl,
} from "./db.ts";
export {
  type ConnectionBudget,
  type EffectiveGovernanceMs,
  type GovernanceConfig,
  type GovernanceManifest,
  governanceIssueMessage,
  parseDurationMs,
  parsePreviewGovernanceField,
} from "./governance.ts";
export {
  DEFAULT_HEALTH,
  type HealthIssue,
  type HealthSpec,
  healthIssueMessage,
  resolveHealthSpec,
} from "./health.ts";
export {
  type HostnameIssue,
  resolveHostnameValue,
  validateHostnameValue,
} from "./hostname.ts";

export {
  labelIssueMessage,
  type PreviewLabels,
  parseLabelMap,
} from "./labels.ts";
export {
  DEFAULT_MAIL_FROM_DOMAIN,
  deriveMailFromName,
  type MailIdentity,
  type MailSpec,
  mailIntent,
  mailSpecIssueMessage,
  parseMailSpec,
  resolveMailIdentity,
} from "./mail.ts";
export {
  type DataVolumeRef,
  dataVolumeName,
  parseDataVolumeName,
  parsePrefixedName,
  parseSqliteVolumeName,
  previewContainerName,
  sqliteVolumeName,
} from "./naming.ts";
export {
  copyServiceExtras,
  ENV_TARGET_RE,
  isServicePort,
  MAX_SERVICES,
  type PreviewServiceSpec,
  parseServiceEnvMap,
  parseServicePath,
  SERVICE_NAME_RE,
  type ServiceFields,
  servicePathIssueMessage,
} from "./services.ts";
export {
  type PreviewVolumeIssue,
  parsePreviewVolumes,
  previewVolumeIssueMessage,
} from "./volumes.ts";
