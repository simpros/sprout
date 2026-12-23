import {
  DEFAULT_TTL_SECONDS,
  dropTempDb,
  gcTempDbs,
  isWorktreeInputError,
  listManagedDbs,
  parseTtlDuration,
  provisionTempDb,
  type ManagedDatabase,
} from "@sprout/preview-db";
import type { CliDeps } from "../context.ts";
import { fail } from "../context.ts";
import { parseArgv, type ArgvFlagDef } from "../flags.ts";
import type { Result } from "../result.ts";
import {
  connectionEnvValues,
  mergeConnectionEnvFile,
  parseEnvRenames,
  readEnvFileValue,
  resolveEnvKeyNames,
} from "../worktree-db/env-file.ts";
import { writeTextFileAtomic } from "./worktree-db.ts";

export type DbDeps = {
  provision: typeof provisionTempDb;
  drop: typeof dropTempDb;
  list: typeof listManagedDbs;
  gc: typeof gcTempDbs;
  writeTextFile: (path: string, contents: string) => Promise<void>;
};

const defaultDbDeps: DbDeps = {
  provision: provisionTempDb,
  drop: dropTempDb,
  list: listManagedDbs,
  gc: gcTempDbs,
  writeTextFile: writeTextFileAtomic,
};

type DbFlagBag = {
  name?: string;
  ttl?: string;
  envFile?: string;
  adminUrl?: string;
  rename: string[];
  dryRun: boolean;
  rest: string[];
};

const FLAG_DEFS = [
  { flag: "--name", field: "name", kind: "string" },
  { flag: "--ttl", field: "ttl", kind: "string" },
  { flag: "--env-file", field: "envFile", kind: "string" },
  { flag: "--admin-url", field: "adminUrl", kind: "string", allowDash: true },
  { flag: "--rename", field: "rename", kind: "repeat" },
  { flag: "--dry-run", field: "dryRun", kind: "boolean" },
] as const satisfies readonly ArgvFlagDef[];

type DbFlagName = (typeof FLAG_DEFS)[number]["flag"];

function parseDbFlags(
  tokens: string[],
  allowed: readonly DbFlagName[],
): Result<DbFlagBag> {
  return parseArgv(
    FLAG_DEFS,
    tokens,
    allowed,
    { rename: [], dryRun: false, rest: [] },
  );
}

const USAGE = {
  create:
    "usage: sprout db create [--name <key>] [--ttl <duration>] [--env-file <path>] [--rename LOGICAL=NAME] [--admin-url <dsn>]",
  drop: "usage: sprout db drop <name> [--admin-url <dsn>]",
  list: "usage: sprout db list [--admin-url <dsn>]",
  gc: "usage: sprout db gc [--dry-run] [--admin-url <dsn>]",
} as const;

export type AdminUrlResolution =
  | { ok: true; value: string }
  | { ok: false; error: string };

export function resolveAdminUrl(
  flag: string | undefined,
  env: NodeJS.ProcessEnv,
): AdminUrlResolution {
  const explicit = flag?.trim();
  if (explicit) return { ok: true, value: explicit };
  const fromDb = env.SPROUT_DB_ADMIN_URL?.trim();
  if (fromDb) return { ok: true, value: fromDb };
  const fromWorktree = env.SPROUT_WORKTREE_ADMIN_URL?.trim();
  if (fromWorktree) return { ok: true, value: fromWorktree };
  return {
    ok: false,
    error:
      "missing admin DSN: pass --admin-url or set SPROUT_DB_ADMIN_URL or SPROUT_WORKTREE_ADMIN_URL",
  };
}

function mapLibraryError(err: unknown): string {
  if (isWorktreeInputError(err)) {
    if (err.code === "invalid_admin_url") {
      return `invalid --admin-url: ${err.value}`;
    }
    if (err.code === "invalid_temp_key") {
      return err.message;
    }
    return `invalid --slug (empty after normalize): ${err.value}`;
  }
  return err instanceof Error ? err.message : String(err);
}

function printJson(deps: CliDeps, value: unknown): void {
  deps.io.stdout(JSON.stringify(value, null, 2));
}

export async function runDb(
  tokens: string[],
  deps: CliDeps,
  dbDeps: DbDeps = defaultDbDeps,
): Promise<number> {
  const [action, ...rest] = tokens;
  if (action === "create") return runCreate(rest, deps, dbDeps);
  if (action === "drop") return runDrop(rest, deps, dbDeps);
  if (action === "list") return runList(rest, deps, dbDeps);
  if (action === "gc") return runGc(rest, deps, dbDeps);
  return fail(
    deps.io,
    "usage: sprout db <create|drop|list|gc> …",
  );
}

