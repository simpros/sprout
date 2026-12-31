type WorktreeInputErrorCode = "invalid_admin_url" | "invalid_worktree_key" | "invalid_temp_key";

const QUERY_PASSWORD_PARAM =
  /([?&])(password\s*=\s*)(?:'(?:''|\\.|[^'\\])*'?|"(?:""|\\.|[^"\\])*"?|(?:\\\\.|[^&])*)/gi;
// Keyword DSNs have no `&` separator; an unquoted password runs until the next
// `key=` token (or end of input), so spaces inside it are redacted too.
const KEYWORD_PASSWORD_PARAM =
  /(^|\s)(password\s*=\s*)(?:'(?:''|\\.|[^'\\])*'?|"(?:""|\\.|[^"\\])*"?|(?:(?!\s+[A-Za-z_]\w*\s*=)[\s\S])*)/gi;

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
  const scheme = out.indexOf("://");
  if (scheme !== -1) {
    const authorityStart = scheme + 3;
    // Unencoded `/`, `?`, `#` or `@` can appear inside a malformed URI password,
    // so find the final `@` before trying to delimit the authority.
    const at = out.lastIndexOf("@");
    if (at < authorityStart) return out;
    return redactUserinfo(out, authorityStart, at);
  }
  // Malformed DSNs may omit `scheme://`; still scrub `user:password@` userinfo.
  const at = out.lastIndexOf("@");
  if (at === -1) return out;
  let start = 0;
  for (let i = at - 1; i >= 0; i--) {
    if (/\s/.test(out[i] ?? "")) {
      start = i + 1;
      break;
    }
  }
  return redactUserinfo(out, start, at);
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
