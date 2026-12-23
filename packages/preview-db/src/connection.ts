import { throwWorktreeInputError } from "./errors.ts";

export function parseAdminUrl(adminUrl: string): { host: string; port: number } {
  let parsed: URL;
  try {
    parsed = new URL(adminUrl);
  } catch {
    throwWorktreeInputError(
      "invalid_admin_url",
      adminUrl,
      `invalid adminUrl: ${adminUrl}`,
    );
  }
  const host = parsed.hostname;
  if (!host) {
    throwWorktreeInputError(
      "invalid_admin_url",
      adminUrl,
      `invalid adminUrl (missing host): ${adminUrl}`,
    );
  }
  const port = parsed.port ? Number(parsed.port) : 5432;
  if (!Number.isInteger(port) || port <= 0) {
    throwWorktreeInputError(
      "invalid_admin_url",
      adminUrl,
      `invalid adminUrl port: ${adminUrl}`,
    );
  }
  return { host, port };
}

export function randomPassword(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Buffer.from(bytes).toString("base64url");
}

export function connectionUrl(opts: {
  objectName: string;
  password: string;
  host: string;
  port: number;
}): string {
  return (
    `postgres://${opts.objectName}:${encodeURIComponent(opts.password)}` +
    `@${opts.host}:${opts.port}/${opts.objectName}`
  );
}
