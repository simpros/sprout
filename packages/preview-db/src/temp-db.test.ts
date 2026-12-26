import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import {
  dropTempDb,
  gcTempDbs,
  listManagedDbs,
  parseTtlDuration,
  provisionTempDb,
  provisionWorktreeDb,
  selectExpiredTempDatabases,
  toManagedDatabase,
} from "./index.ts";
import { dockerAvailable, startTempPostgres } from "./testing.ts";

describe("parseTtlDuration", () => {
  test("parses m/h/d durations", () => {
    expect(parseTtlDuration("30m")).toEqual({ ok: true, seconds: 1800 });
    expect(parseTtlDuration("4h")).toEqual({ ok: true, seconds: 14_400 });
    expect(parseTtlDuration("7d")).toEqual({ ok: true, seconds: 604_800 });
  });

  test("rejects zero, unknown units and garbage", () => {
    expect(parseTtlDuration("0m").ok).toBe(false);
    expect(parseTtlDuration("5s").ok).toBe(false);
    expect(parseTtlDuration("soon").ok).toBe(false);
    expect(parseTtlDuration("").ok).toBe(false);
  });

  test("rejects overflow and durations beyond the maximum", () => {
    expect(parseTtlDuration("99999999999999999999d").ok).toBe(false);
    expect(parseTtlDuration("366d").ok).toBe(false);
    expect(parseTtlDuration("365d")).toEqual({ ok: true, seconds: 31_536_000 });
  });
});

describe("gc selection", () => {
  const now = 1_000_000;
  test("selects only expired sprout_tmp_ databases", () => {
    const entries = [
      { name: "old", object_name: "sprout_tmp_old", expires_at: now - 1, expired: true },
      { name: "fresh", object_name: "sprout_tmp_fresh", expires_at: now + 60, expired: false },
      { name: "no-ttl", object_name: "sprout_tmp_no_ttl", expired: false },
      { name: "wt", object_name: "sprout_wt_wt", expires_at: now - 1, expired: true },
      { name: "tmp", object_name: "sprout_tmp_pr1", expires_at: now - 1, expired: true },
    ];
    expect(
      selectExpiredTempDatabases(entries, now).map((d) => d.object_name),
    ).toEqual(["sprout_tmp_old"]);
  });

  test("rejects preview-shaped names even with an expiry", () => {
    const entry = toManagedDatabase("sprout_tmp_foo_pr1", String(now - 1), now);
    expect(entry).toBeNull();
    const wt = toManagedDatabase("sprout_wt_foo", null, now);
    expect(wt).toMatchObject({ name: "foo", object_name: "sprout_wt_foo", expired: false });
  });

  test("lists worktree databases whose key ends in pr<id>", () => {
    const wt = toManagedDatabase("sprout_wt_foo_pr1", null, now);
    expect(wt).toEqual({
      name: "foo-pr1",
      object_name: "sprout_wt_foo_pr1",
      expired: false,
    });
  });
});

const hasDocker = await dockerAvailable();

