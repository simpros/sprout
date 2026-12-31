type WorktreeInputErrorCode = "invalid_admin_url" | "invalid_worktree_key" | "invalid_temp_key";

/** Keep scheme, user, host, port and path; replace password material with `***`. */
export function redactAdminUrl(raw: string): string {
  let out = raw.replace(/(^|[?&\s])(password=)([^\s&#]*)/gi, "$1$2***");
  const scheme = out.indexOf("://");
  if (scheme === -1) return out;
  const authorityStart = scheme + 3;
  let authorityEnd = out.length;
  for (const delimiter of ["/", "?", "#"]) {
    const idx = out.indexOf(delimiter, authorityStart);
    if (idx !== -1 && idx < authorityEnd) authorityEnd = idx;
  }
  const whitespace = out.slice(authorityStart, authorityEnd).search(/\s/);
  if (whitespace !== -1) authorityEnd = authorityStart + whitespace;
  const authority = out.slice(authorityStart, authorityEnd);
  const at = authority.lastIndexOf("@");
  if (at === -1) return out;
  const userinfo = authority.slice(0, at);
  const colon = userinfo.indexOf(":");
  if (colon === -1) return out;
  out =
    out.slice(0, authorityStart) +
    `${userinfo.slice(0, colon)}:***${authority.slice(at)}` +
    out.slice(authorityEnd);
  return out;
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
