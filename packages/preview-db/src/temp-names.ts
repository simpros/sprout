import { isWorktreeObjectName, normalizeWorktreeKey } from "./worktree-names.ts";

const TEMP_OBJECT_PREFIX = "sprout_tmp_";

const TEMP_OBJECT_RE = /^sprout_tmp_[a-z0-9_]+$/;

const PREVIEW_OBJECT_RE = /^sprout_.+_pr[0-9]+$/;

export function normalizeTempKey(raw: string): string | null {
  return normalizeWorktreeKey(raw);
}

export function tempObjectName(tempKey: string): string {
  return `${TEMP_OBJECT_PREFIX}${tempKey.replaceAll("-", "_")}`;
}

export function tempKeyFromObjectName(objectName: string): string | null {
  if (!isTempObjectName(objectName)) return null;
  return objectName
    .slice(TEMP_OBJECT_PREFIX.length)
    .replaceAll("_", "-");
}

export function isTempObjectName(name: string): boolean {
  return (
    name.startsWith(TEMP_OBJECT_PREFIX) &&
    TEMP_OBJECT_RE.test(name) &&
    !PREVIEW_OBJECT_RE.test(name)
  );
}

export function assertTempObjectName(name: string): void {
  if (!isTempObjectName(name)) {
    throw new Error(
      `refusing non-temp name (must be ${TEMP_OBJECT_PREFIX}*): ${name}`,
    );
  }
}

export function assertManagedObjectName(name: string): void {
  if (!isTempObjectName(name) && !isWorktreeObjectName(name)) {
    throw new Error(
      `refusing unmanaged name (must be ${TEMP_OBJECT_PREFIX}* or sprout_wt_*): ${name}`,
    );
  }
}

export function generateTempKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  const hex = Buffer.from(bytes).toString("hex");
  return `tmp-${hex}`;
}
