/**
 * Adaptive subagent concurrency pool (Ticket 11 / ADR 0062 amendment).
 *
 * Replaces the fixed `MAX_SUBAGENT_CONCURRENCY = 10` check with dynamic
 * admission control driven by:
 * - Provider rate-limit feedback (AIMD: multiplicative decrease + cooldown on
 *   429/rate-limit signals, additive recovery on healthy completions)
 * - Host memory pressure watermarks (high / critical thresholds that scale
 *   effective concurrency down toward `minConcurrency` and restore when free
 *   memory recovers)
 * - Safe configured lower (`>= 1`) and upper bounds.
 */

import { totalmem } from "node:os";
import { getHeapStatistics } from "node:v8";
import { MAX_SUBAGENT_CONCURRENCY } from "@loom/shared";

export type MemoryPressureSnapshot = {
  /** Fraction of system memory currently in use (0..1). */
  usedRatio: number;
};

export type SubagentAdmissionReason = "cap" | "rate_limit" | "memory_pressure";

export type SubagentAdmissionDecision =
  | { allowed: true; limit: number }
  | {
      allowed: false;
      limit: number;
      reason: SubagentAdmissionReason;
      retryAfterMs?: number;
    };

export type AdaptiveSubagentPoolOptions = {
  /** Lower bound for effective concurrency. Clamped to `>= 1`. */
  minConcurrency?: number;
  /** Initial AIMD concurrency limit. Defaults to `MAX_SUBAGENT_CONCURRENCY`. */
  initialConcurrency?: number;
  /** Upper bound for effective concurrency. Defaults to `MAX_SUBAGENT_CONCURRENCY`. */
  maxConcurrency?: number;
  /** Default cooldown after a rate-limit signal when no Retry-After is supplied. */
  rateLimitCooldownMs?: number;
  /** Memory used ratio above which effective concurrency is halved. */
  memoryHighWatermarkRatio?: number;
  /** Memory used ratio above which effective concurrency drops to `minConcurrency`. */
  memoryCriticalWatermarkRatio?: number;
  /** Injectable memory probe for deterministic tests. */
  getMemoryPressure?: () => MemoryPressureSnapshot;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
};

const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 10_000;
const DEFAULT_MEMORY_HIGH_WATERMARK_RATIO = 0.85;
const DEFAULT_MEMORY_CRITICAL_WATERMARK_RATIO = 0.94;

