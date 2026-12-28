import { afterEach, describe, expect, test } from "bun:test";
import {
  configSummary,
  isPostgresConfigured,
  loadConfig,
  MAIL_ENV_KEYS,
  mailNotConfiguredDetail,
  missingPostgresEnv,
  OPTIONAL_ENV_DEFAULTS,
  POSTGRES_REQUIRED_ENV,
  postgresNotConfiguredDetail,
  parseExtraGitlabHosts,
  parseGatewayCap,
  parseGatewayDurationMs,
  parseOtlpHeaders,
  previewAuthNotConfiguredDetail,
  REQUIRED_ENV,
} from "./config.ts";
import { testConfig } from "./config.fixtures.ts";
import { formatOtlpDestination } from "./telemetry/destination.ts";

const TEST_POSTGRES_VALUES: Record<(typeof POSTGRES_REQUIRED_ENV)[number], string> = {
  SPROUT_PREVIEW_POSTGRES_URL: "postgres://admin:sekrit@localhost:5432/postgres",
  SPROUT_PG_HOST: "postgres",
  SPROUT_PG_USER: "sprout_preview",
  SPROUT_PG_PASSWORD: "preview-secret",
  SPROUT_POSTGRES_NETWORK: "postgres",
};

const TEST_REQUIRED_VALUES: Record<(typeof REQUIRED_ENV)[number], string> = {
  SPROUT_TRAEFIK_NETWORK: "traefik",
};

function setRequiredEnv(): void {
  for (const key of REQUIRED_ENV) {
    process.env[key] = TEST_REQUIRED_VALUES[key];
  }
  for (const key of POSTGRES_REQUIRED_ENV) {
    process.env[key] = TEST_POSTGRES_VALUES[key];
  }
  process.env.SPROUT_GITHUB_TOKEN = "gh-token";
  process.env.SPROUT_GITLAB_TOKEN = "gl-token";
  process.env.SPROUT_REGISTRY_USER = "puller";
  process.env.SPROUT_REGISTRY_PASSWORD = "registry-secret";
}

function clearGatewayEnv(): void {
  for (const key of REQUIRED_ENV) {
    delete process.env[key];
  }
  for (const key of POSTGRES_REQUIRED_ENV) {
    delete process.env[key];
  }
  for (const key of MAIL_ENV_KEYS) {
    delete process.env[key];
  }
  delete process.env.SPROUT_GITHUB_TOKEN;
  delete process.env.SPROUT_GITLAB_TOKEN;
  delete process.env.SPROUT_FORGE_HOSTS;
  delete process.env.SPROUT_REGISTRY_USER;
  delete process.env.SPROUT_REGISTRY_PASSWORD;
  delete process.env.SPROUT_REGISTRY_AUTHS_JSON;
  delete process.env.SPROUT_REGISTRY_URL;
  for (const key of Object.keys(OPTIONAL_ENV_DEFAULTS)) {
    delete process.env[key];
  }
  delete process.env.SPROUT_ADMIN_TOKEN;
  delete process.env.SPROUT_DASHBOARD_ENABLED;
  delete process.env.SPROUT_DASHBOARD_HOST;
  delete process.env.SPROUT_DASHBOARD_AUTH;
  delete process.env.SPROUT_DASHBOARD_USER;
  delete process.env.SPROUT_DASHBOARD_PASSWORD;
  delete process.env.SPROUT_TRAEFIK_ENTRYPOINTS;
  delete process.env.SPROUT_TRAEFIK_CERTRESOLVER;
  delete process.env.SPROUT_TRAEFIK_WILDCARD_TLS;
  delete process.env.SPROUT_TRAEFIK_MIDDLEWARES;
  delete process.env.SPROUT_FORWARDAUTH_ADDRESS;
  delete process.env.SPROUT_PREVIEW_AUTH_SECRET;
  delete process.env.SPROUT_PREVIEW_AUTH_ADDRESS;
  delete process.env.SPROUT_TELEMETRY_ENDPOINT;
  delete process.env.SPROUT_TELEMETRY_AUTH;
  delete process.env.SPROUT_OTLP_ENDPOINT;
  delete process.env.SPROUT_OTLP_HEADERS;
  delete process.env.DO_NOT_TRACK;
  delete process.env.SPROUT_PREVIEW_TTL;
  delete process.env.SPROUT_PREVIEW_IDLE_TEARDOWN;
  delete process.env.SPROUT_MAX_PREVIEWS_PER_REPO;
  delete process.env.SPROUT_MAX_PREVIEWS;
  delete process.env.SPROUT_PREVIEW_MAX_DB_CONNECTIONS;
  delete process.env.SPROUT_POSTGRES_MAX_CONNECTIONS;
}

afterEach(() => {
  clearGatewayEnv();
});

