import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provisionWorktreeDb } from "@sprout/preview-db";
import type { CliDeps } from "../context.ts";
import { runWorktreeDb, type WorktreeDbDeps } from "./worktree-db.ts";

function makeDeps(dir: string, io: { stdout: string[]; stderr: string[] }): CliDeps {
  return {
    cwd: dir,
    env: {},
    readTextFile: async (path) => {
      const file = Bun.file(path);
      if (!(await file.exists())) return null;
      return file.text();
    },
    getGitRemoteUrl: () => null,
    createClient: () => {
      throw new Error("gateway client unused for worktree-db");
    },
    io: {
      stdout: (line) => io.stdout.push(line),
      stderr: (line) => io.stderr.push(line),
    },
  };
}

describe("sprout worktree-db", () => {
  test("provision twice rewrites env file and reuses password", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sprout-wt-"));
    const envPath = join(dir, ".env");
    const io = { stdout: [] as string[], stderr: [] as string[] };
    const deps = makeDeps(dir, io);

    const passwords: (string | undefined)[] = [];
    const worktreeDeps: WorktreeDbDeps = {
      provision: async ({ worktreeKey, password }) => {
        expect(worktreeKey).toBe("Agent Alpha!!");
        passwords.push(password);
        const pass = password ?? `pass-${passwords.length}`;
        return {
          worktreeKey: "agent-alpha",
          objectName: "sprout_wt_agent_alpha",
          password: pass,
          host: "127.0.0.1",
          port: 5432,
          databaseUrl:
            `postgres://sprout_wt_agent_alpha:${pass}` + `@127.0.0.1:5432/sprout_wt_agent_alpha`,
        };
      },
      drop: async () => {
        throw new Error("drop unused");
      },
      writeTextFile: async (path, contents) => {
        await Bun.write(path, contents);
      },
    };

    const argv = [
      "provision",
      "--slug",
      "Agent Alpha!!",
      "--env-file",
      envPath,
      "--admin-url",
      "postgres://postgres:x@127.0.0.1:5432/postgres",
    ];

    expect(await runWorktreeDb(argv, deps, worktreeDeps)).toBe(0);
    await Bun.write(envPath, `${await Bun.file(envPath).text()}FOO=keep\n`);
    expect(await runWorktreeDb(argv, deps, worktreeDeps)).toBe(0);

    const body = await Bun.file(envPath).text();
    expect(body).toContain("FOO=keep\n");
    expect(body).toContain("PGPASSWORD=pass-1\n");
    expect(body).toContain("PGUSER=sprout_wt_agent_alpha\n");
    expect(body).toContain("DATABASE_URL=postgres://sprout_wt_agent_alpha:pass-1@");
    expect(passwords).toEqual([undefined, "pass-1"]);
    expect(io.stderr).toEqual([]);
  });

  test("drop calls through and prints normalized identity", async () => {
    const io = { stdout: [] as string[], stderr: [] as string[] };
    const deps = makeDeps(process.cwd(), io);
    const dropped: { worktreeKey: string; adminUrl: string }[] = [];
    const worktreeDeps: WorktreeDbDeps = {
      provision: async () => {
        throw new Error("provision unused");
      },
      drop: async (opts) => {
        dropped.push(opts);
        return {
          worktreeKey: "agent-alpha",
          objectName: "sprout_wt_agent_alpha",
        };
      },
      writeTextFile: async () => {
        throw new Error("write unused");
      },
    };

    const code = await runWorktreeDb(
      [
        "drop",
        "--slug",
        "Agent Alpha!!",
        "--admin-url",
        "postgres://postgres:x@127.0.0.1:5432/postgres",
      ],
      deps,
      worktreeDeps,
    );
    expect(code).toBe(0);
    expect(dropped).toEqual([
      {
        worktreeKey: "Agent Alpha!!",
        adminUrl: "postgres://postgres:x@127.0.0.1:5432/postgres",
      },
    ]);
    expect(JSON.parse(io.stdout[0]!)).toEqual({
      ok: true,
      slug: "agent-alpha",
      object_name: "sprout_wt_agent_alpha",
    });
  });

  test("treats an empty PGPASSWORD in the env file as absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sprout-wt-"));
    const envPath = join(dir, ".env");
    await Bun.write(envPath, "PGPASSWORD=\n");
    const io = { stdout: [] as string[], stderr: [] as string[] };
    const deps = makeDeps(dir, io);
    const passwords: (string | undefined)[] = [];
    const code = await runWorktreeDb(
      [
        "provision",
        "--slug",
        "agent-alpha",
        "--env-file",
        envPath,
        "--admin-url",
        "postgres://postgres:x@127.0.0.1:5432/postgres",
      ],
      deps,
      {
        provision: async ({ password }) => {
          passwords.push(password);
          return {
            worktreeKey: "agent-alpha",
            objectName: "sprout_wt_agent_alpha",
            password: password ?? "generated",
            host: "127.0.0.1",
            port: 5432,
            databaseUrl: "postgres://sprout_wt_agent_alpha:generated@127.0.0.1:5432/x",
          };
        },
        drop: async () => {
          throw new Error("drop unused");
        },
        writeTextFile: async (path, contents) => {
          await Bun.write(path, contents);
        },
      },
    );
    expect(code).toBe(0);
    expect(passwords).toEqual([undefined]);
  });

  test("malformed admin DSN error is fail-closed", async () => {
    const secret = "s3cr3t-admin-pw";
    const dir = await mkdtemp(join(tmpdir(), "sprout-wt-"));
    const envPath = join(dir, ".env");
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
      const code = await runWorktreeDb(
        ["provision", "--slug", "agent-alpha", "--env-file", envPath, "--admin-url", adminUrl],
        makeDeps(dir, io),
        {
          provision: provisionWorktreeDb,
          drop: async () => {
            throw new Error("drop unused");
          },
          writeTextFile: async () => {},
        },
      );
      expect(code).toBe(1);
      expect(io.stderr[0]).toContain("invalid --admin-url");
      expect(io.stderr[0]).not.toContain(secret);
      expect(io.stderr[0]).toBe(`invalid --admin-url: ${expected}`);
    }
  });

  test("missing flags fail with usage", async () => {
    const io = { stdout: [] as string[], stderr: [] as string[] };
    const deps = makeDeps(process.cwd(), io);
    const code = await runWorktreeDb(["provision"], deps, {
      provision: async () => {
        throw new Error("unused");
      },
      drop: async () => {
        throw new Error("unused");
      },
      writeTextFile: async () => {},
    });
    expect(code).toBe(1);
    expect(io.stderr[0]).toContain("usage: sprout worktree-db provision");
  });
});
