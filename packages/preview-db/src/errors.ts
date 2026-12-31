type WorktreeInputErrorCode = "invalid_admin_url" | "invalid_worktree_key" | "invalid_temp_key";

const QUERY_PASSWORD_PARAM =
  /([?&])(password\s*=\s*)(?:'(?:''|\\.|[^'\\])*'?|"(?:""|\\.|[^"\\])*"?|(?:\\\\.|[^&])*)/gi;
// Keyword DSNs have no `&` separator; an unquoted password runs until the next
// `key=` token (or end of input), so spaces inside it are redacted too.
// Only real libpq conninfo keywords terminate an unquoted keyword password;
// otherwise spaces and `word=` sequences inside a malformed passphrase would
// leak the remainder of the password.
const KEYWORD_DSN_NAMES = [
  "host",
  "hostaddr",
  "port",
  "dbname",
  "user",
  "password",
  "passfile",
  "channel_binding",
  "connect_timeout",
  "client_encoding",
  "options",
  "application_name",
  "fallback_application_name",
  "keepalives",
  "keepalives_idle",
  "keepalives_interval",
  "keepalives_count",
  "tcp_user_timeout",
  "sslmode",
  "requiressl",
  "sslcompression",
  "sslcert",
  "sslkey",
  "sslrootcert",
  "sslcrl",
  "sslcrldir",
  "sslsni",
  "requirepeer",
  "ssl_min_protocol_version",
  "ssl_max_protocol_version",
  "gssencmode",
  "krbsrvname",
  "gsslib",
  "service",
  "target_session_attrs",
  "load_balance_hosts",
  "replication",
].join("|");
const KEYWORD_PASSWORD_PARAM = new RegExp(
  `(^|\\s)(password\\s*=\\s*)(?:'(?:''|\\\\.|[^'\\\\])*'?|"(?:""|\\\\.|[^"\\\\])*"?|(?:\\\\[\\s\\S]|(?!\\s+(?:${KEYWORD_DSN_NAMES})\\s*=)[\\s\\S])*)`,
  "gi",
);
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

function redactUserinfo(out: string, start: number, at: number): string {
  const userinfo = out.slice(start, at);
  const colon = userinfo.indexOf(":");
  if (colon === -1) return out;
  return `${out.slice(0, start)}${userinfo.slice(0, colon)}:***${out.slice(at)}`;
}

/** Keep scheme, user, host, port and path; replace password material with `***`. */
export function redactAdminUrl(raw: string): string {
  const out = raw
    .replace(QUERY_PASSWORD_PARAM, "$1$2***")
    .replace(KEYWORD_PASSWORD_PARAM, "$1$2***");
  const schemeMatch = URI_SCHEME.exec(out);
  if (schemeMatch) {
    const authorityStart = schemeMatch[0].length;
    // Unencoded `/`, `?`, `#` or `@` can appear inside a malformed URI password,
    // so find the final `@` before trying to delimit the authority.
    const at = out.lastIndexOf("@");
    if (at === -1) {
      // No `@`: malformed `scheme://user:password` has no host boundary. Redact
      // the authority segment after its first colon unless it is a numeric port.
      const rest = out.slice(authorityStart);
      const delimiter = /[/?#]/.exec(rest);
      const authorityEnd = delimiter ? authorityStart + delimiter.index : out.length;
      const authority = out.slice(authorityStart, authorityEnd);
      const colon = authority.indexOf(":");
      if (colon === -1) return out;
      if (/^\d+$/.test(authority.slice(colon + 1))) return out;
      return `${out.slice(0, authorityStart)}${authority.slice(0, colon)}:***${out.slice(authorityEnd)}`;
    }
    if (at >= authorityStart) return redactUserinfo(out, authorityStart, at);
  }
  // Malformed DSNs may omit a leading `scheme://`; still scrub `user:password@`
  // userinfo from the start. A space may be part of the password, so start from
  // the beginning rather than treating the last whitespace before `@` as the
  // credential boundary.
  const at = out.lastIndexOf("@");
  if (at === -1) return out;
  return redactUserinfo(out, 0, at);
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
      ? message.replaceAll(value, safeValue)
      : message;
  throw new WorktreeInputError(code, safeValue, safeMessage);
}