function defaultMemoryPressure(): MemoryPressureSnapshot {
  const heap = getHeapStatistics();
  const heapRatio =
    Number.isFinite(heap.heap_size_limit) && heap.heap_size_limit > 0
      ? heap.used_heap_size / heap.heap_size_limit
      : 0;
  const total = totalmem();
  const rssRatio =
    Number.isFinite(total) && total > 0
      ? process.memoryUsage().rss / total
      : 0;
  return { usedRatio: Math.min(1, Math.max(0, Math.max(heapRatio, rssRatio))) };
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/**
 * True when an error message or code indicates a provider 429 / rate limit.
 */
export function isRateLimitSignal(
  error: { code?: string; message?: string } | undefined,
): boolean {
  if (!error) return false;
  const combined = `${error.code ?? ""} ${error.message ?? ""}`.toLowerCase();
  return (
    /\b429\b/.test(combined) ||
    combined.includes("rate limit") ||
    combined.includes("rate_limit") ||
    combined.includes("too many requests") ||
    combined.includes("throttl")
  );
}

export class AdaptiveSubagentPool {
  readonly minConcurrency: number;
  readonly maxConcurrency: number;
  private readonly rateLimitCooldownMs: number;
  private readonly memoryHighWatermarkRatio: number;
  private readonly memoryCriticalWatermarkRatio: number;
  private readonly getMemoryPressure: () => MemoryPressureSnapshot;
  private readonly now: () => number;

  private aimdLimit: number;
  private cooldownUntilMs = 0;

  constructor(options: AdaptiveSubagentPoolOptions = {}) {
    const rawMax = options.maxConcurrency ?? MAX_SUBAGENT_CONCURRENCY;
    this.maxConcurrency = Math.max(1, Math.floor(rawMax));
    const rawMin = options.minConcurrency ?? 1;
    this.minConcurrency = clampInt(rawMin, 1, this.maxConcurrency);
    const rawInitial = options.initialConcurrency ?? MAX_SUBAGENT_CONCURRENCY;
    this.aimdLimit = clampInt(rawInitial, this.minConcurrency, this.maxConcurrency);
    this.rateLimitCooldownMs = Math.max(
      0,
      options.rateLimitCooldownMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS,
    );
    this.memoryHighWatermarkRatio = options.memoryHighWatermarkRatio ?? DEFAULT_MEMORY_HIGH_WATERMARK_RATIO;
    this.memoryCriticalWatermarkRatio = Math.max(
      this.memoryHighWatermarkRatio,
      options.memoryCriticalWatermarkRatio ?? DEFAULT_MEMORY_CRITICAL_WATERMARK_RATIO,
    );
    this.getMemoryPressure = options.getMemoryPressure ?? defaultMemoryPressure;
    this.now = options.now ?? (() => Date.now());
  }

  /** Record a provider rate-limit signal (e.g. HTTP 429). */
  recordRateLimit(retryAfterMs?: number): void {
    this.aimdLimit = Math.max(
      this.minConcurrency,
      Math.floor(this.aimdLimit / 2),
    );
    const cooldown =
      typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? retryAfterMs
        : this.rateLimitCooldownMs;
    this.cooldownUntilMs = Math.max(this.cooldownUntilMs, this.now() + cooldown);
  }

  /** Record a healthy delegate completion for additive recovery. */
  recordSuccess(): void {
    if (this.now() < this.cooldownUntilMs) return;
    const pressure = this.getMemoryPressure().usedRatio;
    if (pressure >= this.memoryHighWatermarkRatio) return;
    if (this.aimdLimit < this.maxConcurrency) {
      this.aimdLimit += 1;
    }
  }

  private effectiveState(): {
    limit: number;
    reason: SubagentAdmissionReason;
    retryAfterMs?: number;
  } {
    const nowMs = this.now();
    const pressure = this.getMemoryPressure().usedRatio;
    const inRateCooldown = nowMs < this.cooldownUntilMs;

    let limit = this.aimdLimit;
    let reason: SubagentAdmissionReason = inRateCooldown ? "rate_limit" : "cap";
    let retryAfterMs = inRateCooldown
      ? Math.max(0, this.cooldownUntilMs - nowMs)
      : undefined;

    if (pressure >= this.memoryCriticalWatermarkRatio) {
      limit = this.minConcurrency;
      reason = "memory_pressure";
      retryAfterMs = undefined;
    } else if (pressure >= this.memoryHighWatermarkRatio) {
      const throttled = Math.max(this.minConcurrency, Math.floor(limit / 2));
      if (throttled < limit) {
        limit = throttled;
        reason = "memory_pressure";
        retryAfterMs = undefined;
      }
    }

    return {
      limit: clampInt(limit, this.minConcurrency, this.maxConcurrency),
      reason,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  /** Current effective concurrency limit. */
  currentLimit(): number {
    return this.effectiveState().limit;
  }

  /** Check whether another delegate can be admitted given `runningCount`. */
  canAdmit(runningCount: number): SubagentAdmissionDecision {
    const state = this.effectiveState();
    if (runningCount < state.limit) {
      return { allowed: true, limit: state.limit };
    }
    return {
      allowed: false,
      limit: state.limit,
      reason: state.reason,
      ...(state.retryAfterMs !== undefined ? { retryAfterMs: state.retryAfterMs } : {}),
    };
  }
}
