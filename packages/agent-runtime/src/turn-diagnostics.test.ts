import { describe, expect, it } from "vitest";
import type { AssistantMessage, Message, Model, Api } from "@earendil-works/pi-ai";
import type { MessageUsage, UiMessage } from "@pi-desktop/shared";
import {
  SessionCacheTracker,
  SessionReasoningDropTracker,
  detectTransformReasoningDrops,
  extractProviderReasoningDrops,
} from "./turn-diagnostics.js";

function usage(overrides: Partial<MessageUsage> = {}): MessageUsage {
  return {
    inputTokens: 0,
    outputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 100,
    cost: { input: 0, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.002 },
    ...overrides,
  };
}

describe("SessionCacheTracker", () => {
  it("ignores first turn and providers that never report caching", () => {
    const tracker = new SessionCacheTracker();
    expect(
      tracker.observeAssistantMessage({
        modelKey: "p/m",
        usage: usage({ inputTokens: 40_000, totalTokens: 40_100, cost: { input: 0.2, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.2 } }),
        timestamp: 1000,
      }),
    ).toBeUndefined();

    // Still no cache reported -> no miss even on 40k prompt.
    expect(
      tracker.observeAssistantMessage({
        modelKey: "p/m",
        usage: usage({ inputTokens: 42_000, totalTokens: 42_100, cost: { input: 0.21, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.21 } }),
        timestamp: 2000,
      }),
    ).toBeUndefined();
  });

  it("ignores small misses below both 20k tokens and $0.10 cost", () => {
    const tracker = new SessionCacheTracker();
    tracker.observeAssistantMessage({
      modelKey: "anthropic/claude-opus-4-6",
      usage: usage({
        inputTokens: 1000,
        cacheWriteTokens: 15_000,
        totalTokens: 16_100,
      }),
      timestamp: 1_000,
    });

    const smallMiss = tracker.observeAssistantMessage({
      modelKey: "anthropic/claude-opus-4-6",
      usage: usage({
        inputTokens: 10_000,
        cacheReadTokens: 6_000,
        totalTokens: 16_100,
        cost: { input: 0.05, output: 0, cacheRead: 0.003, cacheWrite: 0, total: 0.053 },
      }),
      timestamp: 60_000,
    });
    expect(smallMiss).toBeUndefined();
  });

  it("reports significant misses with idle duration and model change flag, and resets on compaction or warm", () => {
    const tracker = new SessionCacheTracker();
    tracker.observeAssistantMessage({
      modelKey: "anthropic/claude-opus-4-6",
      usage: usage({
        inputTokens: 500,
        cacheReadTokens: 49_500,
        totalTokens: 50_100,
      }),
      timestamp: 100_000,
    });

    // Warm resets the baseline timestamp so idleMs reflects time since last warm.
    tracker.recordWarm({
      modelKey: "anthropic/claude-opus-4-6",
      promptTokens: 50_000,
      timestamp: 300_000,
    });

    const miss = tracker.observeAssistantMessage({
      modelKey: "anthropic/claude-opus-4-6",
      usage: usage({
        inputTokens: 40_000,
        cacheReadTokens: 12_000,
        totalTokens: 52_100,
        cost: { input: 0.2, output: 0, cacheRead: 0.006, cacheWrite: 0, total: 0.206 },
      }),
      timestamp: 720_000,
      ttlMs: 3_600_000,
    });

    expect(miss).toEqual({
      kind: "cache_miss",
      missedTokens: 38_000,
      missedCost: expect.closeTo(38_000 * (0.2 / 40_000 - 0.006 / 12_000), 6),
      idleMs: 420_000,
      ttlMs: 3_600_000,
      modelChanged: false,
    });

    // Model switch after miss is flagged as modelChanged: true.
    const switchMiss = tracker.observeAssistantMessage({
      modelKey: "openai/gpt-6.1",
      usage: usage({
        inputTokens: 52_000,
        cacheReadTokens: 0,
        totalTokens: 52_100,
        cost: { input: 0.26, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.26 },
      }),
      timestamp: 725_000,
      modelCacheReadRatePerMillion: 0.5,
    });
    expect(switchMiss?.modelChanged).toBe(true);
    expect(switchMiss?.missedTokens).toBe(52_000);

    // Compaction clears baseline so next turn does not report a miss.
    tracker.reset();
    expect(
      tracker.observeAssistantMessage({
        modelKey: "openai/gpt-6.1",
        usage: usage({
          inputTokens: 25_000,
          cacheReadTokens: 0,
          totalTokens: 25_100,
          cost: { input: 0.125, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.125 },
        }),
        timestamp: 730_000,
      }),
    ).toBeUndefined();
  });

  it("hydrates post-compaction baseline from transcript history", () => {
    const tracker = new SessionCacheTracker();
    const history: UiMessage[] = [
      {
        id: "u1",
        role: "user",
        content: "hi",
        createdAt: "2026-12-01T00:00:00.000Z",
      },
      {
        id: "a1",
        role: "assistant",
        content: "ok",
        createdAt: "2026-12-01T00:01:00.000Z",
        providerId: "p1",
        modelId: "m1",
        usage: usage({ inputTokens: 1000, cacheReadTokens: 30_000, totalTokens: 31_100 }),
      },
    ];
    tracker.hydrateFromHistory(history, {
      id: "c1",
      summary: "summary",
      throughMessageId: "a1",
      tokensBefore: 31_000,
      createdAt: "2026-12-01T00:02:00.000Z",
    });

    // Compaction was right at a1 -> baseline cleared.
    expect(
      tracker.observeAssistantMessage({
        modelKey: "p1/m1",
        usage: usage({ inputTokens: 25_000, cacheReadTokens: 0, totalTokens: 25_100, cost: { input: 0.15, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.15 } }),
        timestamp: Date.parse("2026-12-01T00:03:00.000Z"),
      }),
    ).toBeUndefined();

    // Without compaction after a1 -> baseline preserved and miss detected.
    tracker.hydrateFromHistory(history);
    const miss = tracker.observeAssistantMessage({
      modelKey: "p1/m1",
      usage: usage({ inputTokens: 31_000, cacheReadTokens: 0, totalTokens: 31_100, cost: { input: 0.155, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.155 } }),
      timestamp: Date.parse("2026-12-01T00:10:00.000Z"),
    });
    expect(miss?.missedTokens).toBe(31_000);
    expect(miss?.idleMs).toBe(9 * 60_000);
  });
});

