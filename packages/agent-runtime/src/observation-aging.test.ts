import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { JsonObject } from "@earendil-works/pi-ai";
import {
  ageStaleToolOutputs,
  createMemoryObservationStore,
  extractAgedObservationHandle,
  isAgedObservationMessage,
  OBSERVATION_AGING_DEFAULT_MIN_CHARS,
  OBSERVATION_AGING_DEFAULT_TURN_THRESHOLD,
  retrieveAgedObservation,
} from "./observation-aging.js";

function userMsg(text: string, timestamp: number): AgentMessage {
  return { role: "user", content: text, timestamp };
}

function toolResultMsg(
  toolCallId: string,
  toolName: string,
  text: string,
  timestamp: number,
  details?: JsonObject,
): AgentMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp,
    ...(details ? { details } : {}),
  };
}

describe("tiered observation aging", () => {
  it("folds stale large tool outputs into compact handles with lossless CAS reread", async () => {
    const store = createMemoryObservationStore();
    const largePayload = `export function handler() {\n${"  const line = 'payload data';\n".repeat(120)}}`;
    const expectedHash = createHash("sha256").update(largePayload).digest("hex");

    const messages: AgentMessage[] = [
      userMsg("Turn 1: read file", 1),
      toolResultMsg("call_1", "Read", largePayload, 2, {
        path: "src/server/handler.ts",
      }),
      userMsg("Turn 2: inspect", 3),
      userMsg("Turn 3: plan", 4),
      userMsg("Turn 4: edit", 5),
      userMsg("Turn 5: test", 6),
    ];

    const result = await ageStaleToolOutputs(messages, {
      ageAfterTurns: OBSERVATION_AGING_DEFAULT_TURN_THRESHOLD,
      minChars: OBSERVATION_AGING_DEFAULT_MIN_CHARS,
      store,
    });

    expect(result.agedCount).toBe(1);
    expect(result.savedChars).toBeGreaterThan(largePayload.length / 2);

    const aged = result.messages[1];
    expect(isAgedObservationMessage(aged)).toBe(true);
    const handle = extractAgedObservationHandle(aged);
    expect(handle).toBeDefined();
    expect(handle?.toolName).toBe("Read");
    expect(handle?.toolCallId).toBe("call_1");
    expect(handle?.path).toBe("src/server/handler.ts");
    expect(handle?.contentHash).toBe(expectedHash);
    expect(handle?.originalChars).toBe(largePayload.length);
    expect(handle?.summary.length).toBeGreaterThan(0);
    expect(handle?.artifactRef).toBeTruthy();

    // Handle text is compact and includes path, hash, summary, and reread ref
    const renderedText =
      aged.role === "toolResult" && aged.content[0]?.type === "text"
        ? aged.content[0].text
        : "";
    expect(renderedText).toContain("src/server/handler.ts");
    expect(renderedText).toContain(expectedHash.slice(0, 12));
    expect(renderedText).toContain(handle!.artifactRef);

    // Lossless round-trip retrieval
    const restored = await retrieveAgedObservation(handle!.artifactRef, store);
    expect(restored).toBe(largePayload);
  });

  it("preserves recent large tool outputs and stale small tool outputs unchanged", async () => {
    const store = createMemoryObservationStore();
    const largePayload = "x".repeat(4_000);
    const smallPayload = "short ok output";

    const messages: AgentMessage[] = [
      userMsg("Turn 1", 1),
      toolResultMsg("call_small", "Bash", smallPayload, 2),
      userMsg("Turn 2", 3),
      userMsg("Turn 3", 4),
      userMsg("Turn 4", 5),
      toolResultMsg("call_recent", "Read", largePayload, 6, {
        path: "recent.ts",
      }),
      userMsg("Turn 5", 7),
    ];

    const result = await ageStaleToolOutputs(messages, {
      ageAfterTurns: 4,
      minChars: 2_000,
      store,
    });

    expect(result.agedCount).toBe(0);
    expect(result.savedChars).toBe(0);
    expect(result.messages[1]).toBe(messages[1]);
    expect(result.messages[5]).toBe(messages[5]);
  });

  it("is idempotent on already-aged messages", async () => {
    const store = createMemoryObservationStore();
    const largePayload = "alpha beta gamma delta\n".repeat(150);

    const messages: AgentMessage[] = [
      userMsg("Turn 1", 1),
      toolResultMsg("call_1", "Grep", largePayload, 2, { path: "src/" }),
      userMsg("Turn 2", 3),
      userMsg("Turn 3", 4),
      userMsg("Turn 4", 5),
      userMsg("Turn 5", 6),
    ];

    const first = await ageStaleToolOutputs(messages, { store });
    const second = await ageStaleToolOutputs(first.messages, { store });

    expect(first.agedCount).toBe(1);
    expect(second.agedCount).toBe(0);
    expect(second.messages[1]).toBe(first.messages[1]);
  });
});
