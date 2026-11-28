import { describe, expect, it } from "vitest";
import { pathInside } from "./path-containment.js";

describe("pathInside", () => {
  it("accepts the root and a child, and rejects a prefix sibling", () => {
    expect(pathInside("/work/app", "/work/app")).toBe(true);
    expect(pathInside("/work/app", "/work/app/src/a.ts")).toBe(true);
    expect(pathInside("/work/app", "/work/app-other/a.ts")).toBe(false);
    expect(pathInside("/work/app", "/work/other")).toBe(false);
  });
});
