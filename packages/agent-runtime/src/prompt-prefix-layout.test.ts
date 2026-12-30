import { describe, expect, it } from "vitest";
import {
  buildCacheFriendlySystemPrompt,
  orderSystemSectionNames,
  PROMPT_CACHE_BOUNDARY_MARKER,
} from "./prompt-prefix-layout.js";
import { CONTEXT_BUDGET_SECTION } from "./system-transcript.js";

describe("cache-friendly stable prompt prefix layout", () => {
  it("keeps system instructions and static sections byte-identical across volatile turn updates", () => {
    const turn1 = buildCacheFriendlySystemPrompt({
      stableInstructions: "You are Loom, a helpful coding assistant.",
      toolActivation: "Active tools: Read, Edit, Bash",
      skills: "Skill: git-workflow",
      staticContext: "Workspace root: /repo",
      volatileMetadata: [
        "timestamp: 2026-12-30T10:00:00Z",
        "context remaining: 42000 tokens",
      ],
    });

    const turn2 = buildCacheFriendlySystemPrompt({
      stableInstructions: "You are Loom, a helpful coding assistant.",
      toolActivation: "Active tools: Read, Edit, Bash",
      skills: "Skill: git-workflow",
      staticContext: "Workspace root: /repo",
      volatileMetadata: [
        "timestamp: 2026-12-30T10:05:00Z",
        "context remaining: 18000 tokens",
      ],
    });

    expect(turn1.stablePrefix).toBe(turn2.stablePrefix);
    expect(turn1.boundaryOffset).toBe(turn2.boundaryOffset);
    expect(turn1.fullPrompt.slice(0, turn1.boundaryOffset)).toBe(
      turn2.fullPrompt.slice(0, turn2.boundaryOffset),
    );
    expect(turn1.fullPrompt).toContain(PROMPT_CACHE_BOUNDARY_MARKER);
    expect(turn1.fullPrompt.indexOf("timestamp:")).toBeGreaterThan(
      turn1.boundaryOffset,
    );
    expect(turn2.fullPrompt.indexOf("context remaining:")).toBeGreaterThan(
      turn2.boundaryOffset,
    );
  });

  it("omits boundary marker when there is no volatile metadata", () => {
    const layout = buildCacheFriendlySystemPrompt({
      stableInstructions: "Base system prompt",
      volatileMetadata: ["", "   "],
    });

    expect(layout.volatileSuffix).toBe("");
    expect(layout.fullPrompt).toBe("Base system prompt");
    expect(layout.fullPrompt).not.toContain(PROMPT_CACHE_BOUNDARY_MARKER);
  });

  it("orders volatile system sections strictly after all stable desktop sections", () => {
    const ordered = orderSystemSectionNames([
      CONTEXT_BUDGET_SECTION,
      "context",
      "skill:zeta",
      "skills",
      "skill:alpha",
      "tool_activation",
      "runtime",
    ]);

    expect(ordered).toEqual([
      "runtime",
      "tool_activation",
      "skills",
      "skill:alpha",
      "skill:zeta",
      "context",
      CONTEXT_BUDGET_SECTION,
    ]);
  });
});
