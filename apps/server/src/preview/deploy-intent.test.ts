import { describe, expect, test } from "bun:test";
import { deployIntentFingerprint } from "./async-deploy.ts";
import type { ProvisionInput } from "./types.ts";

function baseInput(overrides: Partial<ProvisionInput> = {}): ProvisionInput {
  return {
    repo: "https://github.com/org/repo",
    prId: 42,
    slug: "myapp",
    hostname: "pr-42.myapp.preview.example.com",
    appImage: "ghcr.io/org/myapp:sha-1",
    health: { path: "/health", intervalMs: 2_000, timeoutMs: 120_000, expectStatus: 200 },
    seed: { image: "ghcr.io/org/myapp-seed:sha-1", env: ["FIXTURE=demo"], args: ["--reset"] },
    appEnv: ["B=2", "A=1"],
    services: [
      {
        name: "api",
        image: "ghcr.io/org/api:sha-1",
        hostname: "api-pr-42.myapp.preview.example.com",
        env: { B: "2", A: "1" },
        labels: { "com.example.b": "2", "com.example.a": "1" },
      },
    ],
    labels: { "com.example.b": "2", "com.example.a": "1" },
    plan: {
      provider: "postgres",
      dbName: "sprout_myapp_pr42",
      roles: "single",
      gatewayEnv: ["PGHOST=postgres"],
      volumes: [],
      appNetworks: ["sprout-traefik", "sprout-postgres"],
      seedNetworks: ["sprout-postgres"],
    },
    reseed: false,
    auth: { mode: "link" },
    governanceMs: { ttlMs: 7 * 24 * 3600_000, idleMs: null },
    ...overrides,
  };
}

describe("deployIntentFingerprint", () => {
  test("equal for the same intent with reordered app_env and governance", () => {
    const a = baseInput({ appEnv: ["B=2", "A=1"] });
    const b = baseInput({
      appEnv: ["A=1", "B=2"],
      governanceMs: { ttlMs: null, idleMs: 60_000 },
    });
    expect(deployIntentFingerprint(b)).toBe(deployIntentFingerprint(a));
  });

  test("equal for semantically equal absent and empty labels/services", () => {
    const a = baseInput({ labels: undefined, services: undefined });
    const b = baseInput({ labels: {}, services: [] });
    expect(deployIntentFingerprint(b)).toBe(deployIntentFingerprint(a));
  });

  const changes: Array<[string, Partial<ProvisionInput>]> = [
    ["appImage", { appImage: "ghcr.io/org/myapp:sha-2" }],
    ["app_env value", { appEnv: ["A=1", "B=3"] }],
    ["hostname", { hostname: "pr-42.alt.preview.example.com" }],
    ["slug", { slug: "other" }],
    ["seed image", { seed: { image: "ghcr.io/org/myapp-seed:sha-2", env: [], args: [] } }],
    [
      "services",
      {
        services: [
          {
            name: "api",
            image: "ghcr.io/org/api:sha-2",
            hostname: "api-pr-42.myapp.preview.example.com",
            env: { B: "2", A: "1" },
            labels: { "com.example.b": "2", "com.example.a": "1" },
          },
        ],
      },
    ],
    ["labels", { labels: { "com.example.a": "1", "com.example.b": "3" } }],
    ["reseed", { reseed: true }],
    ["auth mode", { auth: { mode: "basic" } }],
    ["traefikTls", { traefikTls: { entrypoints: "https", certResolver: "le" } }],
    [
      "traefikForwardAuth",
      { traefikForwardAuth: { middleware: "sso", address: "http://auth.example.com" } },
    ],
    ["plan provider", { plan: { ...baseInput().plan, provider: "sqlite" } }],
  ];

  for (const [label, override] of changes) {
    test(`different for changed ${label}`, () => {
      expect(deployIntentFingerprint(baseInput(override))).not.toBe(
        deployIntentFingerprint(baseInput()),
      );
    });
  }
});