describe("parseExtraGitlabHosts", () => {
  test("parses host=gitlab pairs into a set", () => {
    expect(parseExtraGitlabHosts("git.example.com=gitlab,gl.corp=gitlab")).toEqual(
      new Set(["git.example.com", "gl.corp"]),
    );
  });

  test("rejects unknown forge kinds", () => {
    expect(() => parseExtraGitlabHosts("git.example.com=bitbucket")).toThrow(
      "Invalid SPROUT_FORGE_HOSTS",
    );
  });

  test("rejects custom host mapped to github", () => {
    expect(() => parseExtraGitlabHosts("gh.example.com=github")).toThrow("expected host=gitlab");
  });

  test("rejects remapping built-in GitHub hosts", () => {
    expect(() => parseExtraGitlabHosts("github.com=gitlab")).toThrow("built-in GitHub host");
    expect(() => parseExtraGitlabHosts("www.github.com=gitlab")).toThrow("built-in GitHub host");
  });
});

describe("loadConfig", () => {
  test("fails fast when required vars are missing", () => {
    clearGatewayEnv();
    expect(() => loadConfig()).toThrow(
      `Missing required environment variables: ${REQUIRED_ENV.join(", ")}`,
    );
  });

  test("boots without Postgres env for sqlite-only gateways", () => {
    clearGatewayEnv();
    process.env.SPROUT_TRAEFIK_NETWORK = "traefik";
    const config = loadConfig();
    expect(config.traefikNetwork).toBe("traefik");
    expect(config.postgres).toBeUndefined();
    expect(isPostgresConfigured(config.postgres)).toBe(false);
    expect(missingPostgresEnv(config.postgres)).toEqual([...POSTGRES_REQUIRED_ENV]);
    expect(postgresNotConfiguredDetail(config.postgres, "https://github.com/org/repo")).toContain(
      "https://github.com/org/repo",
    );
    expect(postgresNotConfiguredDetail(config.postgres, "https://github.com/org/repo")).toContain(
      "SPROUT_PREVIEW_POSTGRES_URL",
    );
  });

  test("reports Postgres configured when all provider vars are set", () => {
    setRequiredEnv();
    const config = loadConfig();
    expect(isPostgresConfigured(config.postgres)).toBe(true);
    expect(missingPostgresEnv(config.postgres)).toEqual([]);
  });

  test("loads per-forge tokens without a gateway-wide forge switch", () => {
    setRequiredEnv();
    const config = loadConfig();
    expect(config.githubToken).toBe("gh-token");
    expect(config.gitlabToken).toBe("gl-token");
  });

  test("applies defaults for optional vars", () => {
    setRequiredEnv();
    const config = loadConfig();
    expect(config.postgres).toEqual({
      url: "postgres://admin:sekrit@localhost:5432/postgres",
      host: "postgres",
      port: OPTIONAL_ENV_DEFAULTS.SPROUT_PG_PORT,
      user: "sprout_preview",
      password: "preview-secret",
      network: "postgres",
    });
    expect(config.ttlHours).toBe(OPTIONAL_ENV_DEFAULTS.SPROUT_TTL_HOURS);
    expect(config.sweepCron).toBe(OPTIONAL_ENV_DEFAULTS.SPROUT_SWEEP_CRON);
    expect(config.previewPortDefault).toBe(OPTIONAL_ENV_DEFAULTS.SPROUT_PREVIEW_PORT_DEFAULT);
    expect(config.seedTimeout).toBe(OPTIONAL_ENV_DEFAULTS.SPROUT_SEED_TIMEOUT);
    expect(config.port).toBe(OPTIONAL_ENV_DEFAULTS.SPROUT_PORT);
    expect(config.traefikTls).toBeUndefined();
    expect(config.traefikForwardAuth).toBeUndefined();
  });

  test("loads Traefik TLS policy when entrypoints are set", () => {
    setRequiredEnv();
    process.env.SPROUT_TRAEFIK_ENTRYPOINTS = "https";
    process.env.SPROUT_TRAEFIK_CERTRESOLVER = "letsencrypt";
    const config = loadConfig();
    expect(config.traefikTls).toEqual({
      entrypoints: "https",
      certResolver: "letsencrypt",
    });
  });

  test("ignores certresolver when entrypoints are empty", () => {
    setRequiredEnv();
    process.env.SPROUT_TRAEFIK_CERTRESOLVER = "letsencrypt";
    const config = loadConfig();
    expect(config.traefikTls).toBeUndefined();
  });

  test("omits certResolver when only entrypoints are set", () => {
    setRequiredEnv();
    process.env.SPROUT_TRAEFIK_ENTRYPOINTS = "https";
    const config = loadConfig();
    expect(config.traefikTls).toEqual({ entrypoints: "https" });
  });

  test("wildcard flag on without certresolver fails boot naming the key", () => {
    setRequiredEnv();
    process.env.SPROUT_TRAEFIK_ENTRYPOINTS = "https";
    process.env.SPROUT_TRAEFIK_WILDCARD_TLS = "true";
    expect(() => loadConfig()).toThrow("SPROUT_TRAEFIK_CERTRESOLVER");
  });

  test("wildcard flag on with certresolver loads and widens the summary", () => {
    setRequiredEnv();
    process.env.SPROUT_TRAEFIK_ENTRYPOINTS = "https";
    process.env.SPROUT_TRAEFIK_CERTRESOLVER = "letsencrypt";
    process.env.SPROUT_TRAEFIK_WILDCARD_TLS = "true";
    const config = loadConfig();
    expect(config.traefikTls).toEqual({
      entrypoints: "https",
      certResolver: "letsencrypt",
      wildcard: true,
    });
    expect(configSummary(config).traefikTls).toBe("https (certresolver=letsencrypt, wildcard)");
  });

  test("wildcard flag off keeps the existing summary line", () => {
    setRequiredEnv();
    process.env.SPROUT_TRAEFIK_ENTRYPOINTS = "https";
    process.env.SPROUT_TRAEFIK_CERTRESOLVER = "letsencrypt";
    const config = loadConfig();
    expect(config.traefikTls).toEqual({
      entrypoints: "https",
      certResolver: "letsencrypt",
    });
    expect(configSummary(config).traefikTls).toBe("https (certresolver=letsencrypt)");
  });

  test("wildcard flag rejects non-boolean values", () => {
    setRequiredEnv();
    process.env.SPROUT_TRAEFIK_ENTRYPOINTS = "https";
    process.env.SPROUT_TRAEFIK_CERTRESOLVER = "letsencrypt";
    process.env.SPROUT_TRAEFIK_WILDCARD_TLS = "sometimes";
    expect(() => loadConfig()).toThrow("SPROUT_TRAEFIK_WILDCARD_TLS");
  });

  test("wildcard flag without entrypoints fails boot naming entrypoints", () => {
    setRequiredEnv();
    process.env.SPROUT_TRAEFIK_CERTRESOLVER = "letsencrypt";
    process.env.SPROUT_TRAEFIK_WILDCARD_TLS = "true";
    expect(() => loadConfig()).toThrow("SPROUT_TRAEFIK_ENTRYPOINTS");
  });

  test("loads Traefik forwardAuth policy when both middleware name and address are set", () => {
    setRequiredEnv();
    process.env.SPROUT_TRAEFIK_MIDDLEWARES = "voidauth";
    process.env.SPROUT_FORWARDAUTH_ADDRESS = "https://auth.example.com/api/authz/forward-auth";
    const config = loadConfig();
    expect(config.traefikForwardAuth).toEqual({
      middleware: "voidauth",
      address: "https://auth.example.com/api/authz/forward-auth",
    });
  });

  test("fails when only middleware name is set", () => {
    setRequiredEnv();
    process.env.SPROUT_TRAEFIK_MIDDLEWARES = "voidauth";
    expect(() => loadConfig()).toThrow(
      "SPROUT_TRAEFIK_MIDDLEWARES and SPROUT_FORWARDAUTH_ADDRESS must both be set",
    );
  });

  test("fails when only forwardAuth address is set", () => {
    setRequiredEnv();
    process.env.SPROUT_FORWARDAUTH_ADDRESS = "https://auth.example.com/api/authz/forward-auth";
    expect(() => loadConfig()).toThrow(
      "SPROUT_TRAEFIK_MIDDLEWARES and SPROUT_FORWARDAUTH_ADDRESS must both be set",
    );
  });

  test("rejects comma-separated middleware names", () => {
    setRequiredEnv();
    process.env.SPROUT_TRAEFIK_MIDDLEWARES = "voidauth,extra";
    process.env.SPROUT_FORWARDAUTH_ADDRESS = "https://auth.example.com/api/authz/forward-auth";
    expect(() => loadConfig()).toThrow(
      "SPROUT_TRAEFIK_MIDDLEWARES must be a single Traefik middleware name (no commas)",
    );
  });

  test("rejects trailing-comma middleware name", () => {
    setRequiredEnv();
    process.env.SPROUT_TRAEFIK_MIDDLEWARES = "voidauth,";
    process.env.SPROUT_FORWARDAUTH_ADDRESS = "https://auth.example.com/api/authz/forward-auth";
    expect(() => loadConfig()).toThrow(
      "SPROUT_TRAEFIK_MIDDLEWARES must be a single Traefik middleware name (no commas)",
    );
  });

  test("parses SPROUT_FORGE_HOSTS", () => {
    setRequiredEnv();
    process.env.SPROUT_FORGE_HOSTS = "git.example.com=gitlab";
    const config = loadConfig();
    expect(config.extraGitlabHosts).toEqual(new Set(["git.example.com"]));
  });

  test("rejects non-numeric optional env vars", () => {
    setRequiredEnv();
    process.env.SPROUT_PORT = "7331x";
    expect(() => loadConfig()).toThrow("Invalid SPROUT_PORT: must be a positive integer");
  });

  test("rejects whitespace-only required env vars", () => {
    setRequiredEnv();
    process.env.SPROUT_TRAEFIK_NETWORK = "   ";
    expect(() => loadConfig()).toThrow(
      "Missing required environment variables: SPROUT_TRAEFIK_NETWORK",
    );
  });

  test("accepts a custom sweep cron expression", () => {
    setRequiredEnv();
    process.env.SPROUT_SWEEP_CRON = "0 * * * *";
    expect(loadConfig().sweepCron).toBe("0 * * * *");
  });

  test("rejects an invalid sweep cron expression", () => {
    setRequiredEnv();
    process.env.SPROUT_SWEEP_CRON = "not-a-cron";
    expect(() => loadConfig()).toThrow("Invalid SPROUT_SWEEP_CRON");
  });

  test("fails boot on partial Postgres config instead of limping", () => {
    setRequiredEnv();
    process.env.SPROUT_PREVIEW_POSTGRES_URL = "   ";
    expect(() => loadConfig()).toThrow(
      "Incomplete Postgres configuration: missing SPROUT_PREVIEW_POSTGRES_URL",
    );
  });

  test("treats blank Postgres vars as unconfigured when all are blank", () => {
    clearGatewayEnv();
    process.env.SPROUT_TRAEFIK_NETWORK = "traefik";
    process.env.SPROUT_PREVIEW_POSTGRES_URL = "   ";
    const config = loadConfig();
    expect(config.postgres).toBeUndefined();
    expect(isPostgresConfigured(config.postgres)).toBe(false);
  });

  test("normalizes legacy registry pair into registryPullAuth.fallback", () => {
    setRequiredEnv();
    const config = loadConfig();
    expect(config.registryPullAuth.byHost.size).toBe(0);
    expect(config.registryPullAuth.fallback).toEqual({
      username: "puller",
      password: "registry-secret",
    });
  });

  test("allows empty registry user/password for anonymous pulls", () => {
    setRequiredEnv();
    delete process.env.SPROUT_REGISTRY_USER;
    delete process.env.SPROUT_REGISTRY_PASSWORD;
    const config = loadConfig();
    expect(config.registryPullAuth.byHost.size).toBe(0);
    expect(config.registryPullAuth.fallback).toBeUndefined();
  });

  test("rejects password without registry user", () => {
    setRequiredEnv();
    delete process.env.SPROUT_REGISTRY_USER;
    process.env.SPROUT_REGISTRY_PASSWORD = "only-password";
    expect(() => loadConfig()).toThrow(
      "SPROUT_REGISTRY_PASSWORD is set but SPROUT_REGISTRY_USER is empty",
    );
  });

  test("loads SPROUT_REGISTRY_AUTHS_JSON into registryPullAuth.byHost", () => {
    setRequiredEnv();
    process.env.SPROUT_REGISTRY_AUTHS_JSON = JSON.stringify({
      "ghcr.io": { username: "gh", password: "gh-tok" },
      "registry.gitlab.com": { username: "gl", password: "gl-tok" },
    });
    const config = loadConfig();
    expect(config.registryPullAuth.byHost.get("ghcr.io")).toEqual({
      username: "gh",
      password: "gh-tok",
    });
    expect(config.registryPullAuth.byHost.get("registry.gitlab.com")).toEqual({
      username: "gl",
      password: "gl-tok",
    });
    expect(config.registryPullAuth.fallback).toEqual({
      username: "puller",
      password: "registry-secret",
    });
  });

  test("fails fast on malformed SPROUT_REGISTRY_AUTHS_JSON", () => {
    setRequiredEnv();
    process.env.SPROUT_REGISTRY_AUTHS_JSON = "{not-json";
    expect(() => loadConfig()).toThrow("Invalid SPROUT_REGISTRY_AUTHS_JSON");
  });

  test("ignores stale SPROUT_REGISTRY_URL (host is in app_image)", () => {
    setRequiredEnv();
    process.env.SPROUT_REGISTRY_URL = "stale.example.com";
    expect(() => loadConfig()).not.toThrow();
  });

  test("allows empty forge tokens at boot", () => {
    setRequiredEnv();
    delete process.env.SPROUT_GITHUB_TOKEN;
    delete process.env.SPROUT_GITLAB_TOKEN;
    const config = loadConfig();
    expect(config.githubToken).toBe("");
    expect(config.gitlabToken).toBe("");
  });

  test("configSummary marks unset forge tokens", () => {
    const summary = configSummary(
      testConfig({
        postgres: {
          url: "postgres://admin@localhost:5432/postgres",
          host: "postgres",
          port: 5432,
          user: "sprout_preview",
          password: "x",
          network: "postgres",
        },
      }),
    );
    expect(summary.githubToken).toBe("[unset]");
    expect(summary.gitlabToken).toBe("[unset]");
  });

  test("configSummary redacts secrets", () => {
    const summary = configSummary(
      testConfig({
        postgres: {
          url: "postgres://admin:sekrit@localhost:5432/postgres",
          host: "postgres",
          port: 5432,
          user: "sprout_preview",
          password: "preview-secret",
          network: "postgres",
        },
        registryPullAuth: {
          byHost: new Map([["ghcr.io", { username: "gh", password: "secret" }]]),
          fallback: { username: "puller", password: "registry-secret" },
        },
        githubToken: "gh",
        gitlabToken: "gl",
        extraGitlabHosts: new Set(["git.example.com"]),
        traefikTls: { entrypoints: "https", certResolver: "letsencrypt" },
        traefikForwardAuth: {
          middleware: "voidauth",
          address: "https://auth.example.com/forward",
        },
        dashboard: {
          enabled: true,
          host: "dashboard.internal",
          user: "op",
          password: "pw",
        },
      }),
    );

    expect(String(summary.previewPostgresUrl)).not.toContain("sekrit");
    expect(summary.previewPgPassword).toBe("[set]");
    expect(summary.registryPullAuthHosts).toBe(1);
    expect(summary.registryPullAuthFallback).toBe("[set]");
    expect(summary.githubToken).toBe("[set]");
    expect(summary.gitlabToken).toBe("[set]");
    expect(summary.extraGitlabHosts).toBe(1);
    expect(summary.traefikTls).toBe("https (certresolver=letsencrypt)");
    expect(summary.traefikForwardAuth).toBe("voidauth → https://auth.example.com/forward");
    expect(summary.dashboardEnabled).toBe("true");
    expect(summary.dashboardHost).toBe("dashboard.internal");
    expect(summary.dashboardUser).toBe("[set]");
  });

  test("configSummary marks anonymous registry auth", () => {
    const summary = configSummary(
      testConfig({
        postgres: {
          url: "postgres://admin@localhost:5432/postgres",
          host: "postgres",
          port: 5432,
          user: "sprout_preview",
          password: "x",
          network: "postgres",
        },
      }),
    );
    expect(summary.registryPullAuthHosts).toBe(0);
    expect(summary.registryPullAuthFallback).toBe("[unset]");
    expect(summary.traefikTls).toBe("[unset]");
    expect(summary.traefikForwardAuth).toBe("[unset]");
  });

  test("mail unset means no mail config and no injected env", () => {
    clearGatewayEnv();
    process.env.SPROUT_TRAEFIK_NETWORK = "traefik";
    const config = loadConfig();
    expect(config.mail).toBeUndefined();
    expect(mailNotConfiguredDetail("https://github.com/org/repo")).toContain("mail");
  });

  test("mail port or domain alone count as intent and fail naming the host", () => {
    clearGatewayEnv();
    process.env.SPROUT_TRAEFIK_NETWORK = "traefik";
    process.env.SPROUT_MAIL_PORT = "1025";
    expect(() => loadConfig()).toThrow("Incomplete mail configuration: missing SPROUT_MAIL_HOST");
    delete process.env.SPROUT_MAIL_PORT;
    process.env.SPROUT_MAIL_FROM_DOMAIN = "preview.invalid";
    expect(() => loadConfig()).toThrow("Incomplete mail configuration: missing SPROUT_MAIL_HOST");
  });

  test("mail intent without host fails fast naming the host", () => {
    clearGatewayEnv();
    process.env.SPROUT_TRAEFIK_NETWORK = "traefik";
    process.env.SPROUT_MAIL_USER = "u";
    expect(() => loadConfig()).toThrow("Incomplete mail configuration: missing SPROUT_MAIL_HOST");
  });

  test("mail custom from-domain alone counts as intent and fails naming the host", () => {
    clearGatewayEnv();
    process.env.SPROUT_TRAEFIK_NETWORK = "traefik";
    process.env.SPROUT_MAIL_FROM_DOMAIN = "example.test";
    expect(() => loadConfig()).toThrow("Incomplete mail configuration: missing SPROUT_MAIL_HOST");
  });

  test("mail host alone parses with port/secure defaults and no credentials", () => {
    clearGatewayEnv();
    process.env.SPROUT_TRAEFIK_NETWORK = "traefik";
    process.env.SPROUT_MAIL_HOST = "mailpit";
    const config = loadConfig();
    expect(config.mail).toEqual({
      host: "mailpit",
      port: 1025,
      secure: false,
      fromDomain: "preview.invalid",
    });
    expect(config.mail).toBeDefined();
  });

  test("mail complete group parses explicit values", () => {
    clearGatewayEnv();
    process.env.SPROUT_TRAEFIK_NETWORK = "traefik";
    process.env.SPROUT_MAIL_HOST = "mailpit";
    process.env.SPROUT_MAIL_PORT = "1026";
    process.env.SPROUT_MAIL_USER = "u";
    process.env.SPROUT_MAIL_PASSWORD = "p";
    process.env.SPROUT_MAIL_SECURE = "true";
    process.env.SPROUT_MAIL_NETWORK = "mailnet";
    process.env.SPROUT_MAIL_UI_URL = "https://mail.example.com";
    process.env.SPROUT_MAIL_FROM_DOMAIN = "example.test";
    const config = loadConfig();
    expect(config.mail).toEqual({
      host: "mailpit",
      port: 1026,
      user: "u",
      password: "p",
      secure: true,
      network: "mailnet",
      uiUrl: "https://mail.example.com",
      fromDomain: "example.test",
    });
  });

  test("mail rejects invalid port and secure values", () => {
    clearGatewayEnv();
    process.env.SPROUT_TRAEFIK_NETWORK = "traefik";
    process.env.SPROUT_MAIL_HOST = "mailpit";
    process.env.SPROUT_MAIL_PORT = "not-a-port";
    expect(() => loadConfig()).toThrow("Invalid SPROUT_MAIL_PORT");
    process.env.SPROUT_MAIL_PORT = "1025";
    process.env.SPROUT_MAIL_SECURE = "maybe";
    expect(() => loadConfig()).toThrow("Invalid SPROUT_MAIL_SECURE");
  });
});

