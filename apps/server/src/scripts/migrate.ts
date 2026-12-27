import { migrate } from "drizzle-orm/bun-sql/migrator";
import type { SQL } from "bun";
import { existsSync } from "node:fs";
import path from "node:path";
import { connectState, createDrizzle } from "../infrastructure/db/client.ts";

function resolveMigrationsFolder(): string {
  const override = process.env.MIGRATIONS_DIR?.trim();
  if (override) return override;
  const candidates = [
    path.join(import.meta.dir, "../../drizzle"),
    path.join(import.meta.dir, "../drizzle"),
    path.join(path.dirname(process.execPath), "../drizzle"),
    path.join(process.cwd(), "apps/server/drizzle"),
    path.join(process.cwd(), "drizzle"),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error(
      `resolveMigrationsFolder: drizzle folder not found in ${candidates.join(", ")}`,
    );
  }
  return found;
}

export async function runMigrations(sql?: SQL): Promise<void> {
  const migrationsFolder = resolveMigrationsFolder();
  if (sql) {
    const db = createDrizzle(sql);
    await migrate.sqlite(db, { migrationsFolder });
    return;
  }

  const { sql: client, db } = connectState();
  try {
    await migrate.sqlite(db, { migrationsFolder });
  } finally {
    await client.close();
  }
}

if (import.meta.main) {
  await runMigrations();
  console.log("Database migrations complete.");
}
