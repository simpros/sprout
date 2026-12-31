function errorValue(error: unknown, key: string): unknown {
  if (typeof error !== "object" || error === null) return undefined;
  return (error as Record<string, unknown>)[key];
}

export function isSqliteUniqueViolation(error: unknown, column: string): boolean {
  let current: unknown = error;
  for (let depth = 0; current !== undefined && depth < 5; depth++) {
    const code = String(errorValue(current, "code") ?? "");
    const message = current instanceof Error ? current.message : String(current);
    if (
      (code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT") &&
      message.includes(column)
    ) {
      return true;
    }
    current = errorValue(current, "cause");
  }
  return false;
}
