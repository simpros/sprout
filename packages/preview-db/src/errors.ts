type WorktreeInputErrorCode = "invalid_admin_url" | "invalid_worktree_key" | "invalid_temp_key";

const REDACTED_URL = "<redacted>";
const SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const HOSTNAME = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)$/;
const USERNAME = /^[A-Za-z0-9._~%+-]*$/;
const KEYWORD_DSN = /(?:^|[\s;,])(?:[A-Za-z_][A-Za-z0-9_]*\s*=)|[;,\s]/;
const SCHEMELESS_URL =
  /^([A-Za-z0-9._~%+-]+)(?::([^@/?#\s=;,]*))?@(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::([0-9]+))?(?:\/([A-Za-z0-9._~%/-]*))?$/;

function rebuildAdminUrl(url: URL): string | null {
  if (url.hostname !== "" && !HOSTNAME.test(url.hostname)) return null;
  if (!USERNAME.test(url.username)) return null;
  const userinfo =
    url.username || url.password ? `${url.username}${url.password ? ":***" : ""}@` : "";
  return `${url.protocol}//${userinfo}${url.hostname}${url.port ? `:${url.port}` : ""}`;
}

function hasWhitespaceOrControl(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function parseSchemeAdminUrl(raw: string): URL | null {
  const scheme = SCHEME_PREFIX.exec(raw);
  if (!scheme) return null;
  if (hasWhitespaceOrControl(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const rest = raw.slice(scheme[0].length);
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  const suffix = end === -1 ? "" : rest.slice(end);
  const atCount = authority.split("@").length - 1;
  if (atCount > 1 || KEYWORD_DSN.test(authority)) return null;
  // An `@` outside the authority (in a path, query or fragment) after a
  // credential prefix is an unencoded delimiter from a malformed password,
  // not a real host boundary.
  if (suffix.includes("@") && (atCount > 0 || authority.length > 0)) return null;
  if (rebuildAdminUrl(url) === null) return null;
  return url;
}

function parseSchemelessAdminUrl(raw: string): string | null {
  if (KEYWORD_DSN.test(raw)) return null;
  const match = SCHEMELESS_URL.exec(raw);
  if (!match) return null;
  const [, username, password, host, port] = match;
  if (!USERNAME.test(username) || !HOSTNAME.test(host)) return null;
  const userinfo = `${username}${password ? ":***" : ""}@`;
  return `postgres://${userinfo}${host}${port ? `:${port}` : ""}`;
}

/** Parse a scheme-prefixed admin URL only when it is structurally unambiguous. */
export function parseSafeAdminUrl(raw: string): URL | null {
  return parseSchemeAdminUrl(raw);
}

/** Rebuild only validated URL components; malformed input yields a fixed placeholder. */
export function redactAdminUrl(raw: string): string {
  if (SCHEME_PREFIX.test(raw)) {
    const url = parseSchemeAdminUrl(raw);
    return url ? (rebuildAdminUrl(url) ?? REDACTED_URL) : REDACTED_URL;
  }
  return parseSchemelessAdminUrl(raw) ?? REDACTED_URL;
}

class WorktreeInputError extends Error {
  readonly code: WorktreeInputErrorCode;
  readonly value: string;

  constructor(code: WorktreeInputErrorCode, value: string, message: string) {
    super(message);
    this.name = "WorktreeInputError";
    this.code = code;
    this.value = value;
  }
}

export function isWorktreeInputError(err: unknown): err is WorktreeInputError {
  return err instanceof WorktreeInputError;
}

export function throwWorktreeInputError(
  code: WorktreeInputErrorCode,
  value: string,
  message: string,
): never {
  const safeValue = code === "invalid_admin_url" ? redactAdminUrl(value) : value;
  const safeMessage =
    code === "invalid_admin_url" && value !== safeValue
      ? message.split(value).join(safeValue)
      : message;
  throw new WorktreeInputError(code, safeValue, safeMessage);
}
