import { isWorktreeInputError } from "@sprout/preview-db";

export function mapLibraryError(err: unknown): string {
  if (isWorktreeInputError(err)) {
    if (err.code === "invalid_admin_url") {
      return `invalid --admin-url: ${err.value}`;
    }
    if (err.code === "invalid_worktree_key") {
      return `invalid --slug (empty after normalize): ${err.value}`;
    }
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}