async function runCreate(
  tokens: string[],
  deps: CliDeps,
  dbDeps: DbDeps,
): Promise<number> {
  const flags = parseDbFlags(tokens, [
    "--name",
    "--ttl",
    "--env-file",
    "--rename",
    "--admin-url",
  ]);
  if (!flags.ok) return fail(deps.io, flags.error);
  if (flags.value.rest.length > 0) return fail(deps.io, USAGE.create);

  const admin = resolveAdminUrl(flags.value.adminUrl, deps.env);
  if (!admin.ok) return fail(deps.io, admin.error);

  let ttlSeconds = DEFAULT_TTL_SECONDS;
  if (flags.value.ttl !== undefined) {
    const ttl = parseTtlDuration(flags.value.ttl);
    if (!ttl.ok) return fail(deps.io, ttl.error);
    ttlSeconds = ttl.seconds;
  }

  const renames = parseEnvRenames(flags.value.rename);
  if (!renames.ok) return fail(deps.io, renames.error);
  const names = resolveEnvKeyNames(renames.value);

  const name = flags.value.name?.trim() || undefined;
  const envFile = flags.value.envFile?.trim() || undefined;

  let existing: string | null = null;
  let existingPassword: string | undefined;
  if (envFile) {
    existing = await deps.readTextFile(envFile);
    // Reuse stored password so re-create does not rotate live credentials.
    const storedPassword = readEnvFileValue(existing, names.PGPASSWORD);
    existingPassword =
      storedPassword === undefined || storedPassword === ""
        ? undefined
        : storedPassword;
  }

  let conn;
  try {
    conn = await dbDeps.provision({
      adminUrl: admin.value,
      ...(name !== undefined ? { name } : {}),
      ttlSeconds,
      ...(existingPassword !== undefined
        ? { password: existingPassword }
        : {}),
    });
  } catch (err) {
    return fail(deps.io, mapLibraryError(err));
  }

  const envValues = connectionEnvValues(conn);
  const envObject = {
    DATABASE_URL: envValues.DATABASE_URL,
    PGHOST: envValues.PGHOST,
    PGPORT: envValues.PGPORT,
    PGUSER: envValues.PGUSER,
    PGPASSWORD: envValues.PGPASSWORD,
    PGDATABASE: envValues.PGDATABASE,
  };
  if (envFile) {
    const body = mergeConnectionEnvFile(existing, envValues, names);
    try {
      await dbDeps.writeTextFile(envFile, body);
    } catch (err) {
      return fail(deps.io, err instanceof Error ? err.message : String(err));
    }
  }

  printJson(deps, {
    ok: true,
    name: conn.name,
    object_name: conn.objectName,
    database_url: conn.databaseUrl,
    host: conn.host,
    port: conn.port,
    password: conn.password,
    expires_at: conn.expiresAt,
    env: envObject,
    ...(envFile ? { env_file: envFile } : {}),
  });
  return 0;
}

async function runDrop(
  tokens: string[],
  deps: CliDeps,
  dbDeps: DbDeps,
): Promise<number> {
  const flags = parseDbFlags(tokens, ["--admin-url"]);
  if (!flags.ok) return fail(deps.io, flags.error);
  if (flags.value.rest.length !== 1) return fail(deps.io, USAGE.drop);

  const admin = resolveAdminUrl(flags.value.adminUrl, deps.env);
  if (!admin.ok) return fail(deps.io, admin.error);

  let dropped;
  try {
    dropped = await dbDeps.drop({
      adminUrl: admin.value,
      name: flags.value.rest[0]!,
    });
  } catch (err) {
    return fail(deps.io, mapLibraryError(err));
  }

  printJson(deps, {
    ok: true,
    name: dropped.name,
    object_name: dropped.objectName,
  });
  return 0;
}

async function runList(
  tokens: string[],
  deps: CliDeps,
  dbDeps: DbDeps,
): Promise<number> {
  const flags = parseDbFlags(tokens, ["--admin-url"]);
  if (!flags.ok) return fail(deps.io, flags.error);
  if (flags.value.rest.length > 0) return fail(deps.io, USAGE.list);

  const admin = resolveAdminUrl(flags.value.adminUrl, deps.env);
  if (!admin.ok) return fail(deps.io, admin.error);

  let databases: ManagedDatabase[];
  try {
    databases = await dbDeps.list({ adminUrl: admin.value });
  } catch (err) {
    return fail(deps.io, mapLibraryError(err));
  }

  printJson(deps, { ok: true, databases });
  return 0;
}

async function runGc(
  tokens: string[],
  deps: CliDeps,
  dbDeps: DbDeps,
): Promise<number> {
  const flags = parseDbFlags(tokens, ["--dry-run", "--admin-url"]);
  if (!flags.ok) return fail(deps.io, flags.error);
  if (flags.value.rest.length > 0) return fail(deps.io, USAGE.gc);

  const admin = resolveAdminUrl(flags.value.adminUrl, deps.env);
  if (!admin.ok) return fail(deps.io, admin.error);

  const dryRun = flags.value.dryRun;
  let result;
  try {
    result = await dbDeps.gc({ adminUrl: admin.value, dryRun });
  } catch (err) {
    return fail(deps.io, mapLibraryError(err));
  }

  const ok = result.failed.length === 0;
  printJson(deps, {
    ok,
    dry_run: result.dryRun,
    databases: result.databases,
    ...(result.failed.length > 0 ? { failed: result.failed } : {}),
  });
  if (!ok) {
    deps.io.stderr(
      `gc failed for ${result.failed.length} database(s): ${result.failed
        .map((f) => `${f.object_name} (${f.error})`)
        .join(", ")}`,
    );
    return 1;
  }
  return 0;
}
