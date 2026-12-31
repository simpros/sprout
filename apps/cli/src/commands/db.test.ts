import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provisionTempDb } from "@sprout/preview-db";
import type { CliDeps } from "../context.ts";
import { type DbDeps, resolveAdminUrl, runDb } from "./db.ts";

function makeDeps(
  dir: string,
  io: { stdout: string[]; stderr: string[] },
  env: NodeJS.ProcessEnv = {},
): CliDeps {
  return {
    cwd: dir,
    env,
    readTextFile: async (path) => {
      const file = Bun.file(path);
      if (!(await file.exists())) return null;
      return file.text();
    },
    getGitRemoteUrl: () => null,
    createClient: () => {
      throw new Error("gateway client unused for db");
    },
    io: {
      stdout: (line) => io.stdout.push(line),
      stderr: (line) => io.stderr.push(line),
    },
  };
}

const conn = {
  name: "my-db",
  objectName: "sprout_tmp_my_db",
  password: "secret",
  host: "127.0.0.1",
  port: 5433,
  databaseUrl: "postgres://sprout_tmp_my_db:secret@127.0.0.1:5433/sprout_tmp_my_db",
  expiresAt: 1234567890,
};

function makeDbDeps(overrides: Partial<DbDeps> = {}): DbDeps {
  return {
    provision: async () => conn,
    drop: async ({ name }) => ({ name, objectName: `sprout_tmp_${name.replaceAll("-", "_")}` }),
    list: async () => [],
    gc: async ({ dryRun }) => ({
      dryRun: Boolean(dryRun),
      databases: [],
      failed: [],
    }),
    writeTextFile: async (path, contents) => {
      await Bun.write(path, contents);
    },
    ...overrides,
  };
}

describe("resolveAdminUrl", () => {
  test("prefers flag, then SPROUT_DB_ADMIN_URL, then SPROUT_WORKTREE_ADMIN_URL", () => {
    expect(
      resolveAdminUrl("postgres://flag", {
        SPROUT_DB_ADMIN_URL: "postgres://db",
        SPROUT_WORKTREE_ADMIN_URL: "postgres://wt",
      }),
    ).toEqual({ ok: true, value: "postgres://flag" });
    expect(
      resolveAdminUrl(undefined, {
        SPROUT_DB_ADMIN_URL: "postgres://db",
        SPROUT_WORKTREE_ADMIN_URL: "postgres://wt",
      }),
    ).toEqual({ ok: true, value: "postgres://db" });
    expect(
      resolveAdminUrl(undefined, {
        SPROUT_WORKTREE_ADMIN_URL: "postgres://wt",
      }),
    ).toEqual({ ok: true, value: "postgres://wt" });
  });

  test("names all three sources when missing", () => {
    const result = resolveAdminUrl(undefined, {});
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.error).toContain("--admin-url");
    expect(result.error).toContain("SPROUT_DB_ADMIN_URL");
    expect(result.error).toContain("SPROUT_WORKTREE_ADMIN_URL");
  });
});

