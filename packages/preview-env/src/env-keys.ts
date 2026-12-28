import type { DbProvider } from "./db.ts";
import { ENV_TARGET_RE } from "./services.ts";

export const OWNER_ENV_KEYS = ["PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE"] as const;

export const COMPANION_ENV_KEYS = ["PGAPPUSER", "PGAPPPASSWORD"] as const;

export const SQLITE_ENV_KEYS = ["DATABASE_URL"] as const;

export const MAIL_ENV_KEYS = [
  "MAILHOST",
  "MAILPORT",
  "MAILUSER",
  "MAILPASSWORD",
  "MAILSECURE",
  "MAILUIURL",
  "MAILFROM",
  "MAILFROMNAME",
  "MAILREPLYTO",
] as const;

export const CANONICAL_ENV_KEYS = [
  ...OWNER_ENV_KEYS,
  ...COMPANION_ENV_KEYS,
  ...SQLITE_ENV_KEYS,
] as const;

/** Every key preview.env accepts: database keys plus the cross-provider mail set. */
export const PREVIEW_ENV_KEYS = [...CANONICAL_ENV_KEYS, ...MAIL_ENV_KEYS] as const;

export type OwnerEnvKey = (typeof OWNER_ENV_KEYS)[number];
export type MailEnvKey = (typeof MAIL_ENV_KEYS)[number];
export type CanonicalEnvKey = (typeof CANONICAL_ENV_KEYS)[number];
export type PreviewEnvKey = CanonicalEnvKey | MailEnvKey;

export type PreviewEnvMap = Partial<Record<PreviewEnvKey, string>>;

/** Total home table: every database key maps to its provider. */
export const ENV_KEY_HOME: Record<CanonicalEnvKey, DbProvider> = {
  PGHOST: "postgres",
  PGPORT: "postgres",
  PGUSER: "postgres",
  PGPASSWORD: "postgres",
  PGDATABASE: "postgres",
  PGAPPUSER: "postgres",
  PGAPPPASSWORD: "postgres",
  DATABASE_URL: "sqlite",
};

function isMailEnvKey(key: string): key is MailEnvKey {
  return (MAIL_ENV_KEYS as readonly string[]).includes(key);
}

function isPreviewEnvKey(key: string): key is PreviewEnvKey {
  return (PREVIEW_ENV_KEYS as readonly string[]).includes(key);
}

export function envProviderMismatch(
  env: PreviewEnvMap | undefined,
  provider: DbProvider,
): { key: CanonicalEnvKey; home: DbProvider } | null {
  for (const key of Object.keys(env ?? {})) {
    // Mail keys live outside the db provider scope and are allowed on any provider.
    if (isMailEnvKey(key)) continue;
    const home = ENV_KEY_HOME[key as CanonicalEnvKey];
    if (home !== provider) {
      return { key: key as CanonicalEnvKey, home };
    }
  }
  return null;
}

export type PreviewEnvIssue =
  | { code: "unknown_env_key"; key: string }
  | { code: "empty_env_target"; key: string }
  | { code: "invalid_env_target"; key: string }
  | {
      code: "env_target_collision";
      key: string;
      target: string;
      priorKey: string;
    };

export type PreviewEnvProviderIssue = {
  code: "env_requires_provider";
  key: CanonicalEnvKey;
  home: DbProvider;
};

export function previewEnvIssueMessage(
  path: string,
  issue: PreviewEnvIssue | PreviewEnvProviderIssue,
): string {
  switch (issue.code) {
    case "unknown_env_key":
      return `unknown key: ${path}.${issue.key}`;
    case "empty_env_target":
      return `${path}.${issue.key} is required`;
    case "invalid_env_target":
      return `${path}.${issue.key} is invalid`;
    case "env_target_collision":
      return `${path}: target collision: ${issue.target}`;
    case "env_requires_provider":
      return `${path}.${issue.key} requires db.provider ${issue.home}`;
  }
}

export function parsePreviewEnvMap(
  raw: Record<string, unknown> | undefined,
): { ok: true; value: PreviewEnvMap | undefined } | { ok: false; issue: PreviewEnvIssue } {
  if (raw === undefined) return { ok: true, value: undefined };
  const entries = Object.entries(raw);
  if (entries.length === 0) return { ok: true, value: undefined };

  const env: PreviewEnvMap = {};
  const seenTargets = new Map<string, string>();

  for (const [key, value] of entries) {
    if (!isPreviewEnvKey(key)) {
      return { ok: false, issue: { code: "unknown_env_key", key } };
    }
    if (typeof value !== "string" || value.trim() === "") {
      return { ok: false, issue: { code: "empty_env_target", key } };
    }
    const target = value.trim();
    if (!ENV_TARGET_RE.test(target)) {
      return { ok: false, issue: { code: "invalid_env_target", key } };
    }
    const priorKey = seenTargets.get(target);
    if (priorKey !== undefined) {
      return {
        ok: false,
        issue: {
          code: "env_target_collision",
          key,
          target,
          priorKey,
        },
      };
    }
    seenTargets.set(target, key);
    env[key] = target;
  }
  return { ok: true, value: env };
}