describe("preview governance env", () => {
  test("gateway durations accept off and reject garbage", () => {
    expect(parseGatewayDurationMs("SPROUT_PREVIEW_TTL", undefined)).toBeNull();
    expect(parseGatewayDurationMs("SPROUT_PREVIEW_TTL", "off")).toBeNull();
    expect(parseGatewayDurationMs("SPROUT_PREVIEW_TTL", "7d")).toBe(7 * 24 * 60 * 60 * 1000);
    expect(parseGatewayDurationMs("SPROUT_PREVIEW_TTL", "2h")).toBe(2 * 60 * 60 * 1000);
    expect(() => parseGatewayDurationMs("SPROUT_PREVIEW_TTL", "forever")).toThrow(
      "Invalid SPROUT_PREVIEW_TTL",
    );
  });

  test("gateway caps accept off and reject garbage", () => {
    expect(parseGatewayCap("SPROUT_MAX_PREVIEWS", undefined)).toBeNull();
    expect(parseGatewayCap("SPROUT_MAX_PREVIEWS", "off")).toBeNull();
    expect(parseGatewayCap("SPROUT_MAX_PREVIEWS", "10")).toBe(10);
    expect(() => parseGatewayCap("SPROUT_MAX_PREVIEWS", "0")).toThrow(
      "Invalid SPROUT_MAX_PREVIEWS",
    );
  });

  test("legacy bound derives once from SPROUT_TTL_HOURS", () => {
    setRequiredEnv();
    const config = loadConfig();
    expect(config.ttlHours).toBe(OPTIONAL_ENV_DEFAULTS.SPROUT_TTL_HOURS);
    expect(config.legacyTtlMs).toBe(OPTIONAL_ENV_DEFAULTS.SPROUT_TTL_HOURS * 3600_000);
    expect(config.governance).toEqual({
      previewTtlMs: null,
      previewIdleMs: null,
      maxPreviewsPerRepo: null,
      maxPreviews: null,
      connectionBudget: null,
    });
  });

  test("governance env loads parsed bounds", () => {
    setRequiredEnv();
    process.env.SPROUT_PREVIEW_TTL = "7d";
    process.env.SPROUT_PREVIEW_IDLE_TEARDOWN = "2h";
    process.env.SPROUT_MAX_PREVIEWS_PER_REPO = "3";
    process.env.SPROUT_MAX_PREVIEWS = "10";
    process.env.SPROUT_PREVIEW_MAX_DB_CONNECTIONS = "12";
    process.env.SPROUT_POSTGRES_MAX_CONNECTIONS = "100";
    const config = loadConfig();
    expect(config.governance).toEqual({
      previewTtlMs: 7 * 86400_000,
      previewIdleMs: 2 * 3600_000,
      maxPreviewsPerRepo: 3,
      maxPreviews: 10,
      connectionBudget: { perPreview: 12, ceiling: 100 },
    });
  });

  test("half-configured connection budget fails boot naming the missing key", () => {
    setRequiredEnv();
    process.env.SPROUT_PREVIEW_MAX_DB_CONNECTIONS = "12";
    expect(() => loadConfig()).toThrow(
      "Incomplete preview connection budget: missing SPROUT_POSTGRES_MAX_CONNECTIONS",
    );
    delete process.env.SPROUT_PREVIEW_MAX_DB_CONNECTIONS;
    process.env.SPROUT_POSTGRES_MAX_CONNECTIONS = "100";
    expect(() => loadConfig()).toThrow(
      "Incomplete preview connection budget: missing SPROUT_PREVIEW_MAX_DB_CONNECTIONS",
    );
  });
});