describe("sprout db", () => {
  test("create prints JSON contract and passes ttl", async () => {
    const io = { stdout: [] as string[], stderr: [] as string[] };
    const deps = makeDeps(process.cwd(), io, {
      SPROUT_WORKTREE_ADMIN_URL: "postgres://admin@127.0.0.1:5432/postgres",
    });
    const calls: unknown[] = [];
    const dbDeps = makeDbDeps({
      provision: async (opts) => {
        calls.push(opts);
        return conn;
      },
    });

    const code = await runDb(["create", "--name", "my-db", "--ttl", "4h"], deps, dbDeps);
    expect(code).toBe(0);
    expect(calls).toEqual([
      {
        adminUrl: "postgres://admin@127.0.0.1:5432/postgres",
        name: "my-db",
        ttlSeconds: 14_400,
      },
    ]);
    const out = JSON.parse(io.stdout[0]!);
    expect(out).toMatchObject({
      ok: true,
      name: "my-db",
      object_name: "sprout_tmp_my_db",
      database_url: conn.databaseUrl,
      host: "127.0.0.1",
      port: 5433,
      password: "secret",
      expires_at: 1234567890,
    });
    expect(out.env).toEqual({
      DATABASE_URL: conn.databaseUrl,
      PGHOST: "127.0.0.1",
      PGPORT: "5433",
      PGUSER: "sprout_tmp_my_db",
      PGPASSWORD: "secret",
      PGDATABASE: "sprout_tmp_my_db",
    });
    expect(io.stderr).toEqual([]);
  });

  test("create with env-file reuses password and merges atomically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sprout-db-"));
    const envPath = join(dir, ".env");
    const io = { stdout: [] as string[], stderr: [] as string[] };
    const deps = makeDeps(dir, io);
    const passwords: (string | undefined)[] = [];
    const dbDeps = makeDbDeps({
      provision: async ({ password }) => {
        passwords.push(password);
        const pass = password ?? `pass-${passwords.length}`;
        return {
          ...conn,
          password: pass,
          databaseUrl: `postgres://sprout_tmp_my_db:${pass}` + `@127.0.0.1:5433/sprout_tmp_my_db`,
        };
      },
    });
    const argv = [
      "create",
      "--name",
      "my-db",
      "--env-file",
      envPath,
      "--admin-url",
      "postgres://postgres:x@127.0.0.1:5432/postgres",
    ];

    expect(await runDb(argv, deps, dbDeps)).toBe(0);
    await Bun.write(envPath, `${await Bun.file(envPath).text()}FOO=keep\n`);
    expect(await runDb(argv, deps, dbDeps)).toBe(0);

    const body = await Bun.file(envPath).text();
    expect(body).toContain("FOO=keep\n");
    expect(body).toContain("PGPASSWORD=pass-1\n");
    expect(body).toContain("PGUSER=sprout_tmp_my_db\n");
    expect(body).toContain("DATABASE_URL=postgres://sprout_tmp_my_db:pass-1@");
    expect(passwords).toEqual([undefined, "pass-1"]);
    expect(io.stderr).toEqual([]);
  });

  test("create treats an empty PGPASSWORD in the env file as absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sprout-db-"));
    const envPath = join(dir, ".env");
    await Bun.write(envPath, "PGPASSWORD=\n");
    const io = { stdout: [] as string[], stderr: [] as string[] };
    const deps = makeDeps(dir, io);
    const passwords: (string | undefined)[] = [];
    const code = await runDb(
      [
        "create",
        "--name",
        "my-db",
        "--env-file",
        envPath,
        "--admin-url",
        "postgres://postgres:x@127.0.0.1:5432/postgres",
      ],
      deps,
      makeDbDeps({
        provision: async ({ password }) => {
          passwords.push(password);
          return conn;
        },
      }),
    );
    expect(code).toBe(0);
    expect(passwords).toEqual([undefined]);
  });

  test("create accepts second units and rejects internal whitespace in ttl", async () => {
    const io = { stdout: [] as string[], stderr: [] as string[] };
    const deps = makeDeps(process.cwd(), io);
    const calls: unknown[] = [];
    const dbDeps = makeDbDeps({
      provision: async (opts) => {
        calls.push(opts);
        return conn;
      },
    });
    expect(
      await runDb(["create", "--ttl", "30s", "--admin-url", "postgres://a@h:5432/p"], deps, dbDeps),
    ).toBe(0);
    expect(calls).toEqual([
      {
        adminUrl: "postgres://a@h:5432/p",
        ttlSeconds: 30,
      },
    ]);

    const before = calls.length;
    expect(
      await runDb(["create", "--ttl", "5 m", "--admin-url", "postgres://a@h:5432/p"], deps, dbDeps),
    ).toBe(1);
    expect(calls.length).toBe(before);
    expect(io.stderr[0]).toContain("invalid --ttl");
  });

  test("malformed admin DSN error is fail-closed", async () => {
    const secret = "s3cr3t-admin-pw";
    const cases: [string, string][] = [
      [`postgres://admin:${secret}@host:abc/db`, "<redacted>"],
      [`user:${secret}@host:5432/db`, "postgres://user:***@host:5432"],
      [`postgres:admin:${secret}@host:5432/db`, "postgres://postgres:***@host:5432"],
      [`postgres:/admin:${secret}@host/db`, "postgres://postgres"],
      [`postgres://admin:s3/${secret}@host:abc/db`, "<redacted>"],
      [`postgres://admin:s3?${secret}@host:abc/db`, "<redacted>"],
      [`postgres://admin:s3#${secret}@host:abc/db`, "<redacted>"],
      [`postgres://admin:pass@${secret}@host:abc/db`, "<redacted>"],
      [`postgres://admin:${secret}@word@host:abc/db`, "<redacted>"],
      [`postgres://host:abc/db?password=super ${secret}`, "<redacted>"],
      [`postgres:///admin:${secret}@host/db`, "postgres://"],
      [`host=x user=postgres password='super ${secret}'`, "<redacted>"],
      [`host=x user=postgres password=${secret}#part`, "<redacted>"],
      [`host=x user=postgres password = super ${secret}`, "<redacted>"],
      [`host=x user=postgres password=my ${secret} pass=word`, "<redacted>"],
      [`user:my ${secret}@host:abc/db`, "<redacted>"],
      [`postgres:admin:my ${secret}@host:abc/db`, "<redacted>"],
      [`postgres://admin:${secret}`, "<redacted>"],
      [`postgres://admin:pa55/${secret}`, "<redacted>"],
      [`postgres://admin:s3?${secret}`, "<redacted>"],
      [`postgres://admin:s3#${secret}`, "<redacted>"],
      [`postgres:admin:${secret}`, "<redacted>"],
      [`Host=x;Password=${secret}`, "<redacted>"],
      [`postgres://host:abc/db?foo=1;password=${secret}`, "<redacted>"],
      [`postgres://host:abc/db?password=foo&${secret}`, "<redacted>"],
      [`postgres://admin:${secret}@host:abc/db#password=${secret}`, "<redacted>"],
      [`postgres://admin:${secret}@host:abc/db?foo=1#password=${secret}`, "<redacted>"],
      [`host=x,password=${secret}`, "<redacted>"],
      [`admin:p://${secret}@host:abc/db`, "<redacted>"],
      [`user:${secret}@postgres://host:abc/db`, "postgres://user:***@postgres"],
      [`host=h password=*** host=${secret}2`, "<redacted>"],
      [`host=h password=${secret}\\ host=${secret}2`, "<redacted>"],
      ["postgres://admin:pa55/word", "<redacted>"],
      ["postgres://admin:s3?cret", "<redacted>"],
      ["postgres://admin:s3#cret", "<redacted>"],
      ["postgres://admin:123456", "<redacted>"],
      [`postgres://admin:***@host:abc/db#password=${secret}`, "<redacted>"],
      [`postgres://admin:***@host:abc/db?foo=1#password=${secret}`, "<redacted>"],
      [`postgres://u:***@host:abc/db/password=${secret}`, "<redacted>"],
      [`postgres://u:***@host:abc/db:password=${secret}`, "<redacted>"],
      [`PGPASSWORD=${secret}`, "<redacted>"],
      [`host=x password='${secret}'word'`, "<redacted>"],
      [`host=$& password='${secret}'${secret}'`, "<redacted>"],
      [`postgres://admin:${secret}@db.internal:0/postgres`, "postgres://admin:***@db.internal:0"],
    ];
    for (const [adminUrl, expected] of cases) {
      const io = { stdout: [] as string[], stderr: [] as string[] };
      const code = await runDb(
        ["create", "--name", "ok", "--admin-url", adminUrl],
        makeDeps(process.cwd(), io),
        makeDbDeps({ provision: provisionTempDb }),
      );
      expect(code).toBe(1);
      expect(io.stderr[0]).toContain("invalid --admin-url");
      expect(io.stderr[0]).not.toContain(secret);
      expect(io.stderr[0]).toBe(`invalid --admin-url: ${expected}`);
    }
  });

  test("missing admin DSN fails with guidance", async () => {
    const io = { stdout: [] as string[], stderr: [] as string[] };
    const code = await runDb(["list"], makeDeps(process.cwd(), io), makeDbDeps());
    expect(code).toBe(1);
    expect(io.stderr[0]).toContain("SPROUT_DB_ADMIN_URL");
    expect(io.stderr[0]).toContain("SPROUT_WORKTREE_ADMIN_URL");
  });

  test("drop, list and gc print JSON through", async () => {
    const io = { stdout: [] as string[], stderr: [] as string[] };
    const deps = makeDeps(process.cwd(), io, {
      SPROUT_DB_ADMIN_URL: "postgres://admin@127.0.0.1:5432/postgres",
    });
    const gcCalls: unknown[] = [];
    const dbDeps = makeDbDeps({
      list: async () => [
        {
          name: "old",
          object_name: "sprout_tmp_old",
          expires_at: 10,
          expired: true,
        },
        { name: "wt", object_name: "sprout_wt_wt", expired: false },
      ],
      gc: async (opts) => {
        gcCalls.push(opts);
        return {
          dryRun: Boolean(opts.dryRun),
          databases: [
            {
              name: "old",
              object_name: "sprout_tmp_old",
              expires_at: 10,
              expired: true,
            },
          ],
          failed: [],
        };
      },
    });

    expect(await runDb(["drop", "my-db", "--admin-url", "postgres://x@h:1/p"], deps, dbDeps)).toBe(
      0,
    );
    expect(JSON.parse(io.stdout[0]!)).toEqual({
      ok: true,
      name: "my-db",
      object_name: "sprout_tmp_my_db",
    });

    expect(await runDb(["list"], deps, dbDeps)).toBe(0);
    expect(JSON.parse(io.stdout[1]!)).toEqual({
      ok: true,
      databases: [
        {
          name: "old",
          object_name: "sprout_tmp_old",
          expires_at: 10,
          expired: true,
        },
        { name: "wt", object_name: "sprout_wt_wt", expired: false },
      ],
    });

    expect(await runDb(["gc", "--dry-run"], deps, dbDeps)).toBe(0);
    expect(gcCalls).toEqual([
      {
        adminUrl: "postgres://admin@127.0.0.1:5432/postgres",
        dryRun: true,
      },
    ]);
    expect(JSON.parse(io.stdout[2]!)).toEqual({
      ok: true,
      dry_run: true,
      databases: [
        {
          name: "old",
          object_name: "sprout_tmp_old",
          expires_at: 10,
          expired: true,
        },
      ],
    });
  });

  test("gc reports both dropped and failed entries and exits non-zero", async () => {
    const io = { stdout: [] as string[], stderr: [] as string[] };
    const deps = makeDeps(process.cwd(), io, {
      SPROUT_DB_ADMIN_URL: "postgres://admin@127.0.0.1:5432/postgres",
    });
    const dropped = {
      name: "bb",
      object_name: "sprout_tmp_bb",
      expires_at: 10,
      expired: true,
    };
    const failed = {
      name: "aa",
      object_name: "sprout_tmp_aa",
      error: "cannot drop role",
      database_dropped: true,
    };
    const dbDeps = makeDbDeps({
      gc: async () => ({
        dryRun: false,
        databases: [dropped],
        failed: [failed],
      }),
    });

    const code = await runDb(["gc"], deps, dbDeps);
    expect(code).toBe(1);
    expect(JSON.parse(io.stdout[0]!)).toEqual({
      ok: false,
      dry_run: false,
      databases: [dropped],
      failed: [failed],
    });
    expect(io.stderr[0]).toContain("sprout_tmp_aa");
  });
});
