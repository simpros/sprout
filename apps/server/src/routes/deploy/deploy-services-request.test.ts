import { describe, expect, test } from "bun:test";
import { resolveLabelCollisions } from "../../libs/app-deployment/label-collisions.ts";
import {
  resolvePreviewLabelsRequest,
  resolveServicesRequest,
  resolveWildcardHostnameGate,
} from "./service.ts";

describe("resolveServicesRequest", () => {
  test("absent services stay absent", () => {
    expect(resolveServicesRequest({})).toEqual({
      ok: true,
      value: undefined,
    });
  });

  test("passes port and env through", () => {
    expect(
      resolveServicesRequest({
        services: [
          {
            name: "api",
            image: "img:1",
            port: 4001,
            env: { API_KEY: "secret" },
          },
        ],
      }),
    ).toEqual({
      ok: true,
      value: [
        {
          name: "api",
          image: "img:1",
          port: 4001,
          env: { API_KEY: "secret" },
        },
      ],
    });
  });

  test("empty env map is omitted", () => {
    expect(
      resolveServicesRequest({
        services: [{ name: "api", image: "img:1", env: {} }],
      }),
    ).toEqual({
      ok: true,
      value: [{ name: "api", image: "img:1" }],
    });
  });

  test("passes service labels through", () => {
    expect(
      resolveServicesRequest({
        services: [
          {
            name: "api",
            image: "img:1",
            labels: { "com.example.backup": "true" },
          },
        ],
      }),
    ).toEqual({
      ok: true,
      value: [
        {
          name: "api",
          image: "img:1",
          labels: { "com.example.backup": "true" },
        },
      ],
    });
  });

  test("accepts root and valid service paths", () => {
    for (const path of ["/", "/api", "/v1.2/_health-check"]) {
      expect(
        resolveServicesRequest({
          services: [{ name: "api", image: "img:1", path }],
        }),
      ).toEqual({
        ok: true,
        value: [{ name: "api", image: "img:1", path }],
      });
    }
  });

  test("trims padded service paths and omits whitespace-only paths", () => {
    expect(
      resolveServicesRequest({
        services: [{ name: "api", image: "img:1", path: " /api " }],
      }),
    ).toEqual({
      ok: true,
      value: [{ name: "api", image: "img:1", path: "/api" }],
    });
    expect(
      resolveServicesRequest({
        services: [{ name: "api", image: "img:1", path: "   " }],
      }),
    ).toEqual({
      ok: true,
      value: [{ name: "api", image: "img:1" }],
    });
  });

  test("empty service labels map is omitted", () => {
    expect(
      resolveServicesRequest({
        services: [{ name: "api", image: "img:1", labels: {} }],
      }),
    ).toEqual({
      ok: true,
      value: [{ name: "api", image: "img:1" }],
    });
  });

  test("rejects duplicate service names", () => {
    expect(
      resolveServicesRequest({
        services: [
          { name: "api", image: "img:1" },
          { name: "api", image: "img:2" },
        ],
      }),
    ).toEqual({ ok: false, error: "duplicate_service_name" });
  });
});

describe("resolvePreviewLabelsRequest", () => {
  test("absent labels stay absent", () => {
    expect(resolvePreviewLabelsRequest({})).toEqual({
      ok: true,
      value: undefined,
    });
  });

  test("passes preview labels through", () => {
    expect(
      resolvePreviewLabelsRequest({
        labels: { "com.example.backup": "true" },
      }),
    ).toEqual({
      ok: true,
      value: { "com.example.backup": "true" },
    });
  });

  test("empty preview labels map is omitted", () => {
    expect(resolvePreviewLabelsRequest({ labels: {} })).toEqual({
      ok: true,
      value: undefined,
    });
  });
});