describe("preview auth capability", () => {
  test("absent group leaves link unavailable", () => {
    clearGatewayEnv();
    process.env.SPROUT_TRAEFIK_NETWORK = "traefik";
    const config = loadConfig();
    expect(config.previewAuth).toBeUndefined();
  });

  test("full group loads secret and in-network address", () => {
    clearGatewayEnv();
    process.env.SPROUT_TRAEFIK_NETWORK = "traefik";
    process.env.SPROUT_PREVIEW_AUTH_SECRET = "sekrit";
    process.env.SPROUT_PREVIEW_AUTH_ADDRESS = "http://gateway:7331/v1/internal/preview-auth";
    const config = loadConfig();
    expect(config.previewAuth).toEqual({
      secret: "sekrit",
      address: "http://gateway:7331/v1/internal/preview-auth",
    });
  });

  test("partial group fails boot naming the missing key", () => {
    clearGatewayEnv();
    process.env.SPROUT_TRAEFIK_NETWORK = "traefik";
    process.env.SPROUT_PREVIEW_AUTH_SECRET = "sekrit";
    expect(() => loadConfig()).toThrow(
      "Incomplete preview auth configuration: missing SPROUT_PREVIEW_AUTH_ADDRESS",
    );
    delete process.env.SPROUT_PREVIEW_AUTH_SECRET;
    process.env.SPROUT_PREVIEW_AUTH_ADDRESS = "http://gateway:7331/v1/internal/preview-auth";
    expect(() => loadConfig()).toThrow(
      "Incomplete preview auth configuration: missing SPROUT_PREVIEW_AUTH_SECRET",
    );
  });

  test("link on an unconfigured gateway names the missing key", () => {
    expect(previewAuthNotConfiguredDetail("https://github.com/org/repo")).toContain(
      "SPROUT_PREVIEW_AUTH_SECRET",
    );
  });
});

