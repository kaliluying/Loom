import { describe, expect, it } from "vitest";
import type { SubagentDefinition } from "@pi-desktop/shared";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import {
  availableSubagentModelKeys,
  delegationModelKeyFor,
  isDefinitionPinOverride,
  isSessionModelOverride,
  subagentModelSummary,
  subagentProviderFor,
  type DelegationModels,
} from "./delegation-models.js";

function provider(id: string, modelId: string, extra: Partial<RuntimeProviderConfig> = {}): RuntimeProviderConfig {
  return {
    id,
    name: id,
    modelId,
    apiKey: "test",
    supportsReasoning: false,
    supportedThinkingLevels: [],
    ...extra,
  };
}

function models(extra: Partial<DelegationModels> = {}): DelegationModels {
  return {
    enabledKeys: new Set<string>(),
    pinned: {},
    overrides: {},
    sessionProvider: provider("openai", "gpt-5"),
    ...extra,
  };
}

function definition(extra: Partial<SubagentDefinition> = {}): SubagentDefinition {
  return { name: "reviewer", tools: [], ...extra } as SubagentDefinition;
}

describe("delegation model selection", () => {
  it("inherits the session provider when the definition pins no model", () => {
    const session = provider("openai", "gpt-5");
    expect(subagentProviderFor(definition(), models({ sessionProvider: session }))).toBe(session);
  });

  it("resolves a pinned model by its catalog key", () => {
    const pinned = provider("anthropic", "claude-sonnet");
    const definitionPin = definition({
      model: { providerId: "anthropic", modelId: "claude-sonnet" },
    });
    expect(
      subagentProviderFor(definitionPin, models({ pinned: { "anthropic/claude-sonnet": pinned } })),
    ).toBe(pinned);
    expect(subagentProviderFor(definitionPin, models())).toBeUndefined();
  });

  it("treats an echo of the session model as omission, not an override", () => {
    const session = provider("OpenAI", "GPT-5", { vendorKey: "openai-main" });
    expect(isSessionModelOverride(session, "OpenAI/GPT-5")).toBe(true);
    expect(isSessionModelOverride(session, "openai-main/gpt-5")).toBe(true);
    expect(isSessionModelOverride(session, "openai/gpt-4")).toBe(false);
    expect(isSessionModelOverride(session, "anthropic/claude")).toBe(false);
    expect(isSessionModelOverride(session, "gpt-5")).toBe(false);
  });

  it("treats a repeat of the definition pin as omission", () => {
    const definitionPin = definition({
      model: { providerId: "anthropic", modelId: "claude-sonnet" },
    });
    expect(isDefinitionPinOverride(definitionPin, "anthropic/claude-sonnet")).toBe(true);
    expect(isDefinitionPinOverride(definitionPin, "Anthropic/Claude-Sonnet")).toBe(true);
    expect(isDefinitionPinOverride(definitionPin, "anthropic/claude-opus")).toBe(false);
    expect(isDefinitionPinOverride(definition(), "anthropic/claude-sonnet")).toBe(false);
  });

  it("lists enabled keys that resolve, plus every current grant", () => {
    const keys = availableSubagentModelKeys(
      models({
        enabledKeys: new Set(["a/one", "b/two", "c/missing"]),
        pinned: { "a/one": provider("a", "one") },
        overrides: { "b/two": provider("b", "two"), "d/granted": provider("d", "granted") },
      }),
    );
    expect(keys).toEqual(["a/one", "b/two", "d/granted"]);
  });

  it("summarizes the catalog, or explains how to authorize one", () => {
    expect(subagentModelSummary(models())).toContain("No delegation model overrides are configured.");
    const summary = subagentModelSummary(
      models({
        enabledKeys: new Set(["a/one"]),
        pinned: {
          "a/one": provider("a", "one", {
            name: "Alpha",
            supportsReasoning: true,
            supportedThinkingLevels: ["low", "high"],
          }),
        },
      }),
    );
    expect(summary).toContain("- `a/one` — Alpha, reasoning, thinking: low/high");
  });

  it("finds the catalog key a resolved binding came from", () => {
    const pinned = provider("a", "one");
    const granted = provider("b", "two");
    const current = models({ pinned: { "a/one": pinned }, overrides: { "b/two": granted } });
    expect(delegationModelKeyFor(pinned, current)).toBe("a/one");
    expect(delegationModelKeyFor(granted, current)).toBe("b/two");
    expect(delegationModelKeyFor(provider("c", "three"), current)).toBeUndefined();
  });
});
