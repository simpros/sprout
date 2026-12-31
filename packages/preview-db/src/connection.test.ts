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
      `user:${SECRET}@host:5432/db`,
      `postgres:admin:${SECRET}@host:5432/db`,
      `postgres:/admin:${SECRET}@host/db`,
      `postgres://admin:s3/${SECRET}@host:abc/db`,
      `postgres://admin:s3?${SECRET}@host:abc/db`,
      `postgres://admin:s3#${SECRET}@host:abc/db`,
      `postgres://admin:pass@${SECRET}@host:abc/db`,
      `postgres://admin:${SECRET}@word@host:abc/db`,
      `postgres://admin:p@ss@${SECRET}@host:abc/db`,
      `postgres://host:abc/db?password=super ${SECRET}`,
      `postgres:///admin:${SECRET}@host/db`,
      `host=x user=postgres password=${SECRET}`,
      `host=x user=postgres password='super ${SECRET}'`,
      `host=x user=postgres password=${SECRET}#part`,
      `host=x user=postgres password = super ${SECRET}`,
      `host=x user=postgres password=my ${SECRET} pass=word`,
      `user:my ${SECRET}@host:abc/db`,
      `postgres:admin:my ${SECRET}@host:abc/db`,
      `postgres://admin:${SECRET}`,
      `postgres://admin:pa55/${SECRET}`,
      `postgres://admin:s3?${SECRET}`,
      `postgres://admin:s3#${SECRET}`,
      `postgres:admin:${SECRET}`,
      `Host=x;Password=${SECRET}`,
      `postgres://host:abc/db?foo=1;password=${SECRET}`,
      `postgres://host:abc/db?password=foo&${SECRET}`,
      `postgres://admin:${SECRET}@host:abc/db#password=${SECRET}`,
      `postgres://admin:${SECRET}@host:abc/db?foo=1#password=${SECRET}`,
      `host=x,password=${SECRET}`,
      `admin:p://${SECRET}@host:abc/db`,
      `user:${SECRET}@postgres://host:abc/db`,
      `host=h password=${SECRET}\\ host=${SECRET}2`,
    ];
    for (const badUrl of badUrls) {
      const err = thrownAdminError(badUrl);
      expect(err.message).not.toContain(SECRET);
      expect(err.message).toContain("***");
      expect((err as Error & { value: string }).value).not.toContain(SECRET);
      expect((err as Error & { value: string }).value).toContain("***");
    }
    const quoted = thrownAdminError("host=x user=postgres password='super secret'");
    expect(quoted.message).toBe("invalid adminUrl: host=x user=postgres password=***");
    expect((quoted as Error & { value: string }).value).toBe("host=x user=postgres password=***");
    const hash = thrownAdminError("host=x user=postgres password=secret#part");
    expect(hash.message).toBe("invalid adminUrl: host=x user=postgres password=***");
    expect((hash as Error & { value: string }).value).toBe("host=x user=postgres password=***");
    const spaced = thrownAdminError("host=x user=postgres password = super secret");
    expect(spaced.message).not.toContain("super");
    expect(spaced.message).not.toContain("secret");
    expect((spaced as Error & { value: string }).value).not.toContain("super");
    expect((spaced as Error & { value: string }).value).not.toContain("secret");
    expect(thrownAdminError(`admin:p://${SECRET}@host:abc/db`).message).toBe(
      "invalid adminUrl (missing host): admin:***@host:abc/db",
    );
    expect(thrownAdminError(`user:${SECRET}@postgres://host:abc/db`).message).toBe(
      "invalid adminUrl (missing host): user:***@postgres://host:abc/db",
    );
    expect(thrownAdminError(`host=h password=${SECRET}\\ host=${SECRET}2`).message).toBe(
      "invalid adminUrl: host=h password=***",
    );
  });

  test("keeps user, host and port visible while hiding the password", () => {
    const err = thrownAdminError(`postgres://admin:${SECRET}@db.internal:abc/postgres`);
    expect(err.message).toContain("postgres://admin:***@db.internal:abc/postgres");
    expect(
      redactAdminUrl(`postgres://admin:${SECRET}@db.internal:5432/postgres?password=${SECRET}`),
    ).toBe("postgres://admin:***@db.internal:5432/postgres?password=***");
  });

  test("redacts full keyword-form values including quotes and hash suffixes", () => {
    expect(redactAdminUrl("host=x user=postgres password='super secret'")).toBe(
      "host=x user=postgres password=***",
    );
    expect(redactAdminUrl("host=x user=postgres password=secret#part")).toBe(
      "host=x user=postgres password=***",
    );
    expect(redactAdminUrl("user:supersecret@host:5432/db")).toBe("user:***@host:5432/db");
    expect(redactAdminUrl("postgres:admin:supersecret@host:5432/db")).toBe(
      "postgres:***@host:5432/db",
    );
    expect(redactAdminUrl("postgres:/admin:supersecret@host/db")).toBe("postgres:***@host/db");
    expect(redactAdminUrl("host=x user=postgres password = super secret")).toBe(
      "host=x user=postgres password = ***",
    );
    expect(redactAdminUrl("host=x user=postgres password=my pass=word")).toBe(
      "host=x user=postgres password=***",
    );
    expect(redactAdminUrl("user:my secret@host:abc/db")).toBe("user:***@host:abc/db");
    expect(redactAdminUrl("postgres:admin:my secret@host:abc/db")).toBe("postgres:***@host:abc/db");
    expect(redactAdminUrl("postgres://admin:s3cr3t")).toBe("postgres://admin:***");
    expect(redactAdminUrl("host=x user=postgres password=sec&ret")).toBe(
      "host=x user=postgres password=***",
    );
    expect(redactAdminUrl("postgres://admin:s3/cret@host:abc/db")).toBe(
      "postgres://admin:***@host:abc/db",
    );
    expect(redactAdminUrl("postgres://admin:s3?cret@host:abc/db")).toBe(
      "postgres://admin:***@host:abc/db",
    );
    expect(redactAdminUrl("postgres://admin:s3#cret@host:abc/db")).toBe(
      "postgres://admin:***@host:abc/db",
    );
    expect(redactAdminUrl("postgres:///admin:secret@host/db")).toBe(
      "postgres:///admin:***@host/db",
    );
    expect(redactAdminUrl("postgres://admin:***@db:5432/p?password=***&foo=bar")).toBe(
      "postgres://admin:***@db:5432/p?password=***&foo=bar",
    );
    expect(redactAdminUrl("postgres://admin:pass@word@host:abc/db")).toBe(
      "postgres://admin:***@host:abc/db",
    );
    expect(redactAdminUrl("postgres://admin:p@ssword@host:abc/db")).toBe(
      "postgres://admin:***@host:abc/db",
    );
    expect(redactAdminUrl("postgres://admin:p@ss@word@host:abc/db")).toBe(
      "postgres://admin:***@host:abc/db",
    );
    expect(redactAdminUrl("postgres://host:abc/db?password=super secret")).toBe(
      "postgres://host:***",
    );
    expect(redactAdminUrl("postgres://admin:pa55/word")).toBe("postgres://admin:***");
    expect(redactAdminUrl("postgres://admin:s3?cret")).toBe("postgres://admin:***");
    expect(redactAdminUrl("postgres://admin:s3#cret")).toBe("postgres://admin:***");
    expect(redactAdminUrl("postgres://admin:123456")).toBe("postgres://admin:***");
    expect(redactAdminUrl("postgres:admin:secret")).toBe("postgres:***");
    expect(redactAdminUrl("Host=x;Password=secret")).toBe("Host=x;Password=***");
    expect(redactAdminUrl("postgres://admin:pw@host/db?foo=1;password=secret")).toBe(
      "postgres://admin:***@host/db?foo=1;password=***",
    );
    expect(redactAdminUrl("postgres://host:abc/db?foo=1;password=secret")).toBe(
      "postgres://host:***",
    );
    expect(redactAdminUrl("postgres://admin:pw@host/db?password=foo&s3cr3t-admin-pw")).toBe(
      "postgres://admin:***@host/db?password=***",
    );
    expect(redactAdminUrl("postgres://admin:pw@host:abc/db#password=secret")).toBe(
      "postgres://admin:***@host:abc/db#password=***",
    );
    expect(redactAdminUrl("postgres://admin:pw@host:abc/db?foo=1#password=secret")).toBe(
      "postgres://admin:***@host:abc/db?foo=1#password=***",
    );
    expect(redactAdminUrl("host=x,password=secret")).toBe("host=x,password=***");
    const numeric = thrownAdminError("postgres://admin:123456");
    expect(numeric.message).not.toContain("123456");
    expect(numeric.message).toContain("***");
    expect((numeric as Error & { value: string }).value).not.toContain("123456");
    expect((numeric as Error & { value: string }).value).toContain("***");
    const malformedQuery = thrownAdminError("postgres://host:abc/db?password=super secret");
    expect(malformedQuery.message).not.toContain("super");
    expect(malformedQuery.message).not.toContain("secret");
    expect((malformedQuery as Error & { value: string }).value).not.toContain("super");
    expect((malformedQuery as Error & { value: string }).value).not.toContain("secret");
  });
});
