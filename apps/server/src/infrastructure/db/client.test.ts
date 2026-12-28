import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "../../scripts/migrate.ts";
import { connectState } from "./client.ts";
import { isSqliteUniqueViolation } from "./constraint-errors.ts";
import { parseUnambiguousUtcMs } from "./instant.ts";
import { apiTokens, previews, repos } from "./schema.ts";

let tmpDir: string;

afterEach(() => {
  setSystemTime();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

function sqlitePath(): string {
  tmpDir = mkdtempSync(join(tmpdir(), "sprout-db-"));
  return join(tmpDir, "state.db");
}

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

async function tableNames(sql: ReturnType<typeof connectState>["sql"]) {
  const rows = await sql<{ name: string }[]>`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
    ORDER BY name
  `;
  return rows.map((row) => row.name);
}

describe("connectState", () => {
  test("db handle is schema-aware", async () => {
    const { sql, db } = connectState(sqlitePath());
    try {
      await runMigrations(sql);
      expect(await db.select().from(repos)).toEqual([]);
    } finally {
      await sql.close();
    }
  });
});

describe("runMigrations", () => {
  test("creates previews, repos, and api_tokens tables", async () => {
    const { sql } = connectState(sqlitePath());
    try {
      await runMigrations(sql);
      expect(await tableNames(sql)).toEqual([
        "__drizzle_migrations",
        "api_tokens",
        "previews",
        "repos",
      ]);
    } finally {
      await sql.close();
    }
  });

  test("is idempotent on re-run", async () => {
    const { sql } = connectState(sqlitePath());
    try {
      await runMigrations(sql);
      await runMigrations(sql);
      expect(await tableNames(sql)).toEqual([
        "__drizzle_migrations",
        "api_tokens",
        "previews",
        "repos",
      ]);
    } finally {
      await sql.close();
    }
  });

  test("creates unique live-hostname and repo-slug indexes", async () => {
    const { sql } = connectState(sqlitePath());
    try {
      await runMigrations(sql);
      const indexes = await sql<{ name: string; sql: string | null }[]>`
        SELECT name, sql FROM sqlite_master
        WHERE type = 'index' AND name IN (
          'previews_hostname_idx',
          'previews_hostname_live_uidx',
          'repos_slug_uidx'
        )
        ORDER BY name
      `;
      expect(indexes.map((row) => row.name)).toEqual([
        "previews_hostname_live_uidx",
        "repos_slug_uidx",
      ]);
      const hostnameIndex = indexes.find((row) => row.name === "previews_hostname_live_uidx");
      expect(hostnameIndex?.sql).toContain("CREATE UNIQUE INDEX");
      expect(hostnameIndex?.sql).toContain("WHERE status NOT IN ('removed')");
      const slugIndex = indexes.find((row) => row.name === "repos_slug_uidx");
      expect(slugIndex?.sql).toContain("CREATE UNIQUE INDEX");
      expect(slugIndex?.sql).toContain("`repos` (`slug`)");
    } finally {
      await sql.close();
    }
  });

  test("unique preview hostname covers live rows only", async () => {
    const { sql, db } = connectState(sqlitePath());
    try {
      await runMigrations(sql);
      await db.insert(previews).values({
        canonicalRepoId: "https://github.com/acme/a",
        prId: 1,
        slug: "a",
        hostname: "same.example.com",
        status: "running",
      });
      await db.insert(previews).values({
        canonicalRepoId: "https://github.com/acme/b",
        prId: 2,
        slug: "b",
        hostname: "same.example.com",
        status: "removed",
      });
      let caught: unknown;
      try {
        await db.insert(previews).values({
          canonicalRepoId: "https://github.com/acme/c",
          prId: 3,
          slug: "c",
          hostname: "same.example.com",
          status: "starting",
        });
      } catch (err) {
        caught = err;
      }
      expect(isSqliteUniqueViolation(caught, "previews.hostname")).toBe(true);
    } finally {
      await sql.close();
    }
  });

  test("unique repo slug rejects a second canonical repo using the same slug", async () => {
    const { sql, db } = connectState(sqlitePath());
    try {
      await runMigrations(sql);
      await db.insert(repos).values({
        canonicalId: "https://github.com/acme/a",
        slug: "shared",
      });
      let caught: unknown;
      try {
        await db.insert(repos).values({
          canonicalId: "https://github.com/acme/b",
          slug: "shared",
        });
      } catch (err) {
        caught = err;
      }
      expect(isSqliteUniqueViolation(caught, "repos.slug")).toBe(true);
    } finally {
      await sql.close();
    }
  });

  test("preflight rejects duplicate live hostnames naming colliding repo and PR pairs", async () => {
    const { sql } = connectState(sqlitePath());
    try {
      await sql`
        CREATE TABLE previews (
          canonical_repo_id text NOT NULL,
          pr_id integer NOT NULL,
          hostname text NOT NULL,
          status text NOT NULL
        )
      `;
      await sql`
        CREATE TABLE repos (
          canonical_id text NOT NULL,
          slug text NOT NULL
        )
      `;
      await sql`
        INSERT INTO previews (canonical_repo_id, pr_id, hostname, status) VALUES
          ('https://github.com/acme/a', 1, 'dupe.example.com', 'running'),
          ('https://github.com/acme/b', 2, 'dupe.example.com', 'starting')
      `;
      let caught: unknown;
      try {
        await runMigrations(sql);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toContain("duplicate live preview hostnames");
      expect(message).toContain("dupe.example.com");
      expect(message).toContain("https://github.com/acme/a#1");
      expect(message).toContain("https://github.com/acme/b#2");
      const rows = await sql<{ n: number }[]>`SELECT COUNT(*) AS n FROM previews`;
      expect(Number(rows[0]?.n)).toBe(2);
    } finally {
      await sql.close();
    }
  });

  test("preflight rejects duplicate repo slugs naming both repos", async () => {
    const { sql } = connectState(sqlitePath());
    try {
      await sql`
        CREATE TABLE previews (
          canonical_repo_id text NOT NULL,
          pr_id integer NOT NULL,
          hostname text NOT NULL,
          status text NOT NULL
        )
      `;
      await sql`
        CREATE TABLE repos (
          canonical_id text NOT NULL,
          slug text NOT NULL
        )
      `;
      await sql`
        INSERT INTO repos (canonical_id, slug) VALUES
          ('https://github.com/acme/a', 'shared'),
          ('https://github.com/acme/b', 'shared')
      `;
      let caught: unknown;
      try {
        await runMigrations(sql);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toContain("duplicate repo slugs");
      expect(message).toContain("shared");
      expect(message).toContain("https://github.com/acme/a");
      expect(message).toContain("https://github.com/acme/b");
      const rows = await sql<{ n: number }[]>`SELECT COUNT(*) AS n FROM repos`;
      expect(Number(rows[0]?.n)).toBe(2);
    } finally {
      await sql.close();
    }
  });

  test("fresh migrate defaults are ISO-Z and pass the fail-closed instant gate", async () => {
    setSystemTime(new Date("2026-09-04T12:00:00.000Z"));
    const { sql, db } = connectState(sqlitePath());
    try {
      await runMigrations(sql);

      await db.insert(repos).values({
        canonicalId: "https://github.com/acme/widgets",
        slug: "widgets",
      });
      await db.insert(apiTokens).values({
        tokenHash: "tok",
        scope: "admin",
      });
      await db.insert(previews).values({
        canonicalRepoId: "https://github.com/acme/widgets",
        prId: 1,
        slug: "widgets",
        dbName: "sprout_widgets_pr1",
        hostname: "pr-1.example.com",
        status: "running",
      });

      const [repo] = await db.select().from(repos);
      const [token] = await db.select().from(apiTokens);
      const [preview] = await db.select().from(previews);

      expect(repo?.createdAt).toMatch(ISO_Z);
      expect(token?.createdAt).toMatch(ISO_Z);
      expect(preview?.createdAt).toMatch(ISO_Z);
      expect(preview?.updatedAt).toMatch(ISO_Z);

      expect(parseUnambiguousUtcMs(repo!.createdAt)).toBe(Date.parse(repo!.createdAt));
      expect(parseUnambiguousUtcMs(preview!.createdAt)).toBe(Date.parse(preview!.createdAt));

      expect(parseUnambiguousUtcMs("2026-09-02 12:00:00")).toBeNull();
      expect(parseUnambiguousUtcMs("not-a-timestamp")).toBeNull();
    } finally {
      await sql.close();
    }
  });
});
