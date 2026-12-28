import { describe, expect, test } from "bun:test";
import { parseServicePath } from "@sprout/preview-env";
import {
  mergePreviewLabels,
  reservedKeyCollision,
  traefikLabelKeys,
  traefikLabels,
  wildcardDomains,
  wildcardSuffix,
} from "./labels.ts";

describe("traefikLabels", () => {
  test("sets enable, Host rule, and loadbalancer port without TLS by default", () => {
    expect(
      traefikLabels({
        routerName: "sprout-myapp-pr-42",
        hostname: "pr-42.myapp.preview.example.com",
        port: 3000,
      }),
    ).toEqual({
      "traefik.enable": "true",
      "traefik.http.routers.sprout-myapp-pr-42.rule": "Host(`pr-42.myapp.preview.example.com`)",
      "traefik.http.services.sprout-myapp-pr-42.loadbalancer.server.port": "3000",
    });
  });

  test("emits tls + entrypoints when TLS policy is set", () => {
    expect(
      traefikLabels({
        routerName: "sprout-app-pr-1",
        hostname: "pr-1.example.com",
        port: 8080,
        tls: { entrypoints: "https" },
      }),
    ).toMatchObject({
      "traefik.http.routers.sprout-app-pr-1.tls": "true",
      "traefik.http.routers.sprout-app-pr-1.entrypoints": "https",
    });
  });

  test("emits certresolver when included in TLS policy", () => {
    expect(
      traefikLabels({
        routerName: "sprout-app-pr-1",
        hostname: "pr-1.example.com",
        port: 8080,
        tls: { entrypoints: "https", certResolver: "myresolver" },
      })[`traefik.http.routers.sprout-app-pr-1.tls.certresolver`],
    ).toBe("myresolver");
  });

  test("omits certresolver when TLS policy has none", () => {
    const labels = traefikLabels({
      routerName: "sprout-app-pr-1",
      hostname: "pr-1.example.com",
      port: 8080,
      tls: { entrypoints: "websecure" },
    });
    expect(labels).not.toHaveProperty("traefik.http.routers.sprout-app-pr-1.tls.certresolver");
    expect(labels["traefik.http.routers.sprout-app-pr-1.tls"]).toBe("true");
    expect(labels["traefik.http.routers.sprout-app-pr-1.entrypoints"]).toBe("websecure");
  });

  test("emits middleware attachment and forwardAuth definition when set", () => {
    expect(
      traefikLabels({
        routerName: "sprout-app-pr-1",
        hostname: "pr-1.example.com",
        port: 8080,
        forwardAuth: {
          middleware: "voidauth",
          address: "https://auth.example.com/api/authz/forward-auth",
        },
      }),
    ).toMatchObject({
      "traefik.http.routers.sprout-app-pr-1.middlewares": "voidauth",
      "traefik.http.middlewares.voidauth.forwardauth.address":
        "https://auth.example.com/api/authz/forward-auth",
      "traefik.http.middlewares.voidauth.forwardauth.trustForwardHeader": "true",
      "traefik.http.middlewares.voidauth.forwardauth.authResponseHeaders":
        "Remote-User,Remote-Email,Remote-Groups",
    });
  });

  test("omits middleware labels when forwardAuth is unset", () => {
    const labels = traefikLabels({
      routerName: "sprout-app-pr-1",
      hostname: "pr-1.example.com",
      port: 8080,
    });
    expect(labels).not.toHaveProperty("traefik.http.routers.sprout-app-pr-1.middlewares");
    expect(Object.keys(labels).some((k) => k.includes(".middlewares."))).toBe(false);
  });

  test("combines Host and PathPrefix when pathPrefix is set", () => {
    expect(
      traefikLabels({
        routerName: "sprout-myapp-pr-42-svc-admin",
        hostname: "pr-42.myapp.preview.example.com",
        port: 3000,
        pathPrefix: "/admin",
      })[`traefik.http.routers.sprout-myapp-pr-42-svc-admin.rule`],
    ).toBe("Host(`pr-42.myapp.preview.example.com`) && PathPrefix(`/admin`)");
  });

  test("parsed service path builds a two-matcher rule", () => {
    const parsed = parseServicePath("/api/v1");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const rule = traefikLabels({
      routerName: "sprout-myapp-pr-42-svc-api",
      hostname: "pr-42.myapp.preview.example.com",
      port: 4000,
      pathPrefix: parsed.value,
    })[`traefik.http.routers.sprout-myapp-pr-42-svc-api.rule`];
    expect(rule).toBe("Host(`pr-42.myapp.preview.example.com`) && PathPrefix(`/api/v1`)");
    expect(rule.split(" && ")).toHaveLength(2);
  });

  test("mode off emits no tls.domains key", () => {
    const tls = { entrypoints: "https", certResolver: "letsencrypt" };
    const labels = traefikLabels({
      routerName: "sprout-app-pr-1",
      hostname: "pr-1.a.previews.example.com",
      port: 8080,
      tls,
    });
    expect(Object.keys(labels).filter((key) => key.includes("tls.domains"))).toEqual([]);
    expect(traefikLabelKeys({ routerName: "sprout-app-pr-1", tls }).sort()).toEqual(
      Object.keys(labels).sort(),
    );
  });

  test("mode on emits main/sans for the suffix", () => {
    const labels = traefikLabels({
      routerName: "sprout-app-pr-42",
      hostname: "pr-42.a.previews.example.com",
      port: 8080,
      tls: {
        entrypoints: "https",
        certResolver: "letsencrypt",
        wildcard: true,
      },
    });
    expect(labels["traefik.http.routers.sprout-app-pr-42.tls.domains[0].main"]).toBe(
      "*.a.previews.example.com",
    );
    expect(labels["traefik.http.routers.sprout-app-pr-42.tls.domains[0].sans"]).toBe(
      "a.previews.example.com",
    );
  });

  test("suffix derivation matches the bootstrap shape", () => {
    expect(wildcardSuffix("pr-42.a.previews.example.com")).toBe("a.previews.example.com");
    expect(wildcardDomains("pr-42.a.previews.example.com")).toEqual({
      main: "*.a.previews.example.com",
      sans: "a.previews.example.com",
    });
  });

  test("short hostname throws instead of emitting a broken wildcard", () => {
    for (const hostname of ["localhost", "example.com"]) {
      expect(() =>
        traefikLabels({
          routerName: "sprout-app-pr-1",
          hostname,
          port: 8080,
          tls: {
            entrypoints: "https",
            certResolver: "letsencrypt",
            wildcard: true,
          },
        }),
      ).toThrow(hostname);
    }
  });
});