describe("telemetry config", () => {
  test.each([
    ["on", true],
    ["off", false],
    ["1", true],
    ["0", false],
    ["true", true],
    ["false", false],
    ["yes", true],
    ["no", false],
    ["ON", true],
    ["", true],
  ])("SPROUT_TELEMETRY=%p parses to %p", (raw, enabled) => {
    setRequiredEnv();
    if (raw === "") delete process.env.SPROUT_TELEMETRY;
    else process.env.SPROUT_TELEMETRY = raw;
    const config = loadConfig();
    if (enabled) {
      expect(config.telemetry).toEqual({
        enabled: true,
        endpoint: "",
        auth: "",
      });
    } else {
      expect(config.telemetry).toEqual({
        enabled: false,
        reason: "SPROUT_TELEMETRY",
      });
    }
  });

  test("defaults to on with no destination", () => {
    setRequiredEnv();
    const config = loadConfig();
    expect(config.telemetry).toEqual({ enabled: true, endpoint: "", auth: "" });
    expect(configSummary(config).telemetryAuth).toBe("[empty]");
  });

  test("DO_NOT_TRACK=1 disables and names the switch", () => {
    setRequiredEnv();
    process.env.DO_NOT_TRACK = "1";
    const config = loadConfig();
    expect(config.telemetry).toEqual({
      enabled: false,
      reason: "DO_NOT_TRACK",
    });
  });

  test("SPROUT_TELEMETRY=off names its own switch", () => {
    setRequiredEnv();
    process.env.SPROUT_TELEMETRY = "off";
    const config = loadConfig();
    expect(config.telemetry).toEqual({
      enabled: false,
      reason: "SPROUT_TELEMETRY",
    });
  });

  test("both switches together report SPROUT_TELEMETRY", () => {
    setRequiredEnv();
    process.env.SPROUT_TELEMETRY = "off";
    process.env.DO_NOT_TRACK = "1";
    expect(loadConfig().telemetry).toEqual({
      enabled: false,
      reason: "SPROUT_TELEMETRY",
    });
  });

  test("invalid token fails boot with the exact error", () => {
    setRequiredEnv();
    process.env.SPROUT_TELEMETRY = "sometimes";
    expect(() => loadConfig()).toThrow(
      "Invalid SPROUT_TELEMETRY: must be a boolean (on/off, true/false, 1/0, yes/no)",
    );
  });

  test("endpoint without auth fails boot naming the missing one", () => {
    setRequiredEnv();
    process.env.SPROUT_TELEMETRY_ENDPOINT = "https://telemetry.example.com/api/o/s/_json";
    expect(() => loadConfig()).toThrow(
      "SPROUT_TELEMETRY_ENDPOINT and SPROUT_TELEMETRY_AUTH must both be set (or both empty)",
    );
    expect(() => loadConfig()).toThrow("SPROUT_TELEMETRY_AUTH");
  });

  test("auth without endpoint fails boot naming the missing one", () => {
    setRequiredEnv();
    process.env.SPROUT_TELEMETRY_AUTH = "Basic secret";
    expect(() => loadConfig()).toThrow(
      "SPROUT_TELEMETRY_ENDPOINT and SPROUT_TELEMETRY_AUTH must both be set (or both empty)",
    );
    expect(() => loadConfig()).toThrow("SPROUT_TELEMETRY_ENDPOINT");
  });

  test("destination pair resolves and never prints the credential", () => {
    setRequiredEnv();
    process.env.SPROUT_TELEMETRY_ENDPOINT = "https://telemetry.example.com/api/o/s/_json";
    process.env.SPROUT_TELEMETRY_AUTH = "Basic secret";
    const config = loadConfig();
    expect(config.telemetry).toEqual({
      enabled: true,
      endpoint: "https://telemetry.example.com/api/o/s/_json",
      auth: "Basic secret",
    });
    const summary = configSummary(config);
    expect(summary.telemetryAuth).toBe("[set]");
    expect(JSON.stringify(summary)).not.toContain("secret");
  });
});

