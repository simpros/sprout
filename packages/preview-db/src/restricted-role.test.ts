import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { ensureDatabase } from "./catalog.ts";
import { assertSafeRole, ensureLoginRole } from "./ensure-role.ts";
import { dockerAvailable, startTempPostgres } from "./postgres-it.ts";
import {
  companionRoleLimitMessage,
  companionRoleName,
  COMPANION_ROLE_SUFFIX,
  deriveRestrictedPassword,
  dropRestrictedRole,
  ensureRestrictedRole,
  PG_IDENT_MAX,
} from "./restricted-role.ts";
import { previewDbName } from "./preview-names.ts";

const hasDocker = await dockerAvailable();

describe("companionRoleName / deriveRestrictedPassword", () => {
  test("names the companion as <dbName>_app", () => {
    expect(companionRoleName("sprout_myapp_pr42")).toBe(
      "sprout_myapp_pr42_app",
    );
  });

  test("limit message names the db and the identifier budget", () => {
    expect(companionRoleLimitMessage("sprout_myapp_pr1")).toBe(
      `companion role name exceeds Postgres identifier limit (${PG_IDENT_MAX}): sprout_myapp_pr1${COMPANION_ROLE_SUFFIX}`,
    );
  });

  test("previewDbName builds the canonical database name", () => {
    expect(previewDbName("widgets", 42)).toBe("sprout_widgets_pr42");
  });

  test("returns null for companion names longer than Postgres NAMEDATALEN", () => {
    const tooLongDb = "a".repeat(PG_IDENT_MAX - COMPANION_ROLE_SUFFIX.length + 1);
    expect(companionRoleName(tooLongDb)).toBeNull();
  });

  test("ensure rejects over-long companion names before DDL", async () => {
    const tooLongDb = "a".repeat(PG_IDENT_MAX - COMPANION_ROLE_SUFFIX.length + 1);
    await expect(
      ensureRestrictedRole({} as SQL, {
        dbName: tooLongDb,
        ownerPassword: "sekrit",
        adminUrl: "postgres://localhost/postgres",
      }),
    ).rejects.toThrow(/identifier limit/);
  });

  test("password is deterministic for the same owner secret + db", () => {
    const a = deriveRestrictedPassword("sekrit", "sprout_myapp_pr1");
    const b = deriveRestrictedPassword("sekrit", "sprout_myapp_pr1");
    const c = deriveRestrictedPassword("sekrit", "sprout_myapp_pr2");
    const d = deriveRestrictedPassword("other", "sprout_myapp_pr1");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toBe(d);
    expect(a.length).toBeGreaterThan(20);
  });

  test("SAFE_ROLE rejects unsafe db identifiers", () => {
    expect(() => assertSafeRole("bad-name")).toThrow(/unsafe/);
    expect(() => assertSafeRole("sprout_rr_pr1")).not.toThrow();
  });
});

describe.skipIf(!hasDocker)("ensureRestrictedRole (postgres)", () => {
  const owner = "sprout_preview_rr";
  const ownerPassword = "owner-secret";
  const dbName = "sprout_rr_pr1";
  let adminUrl = "";
  let hostPort = 0;
  let stop: (() => Promise<void>) | undefined;
  let admin: SQL;

  beforeAll(async () => {
    const pg = await startTempPostgres(`sprout-restricted-role-${process.pid}`);
    adminUrl = pg.adminUrl;
    hostPort = pg.hostPort;
    stop = pg.stop;
    admin = new SQL(adminUrl);
    await ensureLoginRole(admin, owner, ownerPassword);
    await ensureDatabase(admin, { name: dbName, owner });
  }, 60_000);

  afterAll(async () => {
    await admin?.close();
    await stop?.();
  });

  test("creates non-owner LOGIN with CONNECT and authenticates", async () => {
    await ensureRestrictedRole(admin, {
      dbName,
      ownerPassword,
      adminUrl,
    });
    const role = companionRoleName(dbName)!;
    const password = deriveRestrictedPassword(ownerPassword, dbName);
    expect(role).toBe("sprout_rr_pr1_app");

    const restricted = new SQL(
      `postgres://${role}:${encodeURIComponent(password)}@127.0.0.1:${hostPort}/${dbName}`,
    );
    await restricted`SELECT 1`;

    const ownerCheck = await admin`
      SELECT pg_catalog.pg_get_userbyid(d.datdba) AS owner
      FROM pg_catalog.pg_database d
      WHERE d.datname = ${dbName}
    `;
    expect(ownerCheck[0]?.owner).toBe(owner);
    expect(ownerCheck[0]?.owner).not.toBe(role);

    await restricted.close();
  }, 15_000);

  test("ensure is idempotent (re-sync password)", async () => {
    await ensureRestrictedRole(admin, {
      dbName,
      ownerPassword,
      adminUrl,
    });
    await ensureRestrictedRole(admin, {
      dbName,
      ownerPassword,
      adminUrl,
    });

    const role = companionRoleName(dbName)!;
    const password = deriveRestrictedPassword(ownerPassword, dbName);
    const restricted = new SQL(
      `postgres://${role}:${encodeURIComponent(password)}@127.0.0.1:${hostPort}/${dbName}`,
    );
    await restricted`SELECT 1`;
    await restricted.close();
  });

  test("dropRestrictedRole removes the companion after DROP DATABASE", async () => {
    await ensureRestrictedRole(admin, {
      dbName,
      ownerPassword,
      adminUrl,
    });
    const role = companionRoleName(dbName)!;
    await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await dropRestrictedRole(admin, dbName);

    const roles = await admin`
      SELECT 1 AS ok FROM pg_catalog.pg_roles WHERE rolname = ${role}
    `;
    expect(roles).toHaveLength(0);
  });

  test("refuses unsafe dbName before DDL", async () => {
    await expect(
      ensureRestrictedRole(admin, {
        dbName: "bad;drop",
        ownerPassword,
        adminUrl,
      }),
    ).rejects.toThrow(/unsafe/);
  });
});