describe("resolveLabelCollisions", () => {
  const policy = {};
  const hostname = "pr-42.myapp.preview.example.com";

  test("non-colliding labels pass", () => {
    expect(
      resolveLabelCollisions({
        slug: "myapp",
        prId: 42,
        hostname,
        labels: { "com.example.backup": "true" },
        services: [
          {
            name: "api",
            image: "img:1",
            hostname: "api-pr-42.myapp.preview.example.com",
            labels: {
              "traefik.http.routers.api-pr.middlewares": "my-sso@file",
            },
          },
        ],
        policy,
      }),
    ).toEqual({ ok: true });
  });

  test("rejects a gateway-owned app key quoting preview.labels", () => {
    expect(
      resolveLabelCollisions({
        slug: "myapp",
        prId: 42,
        hostname,
        labels: { "traefik.enable": "false" },
        services: undefined,
        policy,
      }),
    ).toEqual({
      ok: false,
      error: "reserved_preview_label",
      detail: "preview.labels.traefik.enable collides with a gateway label",
    });
  });

  test("rejects a gateway-owned service key quoting the service path", () => {
    expect(
      resolveLabelCollisions({
        slug: "myapp",
        prId: 42,
        hostname,
        labels: undefined,
        services: [
          {
            name: "api",
            image: "img:1",
            hostname: "api-pr-42.myapp.preview.example.com",
            labels: { "traefik.enable": "false" },
          },
        ],
        policy,
      }),
    ).toEqual({
      ok: false,
      error: "reserved_preview_label",
      detail: "preview.services[0].labels.traefik.enable collides with a gateway label",
    });
  });

  test("service-level labels on internal services never collide", () => {
    expect(
      resolveLabelCollisions({
        slug: "myapp",
        prId: 42,
        hostname,
        labels: undefined,
        services: [
          {
            name: "worker",
            image: "img:1",
            labels: { "traefik.enable": "true" },
          },
        ],
        policy,
      }),
    ).toEqual({ ok: true });
  });

  test("preview-level labels still collide via the routed app container", () => {
    expect(
      resolveLabelCollisions({
        slug: "myapp",
        prId: 42,
        hostname,
        labels: { "traefik.enable": "true" },
        services: [{ name: "worker", image: "img:1" }],
        policy,
      }),
    ).toEqual({
      ok: false,
      error: "reserved_preview_label",
      detail: "preview.labels.traefik.enable collides with a gateway label",
    });
  });

  test("tls policy widens the reserved set on both seams", () => {
    const tlsPolicy = {
      traefikTls: { entrypoints: "websecure", certResolver: "myresolver" },
    };
    const router = "sprout-myapp-pr-42";
    expect(
      resolveLabelCollisions({
        slug: "myapp",
        prId: 42,
        hostname,
        labels: { [`traefik.http.routers.${router}.tls`]: "false" },
        services: undefined,
        policy: tlsPolicy,
      }),
    ).toEqual({
      ok: false,
      error: "reserved_preview_label",
      detail: `preview.labels.traefik.http.routers.${router}.tls collides with a gateway label`,
    });
    expect(
      resolveLabelCollisions({
        slug: "myapp",
        prId: 42,
        hostname,
        labels: { [`traefik.http.routers.${router}.tls`]: "false" },
        services: undefined,
        policy,
      }),
    ).toEqual({ ok: true });
  });

  test("wildcard policy reserves the tls.domains keys", () => {
    const wildcardPolicy = {
      traefikTls: {
        entrypoints: "websecure",
        certResolver: "myresolver",
        wildcard: true,
      },
    };
    const router = "sprout-myapp-pr-42";
    expect(
      resolveLabelCollisions({
        slug: "myapp",
        prId: 42,
        hostname,
        labels: {
          [`traefik.http.routers.${router}.tls.domains[0].main`]: "*.evil.example.com",
        },
        services: undefined,
        policy: wildcardPolicy,
      }),
    ).toEqual({
      ok: false,
      error: "reserved_preview_label",
      detail: `preview.labels.traefik.http.routers.${router}.tls.domains[0].main collides with a gateway label`,
    });
    expect(
      resolveLabelCollisions({
        slug: "myapp",
        prId: 42,
        hostname,
        labels: {
          [`traefik.http.routers.${router}.tls.domains[0].main`]: "*.evil.example.com",
        },
        services: undefined,
        policy,
      }),
    ).toEqual({ ok: true });
  });
});

describe("resolveWildcardHostnameGate", () => {
  test("off passes everything", () => {
    expect(
      resolveWildcardHostnameGate({
        hostname: "localhost",
        services: [{ name: "api", image: "img:1", hostname: "x" }],
        wildcard: false,
      }),
    ).toEqual({ ok: true });
  });

  test("on passes multi-label app and service hostnames", () => {
    expect(
      resolveWildcardHostnameGate({
        hostname: "pr-42.a.previews.example.com",
        services: [{ name: "api", image: "img:1", hostname: "api-pr-42.a.previews.example.com" }],
        wildcard: true,
      }),
    ).toEqual({ ok: true });
  });

  test("on fails a short app hostname with a named error", () => {
    const result = resolveWildcardHostnameGate({
      hostname: "example.com",
      services: undefined,
      wildcard: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("invalid_wildcard_hostname");
      expect(result.detail).toContain("example.com");
    }
  });

  test("on fails a short service hostname with a named error", () => {
    const result = resolveWildcardHostnameGate({
      hostname: "pr-42.a.previews.example.com",
      services: [{ name: "api", image: "img:1", hostname: "localhost" }],
      wildcard: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("invalid_wildcard_hostname");
      expect(result.detail).toContain("localhost");
    }
  });
});
