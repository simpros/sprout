import {
  isWorktreeObjectName,
  normalizeWorktreeKey,
  WORKTREE_OBJECT_PREFIX,
} from "./worktree-names.ts";

const TEMP_OBJECT_PREFIX = "sprout_tmp_";

const TEMP_OBJECT_RE = /^sprout_tmp_[a-z0-9_]+$/;

const PREVIEW_OBJECT_RE = /^sprout_.+_pr[0-9]+$/;

export function normalizeTempKey(raw: string): string | null {
  return normalizeWorktreeKey(raw);
}

export function tempObjectName(tempKey: string): string {
  return `${TEMP_OBJECT_PREFIX}${tempKey.replaceAll("-", "_")}`;
}

export function isPreviewObjectName(name: string): boolean {
  return PREVIEW_OBJECT_RE.test(name);
}

export function isTempObjectName(name: string): boolean {
  return (
    name.startsWith(TEMP_OBJECT_PREFIX) && TEMP_OBJECT_RE.test(name) && !isPreviewObjectName(name)
  );
}

export function managedKeyFromObjectName(objectName: string): string {
  if (objectName.startsWith(TEMP_OBJECT_PREFIX)) {
    return objectName.slice(TEMP_OBJECT_PREFIX.length).replaceAll("_", "-");
  }
  if (objectName.startsWith(WORKTREE_OBJECT_PREFIX)) {
    return objectName.slice(WORKTREE_OBJECT_PREFIX.length).replaceAll("_", "-");
  }
  throw new Error(`refusing unmanaged name: ${objectName}`);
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
