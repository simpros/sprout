import type { SQL } from "bun";
import { dropRole } from "./ensure-role.ts";
import { isDuplicateDatabase, isMissingDatabase } from "./pg-errors.ts";

export async function ensureDatabase(
  sql: SQL,
  opts: { name: string; owner: string },
): Promise<"created" | "existing"> {
  // Identifiers validated by caller; Bun.sql cannot parameterize DDL identifiers.
  try {
    await sql.unsafe(`CREATE DATABASE ${opts.name} OWNER ${opts.owner}`);
    return "created";
  } catch (err) {
    if (!isDuplicateDatabase(err)) throw err;
    return "existing";
  }
}

export async function dropDatabase(sql: SQL, name: string): Promise<boolean> {
  try {
    await sql.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
    return true;
  } catch (err) {
    if (!isMissingDatabase(err)) throw err;
    return false;
  }
}

export async function dropOwnedDatabase(
  sql: SQL,
  name: string,
  onDatabaseDropped?: () => void,
): Promise<{ database: boolean; role: boolean }> {
  const database = await dropDatabase(sql, name);
  onDatabaseDropped?.();
  const role = await dropRole(sql, name);
  return { database, role };
}
