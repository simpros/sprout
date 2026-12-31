import { describe, expect, test } from "bun:test";
import { parseAdminUrl } from "./connection.ts";
import { isWorktreeInputError, redactAdminUrl } from "./errors.ts";

const SECRET = "s3cr3t-admin-pw";

function thrownAdminError(adminUrl: string): Error {
  try {
    parseAdminUrl(adminUrl);
  } catch (err) {
    expect(isWorktreeInputError(err)).toBe(true);
    return err as Error;
  }
  throw new Error("expected parseAdminUrl to throw");
}

describe("parseAdminUrl", () => {
  test("parses host and port", () => {
    expect(parseAdminUrl("postgres://admin:pw@db.internal:5433/postgres")).toEqual({
      host: "db.internal",
      port: 5433,
    });
    expect(parseAdminUrl("postgres://db.internal/postgres")).toEqual({
      host: "db.internal",
      port: 5432,
    });
  });

  test("redacts the password from every malformed DSN error", () => {
    const badUrls = [
      `postgres://admin:${SECRET}@host:abc/db`,
      `postgres://admin:${SECRET}@host:0/db`,
      `postgres://admin:${SECRET}@/db`,
      `not a url postgres://admin:${SECRET}@host/db`,
      `host=x password=${SECRET}`,
    ];
    for (const badUrl of badUrls) {
      const err = thrownAdminError(badUrl);
      expect(err.message).not.toContain(SECRET);
      expect(err.message).toContain("***");
      expect((err as Error & { value: string }).value).not.toContain(SECRET);
      expect((err as Error & { value: string }).value).toContain("***");
    }
  });

  test("keeps user, host and port visible while hiding the password", () => {
    const err = thrownAdminError(`postgres://admin:${SECRET}@db.internal:abc/postgres`);
    expect(err.message).toContain("postgres://admin:***@db.internal:abc/postgres");
    expect(
      redactAdminUrl(`postgres://admin:${SECRET}@db.internal:5432/postgres?password=${SECRET}`),
    ).toBe("postgres://admin:***@db.internal:5432/postgres?password=***");
  });
});
