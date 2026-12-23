import { SQL } from "bun";
import { dropDatabase, ensureDatabase } from "./catalog.ts";
import {
  connectionUrl,
  parseAdminUrl,
  randomPassword,
} from "./connection.ts";
import { ensureLoginRole } from "./ensure-role.ts";
import { throwWorktreeInputError } from "./errors.ts";
import {
  assertManagedObjectName,
  generateTempKey,
  isPreviewObjectName,
  isTempObjectName,
  normalizeTempKey,
  tempObjectName,
} from "./temp-names.ts";
import {
  assertWorktreeObjectName,
  isWorktreeObjectName,
} from "./worktree-names.ts";

export const DEFAULT_TTL_SECONDS = 24 * 60 * 60;

export const MAX_TTL_SECONDS = 365 * 24 * 60 * 60;

const EXPIRES_SETTING = "sprout.expires_at";

type TtlParseResult =
  | { ok: true; seconds: number }
  | { ok: false; error: string };

export function parseTtlDuration(raw: string): TtlParseResult {
  const match = /^\s*(\d+)\s*([mhd])\s*$/.exec(raw);
  if (!match) {
    return {
      ok: false,
      error: `invalid --ttl "${raw}" (expected <n>m, <n>h, or <n>d)`,
    };
  }
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    return {
      ok: false,
      error: `invalid --ttl "${raw}" (must be a positive duration)`,
    };
  }
  const unit = match[2];
  const mult = unit === "m" ? 60 : unit === "h" ? 3600 : 86400;
  const seconds = amount * mult;
  if (!Number.isSafeInteger(seconds) || seconds > MAX_TTL_SECONDS) {
    return {
      ok: false,
      error: `invalid --ttl "${raw}" (must not exceed 365d)`,
    };
  }
  return { ok: true, seconds };
}

function resolveTempIdentity(rawName: string | undefined): {
  name: string;
  objectName: string;
} {
  const candidate = rawName?.trim() ? rawName : generateTempKey();
  const name = normalizeTempKey(candidate);
  if (!name) {
    throwWorktreeInputError(
      "invalid_temp_key",
      candidate,
      `invalid --name (empty after normalize): ${candidate}`,
    );
  }
  const objectName = tempObjectName(name);
  // Preview databases share the sprout_<slug>_pr<id> shape; never treat one as temp.
  if (isPreviewObjectName(objectName)) {
    throwWorktreeInputError(
      "invalid_temp_key",
      candidate,
      `invalid --name (collides with preview database name): ${candidate}`,
    );
  }
  return { name, objectName };
}

type ResolvedDropTarget = {
  name: string;
  objectName: string;
};

function resolveDropTarget(raw: string): ResolvedDropTarget {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("invalid database name (empty)");
  }
  if (trimmed.startsWith("sprout_")) {
    assertManagedObjectName(trimmed);
    if (isWorktreeObjectName(trimmed)) {
      assertWorktreeObjectName(trimmed);
      const name = trimmed
        .slice("sprout_wt_".length)
        .replaceAll("_", "-");
      return { name, objectName: trimmed };
    }
    const name = trimmed
      .slice("sprout_tmp_".length)
      .replaceAll("_", "-");
    return { name, objectName: trimmed };
  }
  const name = normalizeTempKey(trimmed);
  if (!name) {
    throw new Error(`invalid database name: ${trimmed}`);
  }
  const objectName = tempObjectName(name);
  if (isPreviewObjectName(objectName)) {
    throw new Error(`refusing unmanaged name: ${objectName}`);
  }
  return { name, objectName };
}

type TempConnection = {
  name: string;
  objectName: string;
  password: string;
  host: string;
  port: number;
  databaseUrl: string;
  expiresAt: number;
};

type ProvisionTempDbOptions = {
  adminUrl: string;
  name?: string;
  ttlSeconds?: number;
  password?: string;
  now?: () => number;
};

async function setExpiry(
  sql: SQL,
  objectName: string,
  expiresAt: number,
): Promise<void> {
  const rows = await sql<{ stmt: string }[]>`
    SELECT format(
      'ALTER DATABASE %I SET sprout.expires_at = %L',
      ${objectName}::text,
      ${String(expiresAt)}::text
    ) AS stmt
  `;
  const stmt = rows[0]?.stmt;
  if (!stmt) throw new Error("expiry DDL produced no SQL statement");
  await sql.unsafe(stmt);
}