describe("Reasoning drop diagnostics", () => {
  it("extracts Anthropic and OpenAI provider input transformation drops", () => {
    const msg = {
      diagnostics: [
        {
          type: "anthropic_input_transformations",
          timestamp: 1,
          details: {
            transformations: [
              { type: "thinking_dropped", reason: "invalid_signature" },
              { type: "thinking_dropped", reason: "invalid_signature" },
              { type: "other", reason: "ignored" },
            ],
          },
        },
        {
          type: "openai_input_transformations",
          timestamp: 2,
          details: {
            transformations: [
              { type: "reasoning", action: "removed", reason: "expired_item" },
            ],
          },
        },
      ],
    } as Pick<AssistantMessage, "diagnostics">;

    expect(extractProviderReasoningDrops(msg)).toEqual([
      {
        kind: "reasoning_drop",
        source: "provider",
        provider: "Anthropic",
        count: 2,
        reasons: ["invalid_signature"],
      },
      {
        kind: "reasoning_drop",
        source: "provider",
        provider: "OpenAI",
        count: 1,
        reasons: ["expired_item"],
      },
    ]);
  });

  it("detects transform-layer reasoning drops on model switch and unsigned OpenAI Responses blocks", () => {
    const targetAnthropic: Pick<Model<Api>, "api" | "provider" | "id"> = {
      api: "anthropic-messages",
      provider: "anthropic",
      id: "claude-opus-4-6",
    };
    const targetResponses: Pick<Model<Api>, "api" | "provider" | "id"> = {
      api: "openai-responses",
      provider: "openai",
      id: "gpt-6.1",
    };

    const messages: Message[] = [
      {
        role: "assistant",
        api: "openai-responses",
        provider: "openai",
        model: "gpt-6.1",
        content: [
          { type: "thinking", thinking: "reasoned step" },
          { type: "text", text: "answer" },
        ],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: 1,
      },
    ];

    expect(detectTransformReasoningDrops(messages, targetAnthropic)).toEqual({
      kind: "reasoning_drop",
      source: "transform",
      count: 1,
      reasons: ["model_changed"],
    });

    expect(detectTransformReasoningDrops(messages, targetResponses)).toEqual({
      kind: "reasoning_drop",
      source: "transform",
      count: 1,
      reasons: ["missing_signature"],
    });
  });

  it("deduplicates unchanged reasoning drop counts across turns", () => {
    const tracker = new SessionReasoningDropTracker();
    const drop1 = { kind: "reasoning_drop" as const, source: "transform" as const, count: 1, reasons: ["model_changed"] };
    expect(tracker.filterNew([drop1])).toEqual([drop1]);
    expect(tracker.filterNew([drop1])).toEqual([]);
    const drop2 = { ...drop1, count: 2 };
    expect(tracker.filterNew([drop2])).toEqual([drop2]);
  });
});
