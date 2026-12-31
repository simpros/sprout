import { describe, expect, test } from "bun:test";
import {
  isPreviewDbName,
  isReservedPreviewSlug,
  parsePreviewDbName,
  previewDbName,
} from "./preview-names.ts";

describe("preview database name grammar", () => {
  test("parses the canonical sprout_<slug>_pr<id> shape", () => {
    expect(previewDbName("widgets", 42)).toBe("sprout_widgets_pr42");
    expect(parsePreviewDbName("sprout_widgets_pr42")).toEqual({ slug: "widgets", prId: 42 });
    expect(isPreviewDbName("sprout_widgets_pr42")).toBe(true);
  });

  test("reserves tmp and wt slugs so managed namespaces stay disjoint", () => {
    expect(isReservedPreviewSlug("tmp")).toBe(true);
    expect(isReservedPreviewSlug("wt")).toBe(true);
    expect(isReservedPreviewSlug("widgets")).toBe(false);
    expect(parsePreviewDbName("sprout_tmp_pr1")).toBeNull();
    expect(parsePreviewDbName("sprout_wt_pr1")).toBeNull();
    expect(isPreviewDbName("sprout_tmp_pr1")).toBe(false);
    expect(isPreviewDbName("sprout_wt_pr1")).toBe(false);
  });

  test("rejects names outside the real grammar", () => {
    expect(parsePreviewDbName("sprout_tmp_fix_pr12")).toBeNull();
    expect(parsePreviewDbName("sprout_widgets_pr0")).toBeNull();
    expect(parsePreviewDbName("sprout_Widgets_pr42")).toBeNull();
    expect(parsePreviewDbName("sprout_widgets_extra_pr42")).toBeNull();
    expect(parsePreviewDbName("prev_widgets_pr42")).toBeNull();
  });
});
