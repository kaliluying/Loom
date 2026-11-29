import { describe, expect, it } from "vitest";
import {
  isMissingToolResultPlaceholder,
  toolSearchActivatedNames,
} from "./tool-search-markers.js";

describe("tool search markers", () => {
  it("prefers canonical added names, then activated, then the legacy list", () => {
    expect(
      toolSearchActivatedNames({ addedToolNames: ["Read"], activated: ["Write"] }, ["Grep"]),
    ).toEqual(["Read"]);
    expect(toolSearchActivatedNames({ activated: ["Write", "Write"] })).toEqual(["Write"]);
    expect(toolSearchActivatedNames(undefined, ["Grep", ""])).toEqual(["Grep"]);
  });

  it("recognizes only the exact missing-result placeholder", () => {
    expect(
      isMissingToolResultPlaceholder([
        { type: "text", text: "[no tool result recorded]" },
      ]),
    ).toBe(true);
    expect(isMissingToolResultPlaceholder([{ type: "text", text: "done" }])).toBe(false);
  });
});
