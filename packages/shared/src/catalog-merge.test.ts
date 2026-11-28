import { describe, expect, it } from "vitest";
import { mergeCatalogEntries } from "./catalog-merge.js";

describe("mergeCatalogEntries", () => {
  it("keeps the builtin entry when ids collide", () => {
    const merged = mergeCatalogEntries(
      [{ id: "a", source: "builtin" }],
      [
        { id: "a", source: "remote" },
        { id: "b", source: "remote" },
      ],
    );
    expect(merged).toEqual([
      { id: "a", source: "builtin" },
      { id: "b", source: "remote" },
    ]);
  });
});
