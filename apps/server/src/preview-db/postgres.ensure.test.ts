import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import {
  deriveRestrictedPassword,
  companionRoleName,
} from "@sprout/preview-db";
import { dockerAvailable, startTempPostgres } from "@sprout/preview-db/testing";
import { createPostgresPreviewDb } from "./postgres.ts";

const hasDocker = await dockerAvailable();

describe.skipIf(!hasDocker)("ensurePreviewRole (postgres)", () => {
  const role = "sprout_preview_it";
  let adminUrl = "";
  let hostPort = 0;
  let stop: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const pg = await startTempPostgres(`sprout-ensure-role-${process.pid}`);
    adminUrl = pg.adminUrl;
    hostPort = pg.hostPort;
    stop = pg.stop;
  }, 60_000);

  afterAll(async () => {
    await stop?.();
  });

  test("creates missing preview role and authenticates with the password", async () => {
    const password = "first-password";
    const db = createPostgresPreviewDb({
      url: adminUrl,
      previewRole: role,
      previewPassword: password,
    });
    await db.ensurePreviewRole();

    const preview = new SQL(
      `postgres://${role}:${encodeURIComponent(password)}@127.0.0.1:${hostPort}/postgres`,
    );
    await preview`SELECT 1`;
    await preview.close();
  });

  test("syncs password on existing role (ALTER)", async () => {
    const admin = new SQL(adminUrl);
    const before = await admin<{ rolpassword: string }[]>`
      SELECT rolpassword FROM pg_authid WHERE rolname = ${role}
    `;
    expect(before[0]?.rolpassword).toBeDefined();

    const rotated = "rotated-password";
    const db = createPostgresPreviewDb({
      url: adminUrl,
      previewRole: role,
      previewPassword: rotated,
    });
    await db.ensurePreviewRole();

    const after = await admin<{ rolpassword: string }[]>`
      SELECT rolpassword FROM pg_authid WHERE rolname = ${role}
    `;
    expect(after[0]?.rolpassword).toBeDefined();
    expect(after[0]!.rolpassword).not.toBe(before[0]!.rolpassword);
    await admin.close();

    const withNew = new SQL(
      `postgres://${role}:${encodeURIComponent(rotated)}@127.0.0.1:${hostPort}/postgres`,
    );
    await withNew`SELECT 1`;
    await withNew.close();
  });

  test("createDatabase ensures owner + restricted companion", async () => {
    const dbName = "sprout_ensure_pr1";
    const password = "owner-password";
    const db = createPostgresPreviewDb({
      url: adminUrl,
      previewRole: "sprout_owner_it",
      previewPassword: password,
    });
    await db.createDatabase(dbName, { roles: "dual" });

    const preview = new SQL(
      `postgres://sprout_owner_it:${encodeURIComponent(password)}@127.0.0.1:${hostPort}/${dbName}`,
    );
    await preview`SELECT 1`;
    await preview.close();

    const role = companionRoleName(dbName)!;
    const appPassword = deriveRestrictedPassword(password, dbName);
    expect(role).toBe("sprout_ensure_pr1_app");
    const restricted = new SQL(
      `postgres://${role}:${encodeURIComponent(appPassword)}@127.0.0.1:${hostPort}/${dbName}`,
    );
    await restricted`SELECT 1`;
    await restricted.close();

    await db.dropDatabase(dbName);

    const admin = new SQL(adminUrl);
    const roles = await admin`
      SELECT 1 AS ok FROM pg_catalog.pg_roles WHERE rolname = ${role}
    `;
    expect(roles).toHaveLength(0);
    await admin.close();
  });

  test("createDatabase with single skips the companion role", async () => {
    const dbName = "sprout_ensuresingle_pr1";
    const password = "owner-password";
    const db = createPostgresPreviewDb({
      url: adminUrl,
      previewRole: "sprout_owner_single_it",
      previewPassword: password,
    });
    await db.createDatabase(dbName, { roles: "single" });

    const preview = new SQL(
      `postgres://sprout_owner_single_it:${encodeURIComponent(password)}@127.0.0.1:${hostPort}/${dbName}`,
    );
    await preview`SELECT 1`;
    await preview.close();

    const admin = new SQL(adminUrl);
    const roles = await admin`
      SELECT 1 AS ok FROM pg_catalog.pg_roles WHERE rolname = ${companionRoleName(dbName)!}
    `;
    expect(roles).toHaveLength(0);
    await admin.close();
    await db.dropDatabase(dbName);
  });

  test("dropDatabase after single still drops a dual-era companion role", async () => {
    const dbName = "sprout_ensureflip_pr1";
    const password = "owner-password";
    const db = createPostgresPreviewDb({
      url: adminUrl,
      previewRole: "sprout_owner_flip_it",
      previewPassword: password,
    });
    await db.createDatabase(dbName, { roles: "dual" });
    const role = companionRoleName(dbName)!;
    const before = new SQL(adminUrl);
    const present = await before`
      SELECT 1 AS ok FROM pg_catalog.pg_roles WHERE rolname = ${role}
    `;
    expect(present).toHaveLength(1);
    await before.close();

    await db.dropDatabase(dbName);
    const after = new SQL(adminUrl);
    const gone = await after`
      SELECT 1 AS ok FROM pg_catalog.pg_roles WHERE rolname = ${role}
    `;
    expect(gone).toHaveLength(0);
    await after.close();
  });

  test("memoized ensure does not re-ALTER on subsequent calls", async () => {
    const password = "memo-password";
    const db = createPostgresPreviewDb({
      url: adminUrl,
      previewRole: "sprout_memo_it",
      previewPassword: password,
    });
    await db.ensurePreviewRole();

    const admin = new SQL(adminUrl);
    const before = await admin<{ rolpassword: string }[]>`
      SELECT rolpassword FROM pg_authid WHERE rolname = 'sprout_memo_it'
    `;
    expect(before[0]?.rolpassword).toBeDefined();

    await db.ensurePreviewRole();
    await db.createDatabase("sprout_memo_pr1", { roles: "dual" });

    const after = await admin<{ rolpassword: string }[]>`
      SELECT rolpassword FROM pg_authid WHERE rolname = 'sprout_memo_it'
    `;
    expect(after[0]!.rolpassword).toBe(before[0]!.rolpassword);
    await admin.close();
    await db.dropDatabase("sprout_memo_pr1");
  });

  test("concurrent ensure on missing role succeeds for all callers", async () => {
    const password = "race-password";
    const db = createPostgresPreviewDb({
      url: adminUrl,
      previewRole: "sprout_race_it",
      previewPassword: password,
    });

    await Promise.all([
      db.ensurePreviewRole(),
      db.ensurePreviewRole(),
      db.ensurePreviewRole(),
    ]);

    const preview = new SQL(
      `postgres://sprout_race_it:${encodeURIComponent(password)}@127.0.0.1:${hostPort}/postgres`,
    );
    await preview`SELECT 1`;
    await preview.close();
  });

  test("missing CREATEROLE surfaces a clear error", async () => {
    const admin = new SQL(adminUrl);
    await admin.unsafe(
      `CREATE ROLE limited_admin LOGIN PASSWORD 'limited' NOSUPERUSER NOCREATEROLE`,
    );
    await admin.close();

    const limitedUrl = `postgres://limited_admin:${encodeURIComponent("limited")}@127.0.0.1:${hostPort}/postgres`;
    const db = createPostgresPreviewDb({
      url: limitedUrl,
      previewRole: "should_not_exist",
      previewPassword: "x",
    });

    await expect(db.ensurePreviewRole()).rejects.toThrow(
      /cannot ensure preview role "should_not_exist": admin connection lacks CREATEROLE/,
    );
  });
});
