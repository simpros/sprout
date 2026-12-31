import { describe, expect, test } from "bun:test";
import { readEden } from "./eden.ts";

describe("readEden failure messages", () => {
  test("includes HTTP status and problem code from JSON body", () => {
    const result = readEden({
      data: null,
      error: {
        value: {
          type: "health_timeout",
          code: "health_timeout",
          title: "Internal Server Error",
          status: 500,
        },
      },
      status: 500,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(500);
    expect(result.message).toBe("500 health_timeout");
  });

  test("includes problem detail and keeps extension members on the body", () => {
    const result = readEden({
      data: null,
      error: {
        value: {
          type: "invalid_expires",
          code: "invalid_expires",
          title: "Unprocessable Content",
          status: 422,
          detail: "--expires must be like 30m, 12h, 7d, or an ISO date",
          reason: "expired",
        },
      },
      status: 422,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toBe(
      "422 invalid_expires: --expires must be like 30m, 12h, 7d, or an ISO date",
    );
    expect(result.body).toMatchObject({ code: "invalid_expires", reason: "expired" });
  });

  test("renders Elysia ValidationError problem detail", () => {
    const result = readEden({
      data: null,
      error: {
        value: {
          type: "validation",
          code: "validation",
          title: "Validation Error",
          status: 422,
          on: "body",
          property: "/pr_id",
          detail: "must be integer",
        },
      },
      status: 422,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(422);
    expect(result.message).toBe("422 validation: must be integer");
    expect(result.body).toMatchObject({ type: "validation", property: "/pr_id" });
  });

  test("falls back to title without code", () => {
    const result = readEden({
      data: null,
      error: { value: { title: "Service Unavailable" } },
      status: 503,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toBe("503 Service Unavailable");
  });

  test("includes HTTP status and raw body when error shape is missing", () => {
    const result = readEden({
      data: null,
      error: { value: "<html>error code: 524</html>" },
      status: 524,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("524");
    expect(result.message).toContain("error code: 524");
  });
});