export async function provisionTempDb(
  options: ProvisionTempDbOptions,
): Promise<TempConnection> {
  const { name, objectName } = resolveTempIdentity(options.name);
  const { host, port } = parseAdminUrl(options.adminUrl);
  const password = options.password ?? randomPassword();
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  if (
    !Number.isInteger(ttlSeconds) ||
    ttlSeconds <= 0 ||
    ttlSeconds > MAX_TTL_SECONDS
  ) {
    throw new Error(`invalid ttlSeconds: ${ttlSeconds}`);
  }
  const nowSeconds = Math.floor((options.now ?? Date.now)() / 1000);
  const expiresAt = nowSeconds + ttlSeconds;

  const sql = new SQL(options.adminUrl);
  try {
    const existingDb = await sql`
      SELECT 1 AS ok FROM pg_database WHERE datname = ${objectName} LIMIT 1
    `;
    const existingRole = await sql`
      SELECT 1 AS ok FROM pg_roles WHERE rolname = ${objectName} LIMIT 1
    `;
    await ensureLoginRole(sql, objectName, password);
    await ensureDatabase(sql, { name: objectName, owner: objectName });
    try {
      await setExpiry(sql, objectName, expiresAt);
    } catch (err) {
      if (existingDb.length === 0) {
        await dropDatabase(sql, objectName).catch(() => {});
        if (existingRole.length === 0) {
          await sql.unsafe(`DROP ROLE IF EXISTS ${objectName}`).catch(() => {});
        }
      }
      throw err;
    }
    return {
      name,
      objectName,
      password,
      host,
      port,
      databaseUrl: connectionUrl({ objectName, password, host, port }),
      expiresAt,
    };
  } finally {
    await sql.close();
  }
}

type DropTempDbOptions = {
  adminUrl: string;
  name: string;
};

type DropTempDbResult = {
  name: string;
  objectName: string;
};

export async function dropTempDb(
  options: DropTempDbOptions,
): Promise<DropTempDbResult> {
  const { name, objectName } = resolveDropTarget(options.name);
  const sql = new SQL(options.adminUrl);
  try {
    const existing = await sql<{ ok: number }[]>`
      SELECT 1 AS ok FROM pg_database WHERE datname = ${objectName} LIMIT 1
    `;
    const existingRole = await sql<{ ok: number }[]>`
      SELECT 1 AS ok FROM pg_roles WHERE rolname = ${objectName} LIMIT 1
    `;
    if (existing.length === 0 && existingRole.length === 0) {
      throw new Error(`database not found: ${options.name}`);
    }
    if (existing.length > 0) {
      await dropDatabase(sql, objectName);
    }
    await sql.unsafe(`DROP ROLE IF EXISTS ${objectName}`);
    return { name, objectName };
  } finally {
    await sql.close();
  }
}

export type ManagedDatabase = {
  name: string;
  object_name: string;
  expires_at?: number;
  expired: boolean;
};