describe.skipIf(!hasDocker)("temp db lifecycle (postgres)", () => {
  let adminUrl = "";
  let hostPort = 0;
  let stop: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const pg = await startTempPostgres(`sprout-preview-db-tmp-${process.pid}`);
    adminUrl = pg.adminUrl;
    hostPort = pg.hostPort;
    stop = pg.stop;
  }, 60_000);

  afterAll(async () => {
    await stop?.();
  });

  test("create is idempotent, connectable, listed with expiry", async () => {
    const first = await provisionTempDb({
      adminUrl,
      name: "Smoke Test",
      ttlSeconds: 3600,
      password: "tmp-pass-1",
    });
    expect(first.name).toBe("smoke-test");
    expect(first.objectName).toBe("sprout_tmp_smoke_test");
    expect(first.port).toBe(hostPort);

    const second = await provisionTempDb({
      adminUrl,
      name: "Smoke Test",
      ttlSeconds: 7200,
      password: "tmp-pass-1",
    });
    expect(second.objectName).toBe(first.objectName);

    const login = new SQL(first.databaseUrl);
    await login`SELECT 1`;
    await login.close();

    const listed = await listManagedDbs({ adminUrl });
    const row = listed.find((d) => d.object_name === first.objectName);
    expect(row).toBeDefined();
    expect(row!.name).toBe("smoke-test");
    expect(row!.expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(row!.expired).toBe(false);

    const dropped = await dropTempDb({ adminUrl, name: "smoke-test" });
    expect(dropped).toEqual({ name: "smoke-test", objectName: "sprout_tmp_smoke_test" });
    const admin = new SQL(adminUrl);
    const dbs = await admin<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_database WHERE datname = 'sprout_tmp_smoke_test'
    `;
    const roles = await admin<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_roles WHERE rolname = 'sprout_tmp_smoke_test'
    `;
    expect(dbs[0]?.n).toBe(0);
    expect(roles[0]?.n).toBe(0);
    await admin.close();
  });

  test("gc drops expired temp only and never worktree dbs", async () => {
    const expired = await provisionTempDb({
      adminUrl,
      name: "expired",
      ttlSeconds: 60,
      password: "expired-pass",
      now: () => Date.now() - 3600_000,
    });
    const fresh = await provisionTempDb({
      adminUrl,
      name: "fresh",
      ttlSeconds: 3600,
      password: "fresh-pass",
    });
    await provisionWorktreeDb({
      adminUrl,
      worktreeKey: "keep-me",
      password: "wt-pass",
    });

    const dry = await gcTempDbs({ adminUrl, dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.databases.map((d) => d.object_name)).toContain(expired.objectName);
    expect(dry.databases.map((d) => d.object_name)).not.toContain(fresh.objectName);
    expect(dry.databases.map((d) => d.object_name)).not.toContain(
      "sprout_wt_keep_me",
    );

    const real = await gcTempDbs({ adminUrl, dryRun: false });
    expect(real.dryRun).toBe(false);
    expect(real.databases.map((d) => d.object_name)).toEqual([
      expired.objectName,
    ]);

    const admin = new SQL(adminUrl);
    const dbs = await admin<{ datname: string }[]>`
      SELECT datname FROM pg_database
      WHERE datname IN ('sprout_tmp_expired', 'sprout_tmp_fresh', 'sprout_wt_keep_me')
      ORDER BY datname
    `;
    expect(dbs.map((r) => r.datname)).toEqual([
      "sprout_tmp_fresh",
      "sprout_wt_keep_me",
    ]);
    await admin.close();
  });

  test("drop refuses unmanaged names and reports unknown names", async () => {
    await expect(
      dropTempDb({ adminUrl, name: "sprout_widgets_pr1" }),
    ).rejects.toThrow(/unmanaged/);
    await expect(
      dropTempDb({ adminUrl, name: "sprout_tmp_missing" }),
    ).rejects.toThrow(/database not found/);
  });

  test("lists and drops worktree databases whose key ends in pr<id>", async () => {
    const wt = await provisionWorktreeDb({
      adminUrl,
      worktreeKey: "fix-pr12",
      password: "wt-pr-pass",
    });
    const listed = await listManagedDbs({ adminUrl });
    expect(listed.find((d) => d.object_name === wt.objectName)).toEqual({
      name: "fix-pr12",
      object_name: "sprout_wt_fix_pr12",
      expired: false,
    });

    const dropped = await dropTempDb({
      adminUrl,
      name: "sprout_wt_fix_pr12",
    });
    expect(dropped).toEqual({
      name: "fix-pr12",
      objectName: "sprout_wt_fix_pr12",
    });
  });

  test("gc continues past role drop failures and reports both dropped and failed", async () => {
    const now = () => Date.now() - 3600_000;
    const first = await provisionTempDb({
      adminUrl,
      name: "gc-fail-aa",
      ttlSeconds: 60,
      password: "aa-pass",
      now,
    });
    const second = await provisionTempDb({
      adminUrl,
      name: "gc-fail-bb",
      ttlSeconds: 60,
      password: "bb-pass",
      now,
    });
    const admin = new SQL(adminUrl);
    try {
      await admin.unsafe(
        `GRANT CONNECT ON DATABASE postgres TO ${first.objectName}`,
      );
      const result = await gcTempDbs({ adminUrl });
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0]).toMatchObject({
        name: "gc-fail-aa",
        object_name: first.objectName,
        database_dropped: true,
      });
      expect(result.databases.map((d) => d.object_name)).toEqual([
        second.objectName,
      ]);

      const dbs = await admin<{ datname: string }[]>`
        SELECT datname FROM pg_database
        WHERE datname IN (${first.objectName}, ${second.objectName})
      `;
      expect(dbs.map((r) => r.datname)).toEqual([]);
      const roles = await admin<{ rolname: string }[]>`
        SELECT rolname FROM pg_roles
        WHERE rolname IN (${first.objectName}, ${second.objectName})
      `;
      expect(roles.map((r) => r.rolname)).toEqual([first.objectName]);

      await admin.unsafe(
        `REVOKE CONNECT ON DATABASE postgres FROM ${first.objectName}`,
      );
      const dropped = await dropTempDb({ adminUrl, name: "gc-fail-aa" });
      expect(dropped).toEqual({
        name: "gc-fail-aa",
        objectName: first.objectName,
      });
      const remainingRoles = await admin<{ rolname: string }[]>`
        SELECT rolname FROM pg_roles WHERE rolname = ${first.objectName}
      `;
      expect(remainingRoles.map((r) => r.rolname)).toEqual([]);
    } finally {
      await admin
        .unsafe(`REVOKE CONNECT ON DATABASE postgres FROM ${first.objectName}`)
        .catch(() => {});
      await admin
        .unsafe(`DROP ROLE IF EXISTS ${first.objectName}`)
        .catch(() => {});
      await admin.close();
    }
  });
});
