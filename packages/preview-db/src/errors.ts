type WorktreeInputErrorCode = "invalid_admin_url" | "invalid_worktree_key" | "invalid_temp_key";

const REDACTED_URL = "<redacted>";
const SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const HOSTNAME = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)$/;
const USERNAME = /^[A-Za-z0-9._~%+-]*$/;

function rebuildAdminUrl(url: URL): string | null {
  if (url.hostname !== "" && !HOSTNAME.test(url.hostname)) return null;
  if (!USERNAME.test(url.username)) return null;
  const userinfo =
    url.username || url.password ? `${url.username}${url.password ? ":***" : ""}@` : "";
  return `${url.protocol}//${userinfo}${url.hostname}${url.port ? `:${url.port}` : ""}`;
}

/** Rebuild only validated URL components; malformed input yields a fixed placeholder. */
export function redactAdminUrl(raw: string): string {
  if (SCHEME_PREFIX.test(raw)) {
    try {
      return rebuildAdminUrl(new URL(raw)) ?? REDACTED_URL;
    } catch {
      return REDACTED_URL;
    }
  }
  const candidates: URL[] = [];
  if (raw.includes("@")) {
    try {
      candidates.push(new URL(`postgres://${raw}`));
    } catch {}
  }
  try {
    candidates.push(new URL(raw));
  } catch {}
  for (const url of candidates) {
    if (!url.hostname || !HOSTNAME.test(url.hostname)) continue;
    const rebuilt = rebuildAdminUrl(url);
    if (rebuilt) return rebuilt;
  }
  return REDACTED_URL;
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
