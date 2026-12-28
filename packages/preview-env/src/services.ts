import type { PreviewLabels } from "./labels.ts";

export const ENV_TARGET_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Single cap for companion services: CLI fails before POST, server enforces. */
export const MAX_SERVICES = 8;

/** Alphanumeric service id; doubles as the slug grammar. */
export const SERVICE_NAME_RE = /^[a-z][a-z0-9]*$/;

export const SERVICE_PORT_MIN = 1;
export const SERVICE_PORT_MAX = 65535;

/** Longest Traefik PathPrefix route accepted from a manifest or deploy body. */
export const MAX_SERVICE_PATH_LENGTH = 256;

const SERVICE_PATH_CHAR_RE = /^[A-Za-z0-9._~/-]$/;

export type ServicePathIssue =
  | { code: "too_long"; max: number }
  | { code: "not_absolute" }
  | { code: "invalid_character"; char: string; charClass: string }
  | { code: "dot_segment" }
  | { code: "trailing_slash" };

function servicePathCharClass(char: string): string {
  const code = char.codePointAt(0) ?? 0;
  if (code < 0x20 || code === 0x7f) return "control character";
  if (char === " ") return "space";
  if (char === "`") return "backtick";
  if (char === "'" || char === '"') return "quote";
  if (char === "(" || char === ")") return "parenthesis";
  if (char === "\\") return "backslash";
  if (char === "%") return "percent";
  return "character";
}

export function servicePathIssueMessage(path: string, issue: ServicePathIssue): string {
  switch (issue.code) {
    case "too_long":
      return `${path} must be at most ${issue.max} characters`;
    case "not_absolute":
      return `${path} must start with /`;
    case "invalid_character":
      return `${path} contains a disallowed ${issue.charClass}`;
    case "dot_segment":
      return `${path} must not contain a .. segment`;
    case "trailing_slash":
      return `${path} must not end with / except root /`;
  }
}

/**
 * Traefik PathPrefix allowlist: safe to interpolate into a rule string.
 * Root `/` passes the same checks as every other path.
 */
export function parseServicePath(
  raw: string,
): { ok: true; value: string } | { ok: false; issue: ServicePathIssue } {
  if (raw.length > MAX_SERVICE_PATH_LENGTH) {
    return { ok: false, issue: { code: "too_long", max: MAX_SERVICE_PATH_LENGTH } };
  }
  if (!raw.startsWith("/")) {
    return { ok: false, issue: { code: "not_absolute" } };
  }
  for (const char of raw) {
    if (!SERVICE_PATH_CHAR_RE.test(char)) {
      return {
        ok: false,
        issue: {
          code: "invalid_character",
          char,
          charClass: servicePathCharClass(char),
        },
      };
    }
  }
  if (raw.length > 1 && raw.endsWith("/")) {
    return { ok: false, issue: { code: "trailing_slash" } };
  }
  if (raw.split("/").includes("..")) {
    return { ok: false, issue: { code: "dot_segment" } };
  }
  return { ok: true, value: raw };
}

export type ServiceFields = {
  port?: number;
  env?: Record<string, string>;
  labels?: PreviewLabels;
};

export type PreviewServiceSpec = {
  name: string;
  image: string;
  hostname?: string;
  path?: string;
} & ServiceFields;

export function isServicePort(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= SERVICE_PORT_MIN &&
    value <= SERVICE_PORT_MAX
  );
}

type ServiceEnvIssue =
  | { code: "not_a_mapping" }
  | { code: "empty_key" }
  | { code: "invalid_key"; key: string }
  | { code: "invalid_value"; key: string };

export function parseServiceEnvMap(
  raw: unknown,
): { ok: true; value: Record<string, string> | undefined } | { ok: false; issue: ServiceEnvIssue } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, issue: { code: "not_a_mapping" } };
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) return { ok: true, value: undefined };
  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (key.trim() === "") {
      return { ok: false, issue: { code: "empty_key" } };
    }
    if (!ENV_TARGET_RE.test(key)) {
      return { ok: false, issue: { code: "invalid_key", key } };
    }
    if (typeof value !== "string") {
      return { ok: false, issue: { code: "invalid_value", key } };
    }
    out[key] = value;
  }
  return { ok: true, value: out };
}

export function copyServiceExtras(src: ServiceFields, dst: ServiceFields): void {
  if (src.port !== undefined) dst.port = src.port;
  if (src.env !== undefined) dst.env = { ...src.env };
  if (src.labels !== undefined) dst.labels = { ...src.labels };
}
