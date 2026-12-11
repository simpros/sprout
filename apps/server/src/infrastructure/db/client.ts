import { SQL } from "bun";
import { defineRelations } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import * as schema from "./schema.ts";

const DEFAULT_SQLITE_PATH = "sprout.db";

export function resolveStateDbPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return env.SPROUT_STATE_DB_PATH?.trim() || DEFAULT_SQLITE_PATH;
}

const relations = defineRelations(schema, () => ({}));

export function createDrizzle(client: SQL) {
  return drizzle.sqlite({ client, relations });
}

export function connectState(path: string = resolveStateDbPath()) {
  // drizzle-orm rc.6 refuses an integer-unaware client: after the safe integer
  // range every value has already lost precision before drizzle sees it.
  const sql = new SQL(`sqlite://${path}`, { safeIntegers: true });
  const db = createDrizzle(sql);
  return { sql, db };
}

export type StateDb = ReturnType<typeof connectState>["db"];
