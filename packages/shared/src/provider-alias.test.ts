import { describe, expect, it } from "vitest";
import { providerAlias } from "./provider-alias.js";

describe("providerAlias", () => {
  it("matches a display name to its compact spelling", () => {
    expect(providerAlias("Open AI")).toBe(providerAlias("openai"));
    expect(providerAlias("Open AI")).not.toBe(providerAlias("anthropic"));
  });
});