describe("mergePreviewLabels", () => {
  const gateway = traefikLabels({
    routerName: "sprout-myapp-pr-42",
    hostname: "pr-42.myapp.preview.example.com",
    port: 3000,
  });

  test("returns the gateway set byte-identical when no adopter labels", () => {
    expect(mergePreviewLabels(gateway, undefined)).toEqual(gateway);
    expect(mergePreviewLabels(gateway, undefined, undefined)).toEqual(gateway);
  });

  test("passes non-colliding traefik and non-traefik keys verbatim", () => {
    expect(
      mergePreviewLabels(gateway, {
        "traefik.docker.network": "traefik",
        "traefik.http.routers.api-pr.middlewares": "my-sso@file",
        "com.example.backup": "true",
      }),
    ).toEqual({
      ...gateway,
      "traefik.docker.network": "traefik",
      "traefik.http.routers.api-pr.middlewares": "my-sso@file",
      "com.example.backup": "true",
    });
  });

  test("per-service value wins over the preview level for the same key", () => {
    expect(
      mergePreviewLabels(
        {},
        { "com.example.team": "preview", "com.example.backup": "true" },
        { labels: { "com.example.team": "service" }, index: 1 },
      ),
    ).toEqual({
      "com.example.team": "service",
      "com.example.backup": "true",
    });
  });

  test("internal services (empty gateway set) receive every label", () => {
    expect(
      mergePreviewLabels(
        {},
        { "traefik.docker.network": "traefik" },
        { labels: { "com.example.backup": "true" }, index: 0 },
      ),
    ).toEqual({
      "traefik.docker.network": "traefik",
      "com.example.backup": "true",
    });
  });
});

