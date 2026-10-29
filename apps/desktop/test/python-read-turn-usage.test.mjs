import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { buildTranscriptEntries, assistantTurnUsage } = await import("../src/lib/assistant-turns.ts");
const { getAssistantTurnSummary } = await import("../src/lib/transcript-summary.ts");
const { latestTurnContextInspector } = await import("../src/lib/latest-turn-context.ts");
const { addUsage } = await import("@pi-desktop/shared");

const operation = (operationId, inputTokens, outputTokens) => ({
  operationId, inputTokens, outputTokens, totalTokens: inputTokens + outputTokens,
  aggregation: "operation",
});
const message = (id, role, content, extra = {}) => ({
  id, role, content, createdAt: "2026-10-29T00:00:00.000Z", ...extra,
});

for (const visibleSelection of [false, true]) {
  test(`Read Turn aggregate preserves request usage with ${visibleSelection ? "visible" : "hidden"} tool selection`, () => {
    const selection = operation("selection", 7, 2);
    const response = operation("response", 4, 2);
    const messages = [
      message("user", "user", "read"),
      message("selection", "assistant", visibleSelection ? "Reading" : "", { usage: selection }),
      message("tool", "tool", "file", { toolName: "Read", toolCallId: "tool" }),
      message("response", "assistant", "answer", {
        usage: response, turnUsage: addUsage(selection, response), responseDurationMs: 1000,
      }),
    ];
    const turn = buildTranscriptEntries(messages).entries.findLast((entry) => entry.kind === "assistant-turn");
    const summary = getAssistantTurnSummary(turn);
    assert.equal(summary.usage.totalTokens, 15);
    assert.equal(summary.usage.operations.length, 2);
    assert.equal(assistantTurnUsage(turn).totalTokens, 15);
    const context = latestTurnContextInspector(messages, {}, []);
    assert.equal(context.usage.totalTokens, 6, "context occupancy uses the latest physical request");
    assert.equal(context.turnUsage.totalTokens, 15);
    assert.equal(summary.responseOutputTokens, visibleSelection ? 4 : 2);
  });
}

test("cancelled or failed turns display usage even when no final request reports it", () => {
  for (const code of ["USER_CANCELLED", "PROVIDER_ERROR"]) {
    const messages = [
      message("user", "user", "read"),
      message("selection", "assistant", "", { usage: operation("selection", 7, 2) }),
      message("response", "assistant", "", {
        error: { code, message: code }, turnUsage: operation("selection", 7, 2),
      }),
    ];
    const turn = buildTranscriptEntries(messages).entries.findLast((entry) => entry.kind === "assistant-turn");
    const summary = getAssistantTurnSummary(turn);
    assert.equal(summary.usage.totalTokens, 9);
    assert.equal(summary.metaMessage.id, "response");
    assert.equal(summary.responseOutputTokens, undefined);
  }
});
