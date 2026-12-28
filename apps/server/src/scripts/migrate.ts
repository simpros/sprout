import { existsSync } from "node:fs";
import path from "node:path";
import type { SQL } from "bun";
import { migrate } from "drizzle-orm/bun-sql/migrator";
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

async function tableExists(sql: SQL, name: string): Promise<boolean> {
  const rows = await sql<{ name: string }[]>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${name}
  `;
  return rows.length > 0;
}

async function assertNoOwnershipDuplicates(sql: SQL): Promise<void> {
  if (await tableExists(sql, "previews")) {
    const duplicateHostnames = await sql<{ hostname: string }[]>`
      SELECT hostname FROM previews
      WHERE status NOT IN ('removed')
      GROUP BY hostname
      HAVING COUNT(*) > 1
      ORDER BY hostname
    `;
    if (duplicateHostnames.length > 0) {
      const collisions: string[] = [];
      for (const { hostname } of duplicateHostnames) {
        const holders = await sql<{ canonical_repo_id: string; pr_id: number }[]>`
          SELECT canonical_repo_id, pr_id FROM previews
          WHERE hostname = ${hostname} AND status NOT IN ('removed')
          ORDER BY canonical_repo_id, pr_id
        `;
        const pairs = holders
          .map((row) => `${row.canonical_repo_id}#${Number(row.pr_id)}`)
          .join(", ");
        collisions.push(`${hostname}: ${pairs}`);
      }
      throw new Error(
        `duplicate live preview hostnames: ${collisions.join("; ")}. Tear down stale previews before migrating.`,
      );
    }
  }
  if (await tableExists(sql, "repos")) {
    const duplicateSlugs = await sql<{ slug: string }[]>`
      SELECT slug FROM repos
      GROUP BY slug
      HAVING COUNT(*) > 1
      ORDER BY slug
    `;
    if (duplicateSlugs.length > 0) {
      const collisions: string[] = [];
      for (const { slug } of duplicateSlugs) {
        const holders = await sql<{ canonical_id: string }[]>`
          SELECT canonical_id FROM repos
          WHERE slug = ${slug}
          ORDER BY canonical_id
        `;
        collisions.push(`${slug}: ${holders.map((row) => row.canonical_id).join(", ")}`);
      }
      throw new Error(
        `duplicate repo slugs: ${collisions.join("; ")}. Resolve slugs before migrating.`,
      );
    }
  }
}

export async function runMigrations(sql?: SQL): Promise<void> {
  const migrationsFolder = resolveMigrationsFolder();
  if (sql) {
    const db = createDrizzle(sql);
    await assertNoOwnershipDuplicates(sql);
    await migrate.sqlite(db, { migrationsFolder });
    return;
  }

  const { sql: client, db } = connectState();
  try {
    await assertNoOwnershipDuplicates(client);
    await migrate.sqlite(db, { migrationsFolder });
  } finally {
    await client.close();
  }
}

if (import.meta.main) {
  await runMigrations();
  console.log("Database migrations complete.");
}
