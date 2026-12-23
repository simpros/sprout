import { describe, expect, test } from "bun:test";
import {
  assertManagedObjectName,
  assertTempObjectName,
  generateTempKey,
  isTempObjectName,
  normalizeTempKey,
  tempKeyFromObjectName,
  tempObjectName,
} from "./temp-names.ts";

describe("temp db names", () => {
  test("normalizes keys with the worktree grammar", () => {
    expect(normalizeTempKey("My Temp DB!!")).toBe("my-temp-db");
    expect(normalizeTempKey("---x---")).toBe("x");
    expect(normalizeTempKey("!!!")).toBeNull();
    expect(normalizeTempKey(`a-${"b".repeat(60)}`)!.length).toBeLessThanOrEqual(40);
  });

  test("maps keys to sprout_tmp_ objects and back", () => {
    expect(tempObjectName("my-temp-db")).toBe("sprout_tmp_my_temp_db");
    expect(tempKeyFromObjectName("sprout_tmp_my_temp_db")).toBe("my-temp-db");
    expect(tempKeyFromObjectName("sprout_wt_my_temp_db")).toBeNull();
  });

  test("generates short random tmp keys", () => {
    const a = generateTempKey();
    const b = generateTempKey();
    expect(a).toMatch(/^tmp-[0-9a-f]{8}$/);
    expect(a).not.toBe(b);
  });

  test("temp guard accepts only temp objects", () => {
    expect(isTempObjectName("sprout_tmp_abc")).toBe(true);
    expect(isTempObjectName("sprout_tmp_tmp_1234")).toBe(true);
    expect(isTempObjectName("sprout_wt_abc")).toBe(false);
    expect(isTempObjectName("sprout_tmp_")).toBe(false);
    expect(isTempObjectName("postgres")).toBe(false);
    expect(isTempObjectName("sprout_tmp_foo_pr12")).toBe(false);
    expect(() => assertTempObjectName("sprout_tmp_abc")).not.toThrow();
    expect(() => assertTempObjectName("sprout_wt_abc")).toThrow(/non-temp/);
  });

  test("managed guard accepts temp and worktree objects only", () => {
    expect(() =>
      assertManagedObjectName("sprout_tmp_abc"),
    ).not.toThrow();
    expect(() =>
      assertManagedObjectName("sprout_wt_abc"),
    ).not.toThrow();
    expect(() => assertManagedObjectName("postgres")).toThrow(/unmanaged/);
    expect(() => assertManagedObjectName("sprout_app_pr1")).toThrow(/unmanaged/);
    expect(() => assertManagedObjectName("sprout_widgets_pr1")).toThrow(
      /unmanaged/,
    );
    expect(() => assertManagedObjectName("sprout_tmp_")).toThrow(/unmanaged/);
  });
});