describe("otlp config", () => {
  test("parses Authorization with base64 padding byte-identical", () => {
    const headers = parseOtlpHeaders(
      "Authorization=Basic cm9vdEBleGFtcGxlLmNvbTpDb21wbGV4cGFzcyMxMjM=,stream-name=default",
    );
    expect(headers).toEqual({
      Authorization: "Basic cm9vdEBleGFtcGxlLmNvbTpDb21wbGV4cGFzcyMxMjM=",
      "stream-name": "default",
    });
    expect(headers["Authorization"]).toBe("Basic cm9vdEBleGFtcGxlLmNvbTpDb21wbGV4cGFzcyMxMjM=");
  });

  test("rejects entry without = and empty name", () => {
    expect(() => parseOtlpHeaders("nopadding")).toThrow("nopadding");
    expect(() => parseOtlpHeaders("=value")).toThrow("=value");
  });

  test("non-absolute endpoint fails boot naming the variable", () => {
    setRequiredEnv();
    process.env.SPROUT_OTLP_ENDPOINT = "not-a-url";
    expect(() => loadConfig()).toThrow("SPROUT_OTLP_ENDPOINT");
    process.env.SPROUT_OTLP_ENDPOINT = "ftp://example.com/v1/traces";
    expect(() => loadConfig()).toThrow("SPROUT_OTLP_ENDPOINT");
  });

  test("no endpoint means off with empty headers summary", () => {
    setRequiredEnv();
    const config = loadConfig();
    expect(config.otlp).toEqual({ endpoint: "", headers: {} });
    expect(formatOtlpDestination("")).toBe("off");
  });

  test("headers without an endpoint fail boot instead of silently dropping", () => {
    setRequiredEnv();
    process.env.SPROUT_OTLP_HEADERS = "Authorization=Basic c2VjcmV0";
    expect(() => loadConfig()).toThrow("SPROUT_OTLP_HEADERS");
  });

  test("endpoint set yields host/path summary and [set] headers, never the value", () => {
    setRequiredEnv();
    process.env.SPROUT_OTLP_ENDPOINT = "https://collector.example.com:4318/v1/traces";
    process.env.SPROUT_OTLP_HEADERS = "Authorization=Basic c2VjcmV0,stream-name=default";
    const config = loadConfig();
    const summary = configSummary(config);
    expect(summary.traces).toBe("collector.example.com:4318/v1/traces");
    expect(summary.otlpHeaders).toBe("[set]");
    expect(JSON.stringify(summary)).not.toContain("c2VjcmV0");
    delete process.env.SPROUT_OTLP_HEADERS;
    const bare = loadConfig();
    expect(configSummary(bare).otlpHeaders).toBe("[empty]");
  });
});