describe("reservedKeyCollision", () => {
  const gateway = traefikLabels({
    routerName: "sprout-myapp-pr-42",
    hostname: "pr-42.myapp.preview.example.com",
    port: 3000,
  });

  test("reports a gateway-owned key with the preview manifest path", () => {
    expect(
      reservedKeyCollision(Object.keys(gateway), {
        "traefik.enable": "false",
      }),
    ).toEqual({ manifestPath: "preview.labels.traefik.enable" });
  });

  test("derives the reserved set from emission, not a hard-coded list", () => {
    const withTls = traefikLabels({
      routerName: "sprout-myapp-pr-42",
      hostname: "pr-42.myapp.preview.example.com",
      port: 3000,
      tls: { entrypoints: "websecure", certResolver: "myresolver" },
      forwardAuth: {
        middleware: "voidauth",
        address: "https://auth.example.com/api/authz/forward-auth",
      },
    });
    for (const key of Object.keys(withTls)) {
      expect(reservedKeyCollision(Object.keys(withTls), { [key]: "x" })).toEqual({
        manifestPath: `preview.labels.${key}`,
      });
    }
    expect(Object.keys(withTls).length).toBeGreaterThan(Object.keys(gateway).length);
  });

  test("quotes the service manifest path when the service level collides", () => {
    const svcGateway = traefikLabels({
      routerName: "sprout-myapp-pr-42-svc-api",
      hostname: "api-pr-42.myapp.preview.example.com",
      port: 4000,
    });
    const rule = "traefik.http.routers.sprout-myapp-pr-42-svc-api.rule";
    expect(
      reservedKeyCollision(
        Object.keys(svcGateway),
        { "com.example.backup": "true" },
        { labels: { [rule]: "Host(`evil`)" }, index: 0 },
      ),
    ).toEqual({ manifestPath: `preview.services[0].labels.${rule}` });
  });

  test("returns null when nothing collides", () => {
    expect(
      reservedKeyCollision(Object.keys(gateway), {
        "com.example.backup": "true",
      }),
    ).toBeNull();
    expect(reservedKeyCollision(Object.keys(gateway), undefined)).toBeNull();
  });
});

describe("preview access gates", () => {
  test("basic emits an htpasswd middleware without touching the base keys", () => {
    const base = traefikLabels({
      routerName: "sprout-myapp-pr-42",
      hostname: "pr-42.myapp.preview.example.com",
      port: 3000,
    });
    const gated = traefikLabels({
      routerName: "sprout-myapp-pr-42",
      hostname: "pr-42.myapp.preview.example.com",
      port: 3000,
      basicAuth: {
        middleware: "sprout-myapp-pr-42-auth",
        users: "sprout:$2y$hash",
      },
    });
    for (const [key, value] of Object.entries(base)) {
      if (key.endsWith(".middlewares")) continue;
      expect(gated[key]).toBe(value);
    }
    expect(gated["traefik.http.routers.sprout-myapp-pr-42.middlewares"]).toBe(
      "sprout-myapp-pr-42-auth",
    );
    expect(gated["traefik.http.middlewares.sprout-myapp-pr-42-auth.basicauth.users"]).toBe(
      "sprout:$2y$hash",
    );
  });

  test("link emits a forwardAuth with no identity headers for the app", () => {
    const gated = traefikLabels({
      routerName: "sprout-myapp-pr-42",
      hostname: "pr-42.myapp.preview.example.com",
      port: 3000,
      previewForwardAuth: {
        middleware: "sprout-myapp-pr-42-auth",
        address: "http://gateway:7331/v1/internal/preview-auth",
      },
    });
    expect(gated["traefik.http.middlewares.sprout-myapp-pr-42-auth.forwardauth.address"]).toBe(
      "http://gateway:7331/v1/internal/preview-auth",
    );
    expect(Object.keys(gated).some((key) => key.includes("authResponseHeaders"))).toBe(false);
  });

  test("global SSO and preview gate chain on one router", () => {
    const gated = traefikLabels({
      routerName: "sprout-myapp-pr-42",
      hostname: "pr-42.myapp.preview.example.com",
      port: 3000,
      forwardAuth: {
        middleware: "voidauth",
        address: "https://auth.example.com/api/authz/forward-auth",
      },
      basicAuth: {
        middleware: "sprout-myapp-pr-42-auth",
        users: "sprout:$2y$hash",
      },
    });
    expect(gated["traefik.http.routers.sprout-myapp-pr-42.middlewares"]).toBe(
      "voidauth,sprout-myapp-pr-42-auth",
    );
  });
});
