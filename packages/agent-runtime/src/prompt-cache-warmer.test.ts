import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CACHE_WARMING_MAX_IDLE_AGE_MS,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { CacheWarmingMode } from "@loom/shared";
import { PromptCacheWarmer } from "./prompt-cache-warmer.js";

function anthropicModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: "claude-opus-4-6",
    name: "Claude Opus 4.6",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text"],
    cost: {
      input: 5,
      output: 25,
      cacheRead: 0.5,
      cacheWrite: 6.25,
    },
    contextWindow: 200_000,
    maxTokens: 16_384,
    compat: { forceAdaptiveThinking: true },
    promptCache: { short: 300, long: 3600 },
    ...overrides,
  };
}

function emptyAssistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "." }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-opus-4-6",
    usage: {
      input: 0,
      output: 1,
      cacheRead: 150_000,
      cacheWrite: 0,
      totalTokens: 150_001,
      cost: { input: 0, output: 0.000025, cacheRead: 0.075, cacheWrite: 0, total: 0.075025 },
    },
    stopReason: "length",
    timestamp: Date.now(),
    ...overrides,
  };
}

const dummyContext: Context = {
  messages: [{ role: "user", content: "hello", timestamp: 1 }],
};

describe("PromptCacheWarmer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("schedules refresh at 90% of TTL and executes with maxTokens: 1, disableContinuation, maxRetries: 0", async () => {
    let mode: CacheWarmingMode = "idle";
    let promptTokens = 150_000;
    const executed: SimpleStreamOptions[] = [];
    const warmed: number[] = [];

    const warmer = new PromptCacheWarmer({
      getMode: () => mode,
      getLastPromptTokens: () => promptTokens,
      executeWarm: async (_model, _context, options) => {
        executed.push(options);
        return emptyAssistant();
      },
      onWarmed: (result) => warmed.push(result.usage?.cacheReadTokens ?? 0),
    });

    warmer.start(
      { model: anthropicModel(), context: dummyContext, options: { maxTokens: 8192 } },
      () => true,
    );

    expect(warmer.status.state).toBe("scheduled");
    expect(warmer.status.nextWarmAt).toBe(Date.now() + 270_000);

    // Before 270s: no refresh yet.
    await vi.advanceTimersByTimeAsync(269_999);
    expect(executed).toHaveLength(0);

    // At 270s: refresh executes.
    await vi.advanceTimersByTimeAsync(1);
    expect(executed).toHaveLength(1);
    expect(executed[0]).toMatchObject({
      maxTokens: 1,
      disableContinuation: true,
      maxRetries: 0,
    });
    expect(executed[0].signal).toBeDefined();
    expect(warmed).toEqual([150_000]);
    expect(warmer.status.warmCount).toBe(1);
    expect(warmer.status.lastWarmCost).toBeCloseTo(0.075025, 6);
    expect(warmer.status.totalWarmCost).toBeCloseTo(0.075025, 6);
    expect(warmer.status.state).toBe("scheduled");

    await vi.advanceTimersByTimeAsync(270_000);
    expect(warmer.status.warmCount).toBe(2);
    expect(warmer.status.totalWarmCost).toBeCloseTo(0.15005, 6);

    warmer.cancel();
  });

  it("schedules 1-hour warming when cacheRetention is long", async () => {
    const warmer = new PromptCacheWarmer({
      getMode: () => "idle",
      getLastPromptTokens: () => 150_000,
      executeWarm: async () => emptyAssistant(),
    });

    warmer.start(
      {
        model: anthropicModel(),
        context: dummyContext,
        options: { cacheRetention: "long" },
      },
      () => true,
    );

    expect(warmer.status.state).toBe("scheduled");
    // 90% of 3600s = 3240s = 3,240,000ms
    expect(warmer.status.nextWarmAt).toBe(Date.now() + 3_240_000);
    warmer.cancel();
  });

  it("stops on settle in streaming mode, and respects 30m idle safety limit in idle mode", async () => {
    let mode: CacheWarmingMode = "streaming";
    const executed: number[] = [];
    const warmer = new PromptCacheWarmer({
      getMode: () => mode,
      getLastPromptTokens: () => 150_000,
      executeWarm: async () => {
        executed.push(Date.now());
        return emptyAssistant();
      },
    });

    warmer.start({ model: anthropicModel(), context: dummyContext, options: {} }, () => true);
    expect(warmer.status.state).toBe("scheduled");

    warmer.onAgentSettled();
    expect(warmer.status.state).toBe("inactive");
    expect(warmer.status.reason).toBe("agent run settled");
    await vi.advanceTimersByTimeAsync(300_000);
    expect(executed).toHaveLength(0);

    // Switch to idle mode: warms across idle up to 30m max age (6 refreshes at 270s = 1620s <= 1800s; 7th at 1890s stops).
    mode = "idle";
    warmer.start({ model: anthropicModel(), context: dummyContext, options: {} }, () => true);
    warmer.onAgentSettled();
    expect(warmer.status.state).toBe("scheduled");

    await vi.advanceTimersByTimeAsync(CACHE_WARMING_MAX_IDLE_AGE_MS + 1000);
    expect(executed.length).toBe(6);
    expect(warmer.status.state).toBe("inactive");
    expect(warmer.status.reason).toBe("30-minute idle safety limit reached");
  });

  it("stops when expected savings fall below threshold in idle phase", async () => {
    const executed: number[] = [];
    const warmer = new PromptCacheWarmer({
      getMode: () => "idle",
      getLastPromptTokens: () => 50_000, // profitable when streaming (prob=1), below $0.05 when idle (prob=0.15)
      executeWarm: async () => {
        executed.push(1);
        return emptyAssistant();
      },
    });

    warmer.start({ model: anthropicModel(), context: dummyContext, options: {} }, () => true);
    warmer.onAgentSettled();

    await vi.advanceTimersByTimeAsync(270_000);
    expect(executed).toHaveLength(0);
    expect(warmer.status.state).toBe("inactive");
    expect(warmer.status.reason).toBe("expected savings below threshold");
  });

  it("aborts late refresh when timer wakes past refreshDeadlineAt", async () => {
    let fakeNow = Date.parse("2026-12-01T00:00:00.000Z");
    const executed: number[] = [];
    const warmer = new PromptCacheWarmer({
      getMode: () => "idle",
      getLastPromptTokens: () => 150_000,
      executeWarm: async () => {
        executed.push(1);
        return emptyAssistant();
      },
      now: () => fakeNow,
    });

    warmer.start({ model: anthropicModel(), context: dummyContext, options: {} }, () => true);
    // Simulate laptop sleep past 270s + 15s grace margin (285s) -> jump +290s.
    fakeNow += 290_000;
    await vi.advanceTimersByTimeAsync(270_000);

    expect(executed).toHaveLength(0);
    expect(warmer.status.state).toBe("inactive");
    expect(warmer.status.reason).toBe("cache refresh deadline missed");
  });

  it("cancels and aborts in-flight warm when mode turns off or context becomes stale", async () => {
    let mode: CacheWarmingMode = "idle";
    let isCurrent = true;
    let observedSignal: AbortSignal | undefined;
    let resolveWarm!: (msg: AssistantMessage) => void;

    const warmer = new PromptCacheWarmer({
      getMode: () => mode,
      getLastPromptTokens: () => 150_000,
      executeWarm: (_m, _c, options) => {
        observedSignal = options.signal;
        return new Promise<AssistantMessage>((resolve) => {
          resolveWarm = resolve;
        });
      },
    });

    warmer.start({ model: anthropicModel(), context: dummyContext, options: {} }, () => isCurrent);
    await vi.advanceTimersByTimeAsync(270_000);
    expect(warmer.status.state).toBe("refreshing");
    expect(observedSignal?.aborted).toBe(false);

    mode = "off";
    warmer.onModeChanged();
    expect(observedSignal?.aborted).toBe(true);
    expect(warmer.status.state).toBe("inactive");

    // Resolve after abort; warmCount must not increment.
    resolveWarm(emptyAssistant());
    await Promise.resolve();
    expect(warmer.status.warmCount).toBe(0);

    // Context invalidated before timer fires:
    mode = "idle";
    isCurrent = true;
    warmer.start({ model: anthropicModel(), context: dummyContext, options: {} }, () => isCurrent);
    isCurrent = false;
    await vi.advanceTimersByTimeAsync(270_000);
    expect(warmer.status.state).toBe("inactive");
  });

  it("skips non-replayable Anthropic budget thinking and models without promptCache", () => {
    const warmer = new PromptCacheWarmer({
      getMode: () => "idle",
      getLastPromptTokens: () => 150_000,
      executeWarm: async () => emptyAssistant(),
    });

    warmer.start(
      {
        model: anthropicModel({ compat: { forceAdaptiveThinking: false } }),
        context: dummyContext,
        options: { reasoning: "high" },
      },
      () => true,
    );
    expect(warmer.status.state).toBe("inactive");
    expect(warmer.status.reason).toBe("request cannot be replayed safely");

    warmer.start(
      {
        model: anthropicModel({ promptCache: undefined }),
        context: dummyContext,
        options: {},
      },
      () => true,
    );
    expect(warmer.status.state).toBe("inactive");
    expect(warmer.status.reason).toBe("cache lifetime unavailable");
  });

  it("swallows warm errors without breaking future schedules", async () => {
    let calls = 0;
    const logs: string[] = [];
    const warmer = new PromptCacheWarmer({
      getMode: () => "idle",
      getLastPromptTokens: () => 150_000,
      executeWarm: async () => {
        calls += 1;
        if (calls === 1) throw new Error("transient failure");
        return emptyAssistant();
      },
      onLog: (entry) => logs.push(entry.outcome),
    });

    warmer.start({ model: anthropicModel(), context: dummyContext, options: {} }, () => true);
    await vi.advanceTimersByTimeAsync(270_000);
    expect(calls).toBe(1);
    expect(logs).toContain("error");
    expect(warmer.status.state).toBe("scheduled");

    await vi.advanceTimersByTimeAsync(270_000);
    expect(calls).toBe(2);
    expect(warmer.status.warmCount).toBe(1);
    warmer.cancel();
  });

  it("stops instead of rescheduling indefinitely when warm response returns stopReason error", async () => {
    let calls = 0;
    const warmer = new PromptCacheWarmer({
      getMode: () => "idle",
      getLastPromptTokens: () => 150_000,
      executeWarm: async () => {
        calls += 1;
        return emptyAssistant({ stopReason: "error" });
      },
    });

    warmer.start({ model: anthropicModel(), context: dummyContext, options: {} }, () => true);
    await vi.advanceTimersByTimeAsync(270_000);
    expect(calls).toBe(1);
    expect(warmer.status.state).toBe("inactive");
    expect(warmer.status.reason).toBe("warm request errored");

    await vi.advanceTimersByTimeAsync(540_000);
    expect(calls).toBe(1);
  });
});
