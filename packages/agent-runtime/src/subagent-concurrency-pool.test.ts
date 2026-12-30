import { describe, expect, it } from "vitest";
import {
  AdaptiveSubagentPool,
  type MemoryPressureSnapshot,
} from "./subagent-concurrency-pool.js";

describe("AdaptiveSubagentPool", () => {
  it("admits up to the default concurrency cap when healthy", () => {
    const pool = new AdaptiveSubagentPool({
      minConcurrency: 1,
      initialConcurrency: 10,
      maxConcurrency: 10,
      getMemoryPressure: () => ({ usedRatio: 0.4 }),
    });

    expect(pool.currentLimit()).toBe(10);
    expect(pool.canAdmit(0)).toEqual({ allowed: true, limit: 10 });
    expect(pool.canAdmit(9)).toEqual({ allowed: true, limit: 10 });
    expect(pool.canAdmit(10)).toEqual({
      allowed: false,
      limit: 10,
      reason: "cap",
    });
  });

  it("scales down multiplicatively on 429 rate limits and recovers additively after cooldown", () => {
    let now = 1_000;
    const pool = new AdaptiveSubagentPool({
      minConcurrency: 1,
      initialConcurrency: 8,
      maxConcurrency: 16,
      rateLimitCooldownMs: 5_000,
      now: () => now,
      getMemoryPressure: () => ({ usedRatio: 0.3 }),
    });

    pool.recordRateLimit();
    expect(pool.currentLimit()).toBe(4);
    expect(pool.canAdmit(4)).toMatchObject({
      allowed: false,
      limit: 4,
      reason: "rate_limit",
    });

    // Respects explicit retryAfterMs override.
    pool.recordRateLimit(10_000);
    expect(pool.currentLimit()).toBe(2);
    expect(pool.canAdmit(2)).toMatchObject({
      allowed: false,
      limit: 2,
      reason: "rate_limit",
      retryAfterMs: 10_000,
    });

    // Before cooldown expires, healthy completions do not raise the limit.
    now += 4_000;
    pool.recordSuccess();
    expect(pool.currentLimit()).toBe(2);

    // After cooldown expires, additive recovery steps up toward maxConcurrency.
    now += 7_000;
    pool.recordSuccess();
    expect(pool.currentLimit()).toBe(3);
    pool.recordSuccess();
    expect(pool.currentLimit()).toBe(4);

    // Clamps at configured maxConcurrency.
    for (let i = 0; i < 20; i += 1) {
      pool.recordSuccess();
    }
    expect(pool.currentLimit()).toBe(16);
  });

  it("never drops below minConcurrency even under repeated rate limits", () => {
    const pool = new AdaptiveSubagentPool({
      minConcurrency: 2,
      initialConcurrency: 6,
      maxConcurrency: 12,
      getMemoryPressure: () => ({ usedRatio: 0.3 }),
    });

    for (let i = 0; i < 10; i += 1) {
      pool.recordRateLimit();
    }
    expect(pool.currentLimit()).toBe(2);
    expect(pool.canAdmit(1).allowed).toBe(true);
    expect(pool.canAdmit(2).allowed).toBe(false);
  });

  it("throttles admission under memory pressure watermarks and recovers when memory frees", () => {
    let pressure: MemoryPressureSnapshot = { usedRatio: 0.5 };
    const pool = new AdaptiveSubagentPool({
      minConcurrency: 1,
      initialConcurrency: 10,
      maxConcurrency: 20,
      memoryHighWatermarkRatio: 0.8,
      memoryCriticalWatermarkRatio: 0.92,
      getMemoryPressure: () => pressure,
    });

    expect(pool.currentLimit()).toBe(10);

    // High watermark halves the effective limit without mutating baseline AIMD limit.
    pressure = { usedRatio: 0.85 };
    expect(pool.currentLimit()).toBe(5);
    expect(pool.canAdmit(5)).toMatchObject({
      allowed: false,
      limit: 5,
      reason: "memory_pressure",
    });

    // Critical watermark clamps to minConcurrency.
    pressure = { usedRatio: 0.95 };
    expect(pool.currentLimit()).toBe(1);
    expect(pool.canAdmit(1)).toMatchObject({
      allowed: false,
      limit: 1,
      reason: "memory_pressure",
    });

    // Once memory drops below high watermark, limit restores automatically.
    pressure = { usedRatio: 0.45 };
    expect(pool.currentLimit()).toBe(10);
  });

  it("detects rate-limit errors via helper and respects safe bounds clamping", () => {
    const pool = new AdaptiveSubagentPool({
      minConcurrency: 0,
      initialConcurrency: 100,
      maxConcurrency: 50,
      getMemoryPressure: () => ({ usedRatio: 0.2 }),
    });

    expect(pool.currentLimit()).toBe(50);
    pool.recordRateLimit();
    expect(pool.currentLimit()).toBe(25);
  });
});
