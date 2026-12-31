import { describe, expect, test } from "bun:test";
import { parseAdminUrl } from "./connection.ts";
import { isWorktreeInputError, redactAdminUrl } from "./errors.ts";

const SECRET = "s3cr3t-admin-pw";

function thrownAdminError(adminUrl: string): Error & { code: string; value: string } {
  try {
    parseAdminUrl(adminUrl);
  } catch (err) {
    expect(isWorktreeInputError(err)).toBe(true);
    return err as Error & { code: string; value: string };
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

  test("redacts admin URLs to validated components", () => {
    expect(redactAdminUrl("postgres://admin:supersecret@host:5432/db?password=x")).toBe(
      "postgres://admin:***@host:5432",
    );
    expect(redactAdminUrl("postgres://db.internal/postgres")).toBe("postgres://db.internal");
    expect(redactAdminUrl("user:supersecret@host:5432/db")).toBe("postgres://user:***@host:5432");
    expect(redactAdminUrl("postgres://admin:pa55/word")).toBe("<redacted>");
    expect(redactAdminUrl("postgres://admin:123456")).toBe("<redacted>");
    expect(redactAdminUrl("host=x user=postgres password=secret")).toBe("<redacted>");
    expect(redactAdminUrl("postgres://admin:secret@host:abc/db")).toBe("<redacted>");
    expect(redactAdminUrl("postgres:///admin:secret@host/db")).toBe("postgres://");
    expect(redactAdminUrl("postgres://u:secret@host/db/password=secret")).toBe(
      "postgres://u:***@host",
    );
    const parseable = redactAdminUrl(`postgres://admin:***@host/db?password=***&${SECRET}`);
    expect(parseable).toBe("postgres://admin:***@host");
    expect(parseable).not.toContain(SECRET);
  });

  test("keeps user, host and port visible while hiding the password", () => {
    const err = thrownAdminError(`postgres://admin:${SECRET}@db.internal:0/postgres`);
    expect(err.code).toBe("invalid_admin_url");
    expect(err.message).toBe("invalid adminUrl port: postgres://admin:***@db.internal:0");
    expect(err.value).toBe("postgres://admin:***@db.internal:0");
    expect(
      redactAdminUrl(`postgres://admin:${SECRET}@db.internal:5432/postgres?password=${SECRET}`),
    ).toBe("postgres://admin:***@db.internal:5432");
  });

  test("never echoes secret material from malformed admin DSNs", () => {
    const adversarialUrls = [
      `admin:p://${SECRET}@host:abc/db`,
      `user:${SECRET}@postgres://host:abc/db`,
      `host=h password=*** host=${SECRET}2`,
      `host=h password=*** host=${SECRET}2\\`,
      `host=h password=${SECRET}\\ host=${SECRET}2`,
      "postgres://admin:pa55/word",
      "postgres://admin:s3?cret",
      "postgres://admin:s3#cret",
      "postgres://admin:123456",
      `postgres:admin:${SECRET}`,
      `Host=x;Password=${SECRET}`,
      `postgres://host:abc/db?foo=1;password=${SECRET}`,
      `postgres://admin:***@host:abc/db#password=${SECRET}`,
      `postgres://admin:***@host:abc/db?foo=1#password=${SECRET}`,
      `host=x,password=${SECRET}`,
      `postgres://admin:***@host/db?password=***&${SECRET}`,
      `postgres://u:***@host:abc/db/password=${SECRET}`,
      `postgres://u:***@host:abc/db:password=${SECRET}`,
      `PGPASSWORD=${SECRET}`,
      `host=x password='${SECRET}'word'`,
      `host=$& password='${SECRET}'${SECRET}'`,
    ];
    for (const badUrl of adversarialUrls) {
      expect(redactAdminUrl(badUrl)).not.toContain(SECRET);
      if (badUrl === `postgres://admin:***@host/db?password=***&${SECRET}`) {
        expect(parseAdminUrl(badUrl)).toEqual({ host: "host", port: 5432 });
        continue;
      }
      const err = thrownAdminError(badUrl);
      expect(err.code).toBe("invalid_admin_url");
      expect(err.message).not.toContain(SECRET);
      expect(err.value).not.toContain(SECRET);
    }
  });

  test("rejects keyword DSNs containing @ in passwords", () => {
    for (const badUrl of [
      `host=x user=postgres password=super@${SECRET}`,
      `host=x user=postgres password=p@ssword`,
      `Host=x;Password=super@${SECRET}`,
      `host=x,password=super@${SECRET}`,
      `PGPASSWORD=super@${SECRET}`,
      `postgres://host=x user=postgres password=super@${SECRET}`,
    ]) {
      expect(redactAdminUrl(badUrl)).toBe("<redacted>");
      const err = thrownAdminError(badUrl);
      expect(err.code).toBe("invalid_admin_url");
      expect(err.value).toBe("<redacted>");
      expect(err.message).toBe("invalid adminUrl: <redacted>");
    }
  });

  test("rejects malformed URI credentials with unencoded delimiters before @", () => {
    for (const badUrl of [
      "user:p@ss/word@host:abc/db",
      "postgres://admin:p@ss?word@host:abc/db",
      `postgres://admin:p@ss/word@host:${SECRET}`,
      `postgres://admin:p@ss#word@host:${SECRET}`,
    ]) {
      expect(redactAdminUrl(badUrl)).toBe("<redacted>");
      const err = thrownAdminError(badUrl);
      expect(err.code).toBe("invalid_admin_url");
      expect(err.value).toBe("<redacted>");
      expect(err.message).toBe("invalid adminUrl: <redacted>");
    }
  });

  test("fail-closed malformed inputs return the fixed placeholder", () => {
    for (const badUrl of [
      `host=x user=postgres password=${SECRET}`,
      `postgres://admin:${SECRET}@host:abc/db`,
      `postgres://admin:${SECRET}`,
      `Host=x;Password=${SECRET}`,
      `host=x,password=${SECRET}`,
      `PGPASSWORD=${SECRET}`,
    ]) {
      const err = thrownAdminError(badUrl);
      expect(err.code).toBe("invalid_admin_url");
      expect(err.value).toBe("<redacted>");
      expect(err.message).toBe("invalid adminUrl: <redacted>");
    }
  });
});