function parseExpires(raw: string | null): number | undefined {
  if (raw === null || raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function isManagedListedName(name: string): boolean {
  return isTempObjectName(name) || isWorktreeObjectName(name);
}

export function toManagedDatabase(
  objectName: string,
  expiresRaw: string | null,
  nowSeconds: number,
): ManagedDatabase | null {
  if (!isManagedListedName(objectName)) return null;
  const prefix = objectName.startsWith("sprout_tmp_")
    ? "sprout_tmp_"
    : "sprout_wt_";
  const name = objectName.slice(prefix.length).replaceAll("_", "-");
  const expiresAt = parseExpires(expiresRaw);
  return {
    name,
    object_name: objectName,
    ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
    expired: expiresAt !== undefined && expiresAt <= nowSeconds,
  };
}

export function selectExpiredTempDatabases(
  databases: ManagedDatabase[],
  nowSeconds: number,
): ManagedDatabase[] {
  return databases.filter(
    (db) =>
      isTempObjectName(db.object_name) &&
      db.expires_at !== undefined &&
      db.expires_at <= nowSeconds,
  );
}

type QueryManagedOptions = {
  adminUrl: string;
  now?: () => number;
};

async function queryManagedDatabases(
  options: QueryManagedOptions,
): Promise<{ databases: ManagedDatabase[]; nowSeconds: number }> {
  const nowSeconds = Math.floor((options.now ?? Date.now)() / 1000);
  const sql = new SQL(options.adminUrl);
  try {
    const rows = await sql<
      { datname: string; expires_raw: string | null }[]
    >`
      SELECT d.datname,
             (SELECT split_part(c, '=', 2)
              FROM pg_db_role_setting s, unnest(s.setconfig) c
              WHERE s.setdatabase = d.oid
                AND s.setrole = 0
                AND c LIKE ${`${EXPIRES_SETTING}=%`}
              LIMIT 1) AS expires_raw
      FROM pg_database d
      WHERE d.datistemplate = false
        AND (d.datname LIKE 'sprout_tmp_%' OR d.datname LIKE 'sprout_wt_%')
      ORDER BY d.datname
    `;
    const databases: ManagedDatabase[] = [];
    for (const row of rows) {
      const entry = toManagedDatabase(
        row.datname,
        row.expires_raw ?? null,
        nowSeconds,
      );
      if (entry) databases.push(entry);
    }
    return { databases, nowSeconds };
  } finally {
    await sql.close();
  }
}

export async function listManagedDbs(
  options: QueryManagedOptions,
): Promise<ManagedDatabase[]> {
  const { databases } = await queryManagedDatabases(options);
  return databases;
}

type GcTempDbsOptions = {
  adminUrl: string;
  dryRun?: boolean;
  now?: () => number;
};

export type GcTempDbFailure = {
  name: string;
  object_name: string;
  error: string;
  database_dropped: boolean;
};

type GcTempDbsResult = {
  dryRun: boolean;
  databases: ManagedDatabase[];
  failed: GcTempDbFailure[];
};

async function readDatabaseExpiry(
  sql: SQL,
  objectName: string,
): Promise<{ exists: boolean; expiresAt?: number }> {
  const rows = await sql<{ expires_raw: string | null }[]>`
    SELECT (SELECT split_part(c, '=', 2)
            FROM pg_db_role_setting s, unnest(s.setconfig) c
            WHERE s.setdatabase = d.oid
              AND s.setrole = 0
              AND c LIKE ${`${EXPIRES_SETTING}=%`}
            LIMIT 1) AS expires_raw
    FROM pg_database d
    WHERE d.datname = ${objectName}
    LIMIT 1
  `;
  if (rows.length === 0) return { exists: false };
  const expiresAt = parseExpires(rows[0]?.expires_raw ?? null);
  return expiresAt === undefined
    ? { exists: true }
    : { exists: true, expiresAt };
}

export async function gcTempDbs(
  options: GcTempDbsOptions,
): Promise<GcTempDbsResult> {
  const { databases, nowSeconds } = await queryManagedDatabases(options);
  const selected = selectExpiredTempDatabases(databases, nowSeconds);
  if (options.dryRun) {
    return { dryRun: true, databases: selected, failed: [] };
  }
  const sql = new SQL(options.adminUrl);
  const dropped: ManagedDatabase[] = [];
  const failed: GcTempDbFailure[] = [];
  try {
    for (const db of selected) {
      let databaseDropped = false;
      try {
        const currentNow = Math.floor((options.now ?? Date.now)() / 1000);
        const current = await readDatabaseExpiry(sql, db.object_name);
        if (!current.exists) continue;
        if (current.expiresAt === undefined || current.expiresAt > currentNow) {
          continue;
        }
        await dropDatabase(sql, db.object_name);
        databaseDropped = true;
        await sql.unsafe(`DROP ROLE IF EXISTS ${db.object_name}`);
        dropped.push(db);
      } catch (err) {
        failed.push({
          name: db.name,
          object_name: db.object_name,
          error: err instanceof Error ? err.message : String(err),
          database_dropped: databaseDropped,
        });
      }
    }
  } finally {
    await sql.close();
  }
  return { dryRun: false, databases: dropped, failed };
}
