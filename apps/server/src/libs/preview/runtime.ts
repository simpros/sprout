import {
  type DbProvider,
  type DbRolesMode,
  type DbSpec,
  dataVolumeName,
  type MailSpec,
  mailIntent,
  type PreviewEnvMap,
  requiresDatabase,
  sqliteDatabaseUrl,
  sqliteVolumeName,
} from "@sprout/preview-env";
import type { Config, MailConfig, PreviewAuthConfig } from "../../env.ts";
import type { TraefikForwardAuth, TraefikTls } from "../app-deployment/labels.ts";
import { mailConnectionEnv } from "../app-deployment/mail-env.ts";
import { type AppDeployPg, pgConnectionEnv } from "../app-deployment/pg-env.ts";
import { previewDbName } from "../preview-db/names.ts";

/**
 * Materialization inputs. Postgres is present only when the gateway
 * configures it, so a postgres plan on a sqlite-only gateway fails by type.
 * Mail is never provisioned: presence only injects env and joins a network.
 */
export type PreviewMaterializationCtx = {
  traefikNetwork: string;
  postgres?: {
    pg: AppDeployPg;
    network: string;
  };
  mail?: MailConfig;
  previewAuth?: PreviewAuthConfig;
  traefikTls?: TraefikTls;
  traefikForwardAuth?: TraefikForwardAuth;
};

/**
 * Single composition of gateway config into the deploy materialization
 * context. The gateway boot calls it once; the deploy gate and the
 * container inputs read only the context, so a dropped capability here
 * fails closed at the gate instead of silently opening previews.
 */
export function buildMaterializationCtx(config: Config): PreviewMaterializationCtx {
  const pg = config.postgres;
  return {
    traefikNetwork: config.traefikNetwork,
    ...(pg
      ? {
          postgres: {
            pg: {
              host: pg.host,
              port: pg.port,
              user: pg.user,
              password: pg.password,
            },
            network: pg.network,
          },
        }
      : {}),
    ...(config.mail ? { mail: config.mail } : {}),
    ...(config.previewAuth ? { previewAuth: config.previewAuth } : {}),
    ...(config.traefikTls ? { traefikTls: config.traefikTls } : {}),
    ...(config.traefikForwardAuth ? { traefikForwardAuth: config.traefikForwardAuth } : {}),
  };
}

/**
 * Concrete materialization resolved once at the deploy boundary.
 * Lifecycle and app-deployment consume the plan; raw DbSpec never travels.
 * dbName is the owned backend resource name, null when there is none.
 * The plan carries only container inputs; mailbox presentation stays at the
 * route layer and travels as a separate snapshot argument.
 */
export type PreviewDbPlan = {
  provider: DbProvider;
  dbName: string | null;
  roles: DbRolesMode;
  gatewayEnv: string[];
  volumes: string[];
  appNetworks: string[];
  seedNetworks: string[];
  mailFrom?: string;
};

function resolveMailPart(
  ctx: PreviewMaterializationCtx,
  input: {
    mail?: MailSpec;
    connectionEnv?: PreviewEnvMap;
    slug: string;
    prId: number;
  },
): { env: string[]; networks: string[]; mailFrom?: string } {
  const intent = mailIntent(input.mail);
  if (intent === "off") {
    return { env: [], networks: [] };
  }
  const configured = ctx.mail;
  // The deploy gate owns the required-without-config verdict
  // (mail_not_configured); any unconfigured gateway skips here so this
  // layer stays total and never re-checks intent.
  if (!configured) return { env: [], networks: [] };
  const { env, resolved } = mailConnectionEnv(
    configured,
    {
      slug: input.slug,
      prId: input.prId,
      ...(input.mail?.from !== undefined ? { from: input.mail.from } : {}),
    },
    input.connectionEnv,
  );
  const networks = configured.network ? [configured.network] : [];
  return {
    env,
    networks,
    mailFrom: resolved.address,
  };
}

export function resolvePreviewPlan(
  ctx: PreviewMaterializationCtx,
  input: {
    spec: DbSpec;
    slug: string;
    prId: number;
    connectionEnv?: PreviewEnvMap;
    mail?: MailSpec;
    /** Opt-in per-preview app-data container paths (`preview.volumes`). */
    dataVolumePaths?: string[];
    /** Test override; deploy omits it so identity resolves in one place. */
    dbName?: string | null;
    /** Resolved by the deploy boundary via resolveDbRoles; required here. */
    roles: DbRolesMode;
  },
): PreviewDbPlan {
  const appDataVolumes = (input.dataVolumePaths ?? []).map(
    (path, index) => `${dataVolumeName(input.slug, input.prId, index)}:${path}`,
  );
  const dbName =
    input.dbName !== undefined
      ? input.dbName
      : requiresDatabase(input.spec.provider)
        ? previewDbName(input.slug, input.prId)
        : null;
  const roles = input.roles;
  const mail = resolveMailPart(ctx, input);
  // Provider branches below build the mail-free base plan; the single
  // overlay after them appends mail env, joins the mail network, and sets
  // mailFrom. Seed jobs join the mail network whenever a seed can run;
  // provider none rejects seeds, so its empty seedNetworks stay empty
  // instead of widening isolation for no benefit.
  const seedJoinsMailNet = input.spec.provider !== "none";
  const withMail = (base: Omit<PreviewDbPlan, "mailFrom">): PreviewDbPlan => ({
    ...base,
    gatewayEnv: [...base.gatewayEnv, ...mail.env],
    appNetworks: [...base.appNetworks, ...mail.networks],
    seedNetworks: seedJoinsMailNet ? [...base.seedNetworks, ...mail.networks] : base.seedNetworks,
    ...(mail.mailFrom !== undefined ? { mailFrom: mail.mailFrom } : {}),
  });
  if (input.spec.provider === "none") {
    return withMail({
      provider: "none",
      dbName,
      roles,
      gatewayEnv: [],
      volumes: appDataVolumes,
      appNetworks: [ctx.traefikNetwork],
      seedNetworks: [],
    });
  }
  if (input.spec.provider === "sqlite") {
    const target = input.connectionEnv?.DATABASE_URL ?? "DATABASE_URL";
    return withMail({
      provider: "sqlite",
      dbName,
      roles,
      gatewayEnv: [`${target}=${sqliteDatabaseUrl(input.spec.path, input.spec.file)}`],
      volumes: [
        `${sqliteVolumeName(input.slug, input.prId)}:${input.spec.path}`,
        ...appDataVolumes,
      ],
      appNetworks: [ctx.traefikNetwork],
      // Seed needs no postgres data; traefik is the network that always exists.
      seedNetworks: [ctx.traefikNetwork],
    });
  }
  const postgres = ctx.postgres;
  if (!postgres) {
    throw new Error(`postgres plan requested for ${dbName} without postgres config`);
  }
  if (dbName == null) {
    throw new Error("postgres plan requested without a database name");
  }
  return withMail({
    provider: "postgres",
    dbName,
    roles,
    gatewayEnv: [...pgConnectionEnv(postgres.pg, dbName, input.connectionEnv, roles)],
    volumes: appDataVolumes,
    appNetworks: [ctx.traefikNetwork, postgres.network],
    seedNetworks: [postgres.network],
  });
}
