import { timingSafeEqual } from "node:crypto";
import { Elysia, HTTPError, NotFound, problem } from "elysia";
import type { DashboardConfig } from "../../env.ts";
import type { StateDb } from "../../libs/db/client.ts";
import * as dashboardService from "./service.ts";

export type DashboardDeps = {
  db: StateDb;
  dashboard: DashboardConfig;
  mailboxUrl?: string;
  extraGitlabHosts?: ReadonlySet<string>;
};

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function parseBasicCredentials(header: string | null): {
  user: string;
  password: string;
} | null {
  if (!header) return null;
  const match = /^Basic\s+(\S+)\s*$/i.exec(header);
  if (!match?.[1]) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(match[1], "base64").toString("utf8");
  } catch {
    return null;
  }
  const sep = decoded.indexOf(":");
  if (sep < 0) return null;
  return { user: decoded.slice(0, sep), password: decoded.slice(sep + 1) };
}

function isDashboardAuthorized(
  request: Request,
  dashboard: Pick<DashboardConfig, "user" | "password">,
): boolean {
  const creds = parseBasicCredentials(request.headers.get("authorization"));
  if (!creds) return false;
  return safeEqual(creds.user, dashboard.user) && safeEqual(creds.password, dashboard.password);
}

function requestHostname(request: Request): string {
  const header = request.headers.get("host") ?? "";
  const raw =
    header !== ""
      ? header
      : (() => {
          try {
            return new URL(request.url).hostname;
          } catch {
            return "";
          }
        })();
  return raw.split(",")[0]?.split(":")[0]?.trim().toLowerCase() ?? "";
}

function dashboardHostAllowed(request: Request, host: string | undefined): boolean {
  if (!host) return true;
  return requestHostname(request) === host.toLowerCase();
}

class DashboardUnauthorized extends HTTPError.id("unauthorized", 401) {
  override readonly headers = { "www-authenticate": 'Basic realm="sprout-dashboard"' };
}

export function dashboardRoutes(deps: DashboardDeps) {
  const { db, dashboard } = deps;
  return new Elysia().get("/dashboard", async ({ request }) => {
    if (!dashboardHostAllowed(request, dashboard.host)) {
      return new NotFound();
    }
    if (!isDashboardAuthorized(request, dashboard)) {
      return new DashboardUnauthorized();
    }
    let rows: dashboardService.DashboardRow[];
    try {
      rows = await dashboardService.listDashboardRows(db, {
        mailboxUrl: deps.mailboxUrl,
        extraGitlabHosts: deps.extraGitlabHosts,
      });
    } catch {
      return problem(500, { type: "dashboard_failed", code: "dashboard_failed" });
    }
    return new Response(dashboardService.renderDashboard(rows), {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  });
}
