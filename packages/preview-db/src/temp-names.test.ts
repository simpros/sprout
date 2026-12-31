import { describe, expect, test } from "bun:test";
import {
  assertManagedObjectName,
  generateTempKey,
  isPreviewObjectName,
  isTempObjectName,
  normalizeTempKey,
  tempObjectName,
} from "./temp-names.ts";

describe("temp db names", () => {
  test("normalizes keys with the worktree grammar", () => {
    expect(normalizeTempKey("My Temp DB!!")).toBe("my-temp-db");
    expect(normalizeTempKey("---x---")).toBe("x");
    expect(normalizeTempKey("!!!")).toBeNull();
    expect(normalizeTempKey(`a-${"b".repeat(60)}`)!.length).toBeLessThanOrEqual(40);
  });

  test("maps keys to sprout_tmp_ objects", () => {
    expect(tempObjectName("my-temp-db")).toBe("sprout_tmp_my_temp_db");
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
    expect(isTempObjectName("sprout_tmp_foo_pr12")).toBe(true);
    expect(isTempObjectName("sprout_tmp_pr1")).toBe(true);
  });

  test("preview guard shares the reserved-slug grammar", () => {
    expect(isPreviewObjectName("sprout_widgets_pr1")).toBe(true);
    expect(isPreviewObjectName("sprout_wt_pr1")).toBe(false);
    expect(isPreviewObjectName("sprout_tmp_pr1")).toBe(false);
    expect(isPreviewObjectName("sprout_tmp_fix_pr12")).toBe(false);
  });

  test("managed guard accepts temp and worktree objects only", () => {
    expect(() => assertManagedObjectName("sprout_tmp_abc")).not.toThrow();
    expect(() => assertManagedObjectName("sprout_wt_abc")).not.toThrow();
    expect(() => assertManagedObjectName("postgres")).toThrow(/unmanaged/);
    expect(() => assertManagedObjectName("sprout_app_pr1")).toThrow(/unmanaged/);
    expect(() => assertManagedObjectName("sprout_widgets_pr1")).toThrow(/unmanaged/);
    expect(() => assertManagedObjectName("sprout_tmp_")).toThrow(/unmanaged/);
  });
});
