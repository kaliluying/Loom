import {
  CACHE_WARMING_MAX_AGE_MS,
  CACHE_WARMING_MAX_IDLE_AGE_MS,
  evaluateCacheWarming,
  getCacheWarmingDelayMs,
  getCacheWarmingRequestOptions,
  getPromptCacheTtlMs,
  isCacheWarmingReplayable,
  type Api,
  type AssistantMessage,
  type CacheWarmingDecision,
  type CacheWarmingPhase,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type {
  CacheWarmingMode,
  CacheWarmingStatusSummary,
  MessageUsage,
} from "@loom/shared";
import { usageFromPi } from "./agent-messages.js";
import { nativeCostStatus, requestUsageIdentity } from "./request-usage.js";

export type PromptCacheWarmRequest = {
  model: Model<Api>;
  context: Context;
  options: SimpleStreamOptions;
};

export type PromptCacheWarmResult = {
  model: Model<Api>;
  message: AssistantMessage;
  usage?: MessageUsage;
  phase: CacheWarmingPhase;
  decision: CacheWarmingDecision;
};

export type PromptCacheWarmLog =
  | {
      outcome: "warmed";
      phase: CacheWarmingPhase;
      modelId: string;
      warmCost: number;
      expectedSavings: number;
      usage?: MessageUsage;
    }
  | {
      outcome: "stopped";
      reason: string;
      phase?: CacheWarmingPhase;
      decision?: CacheWarmingDecision;
    }
  | {
      outcome: "error";
      phase: CacheWarmingPhase;
      modelId: string;
      error: string;
    };

export type PromptCacheWarmerOptions = {
  getMode: () => CacheWarmingMode;
  getLastPromptTokens: () => number;
  providerId?: string;
  nativeCost?: Model<Api>["cost"];
  executeWarm: (
    model: Model<Api>,
    context: Context,
    options: SimpleStreamOptions,
  ) => Promise<AssistantMessage>;
  onWarmed?: (result: PromptCacheWarmResult) => void;
  onStatusChange?: (status: CacheWarmingStatusSummary) => void;
  onLog?: (entry: PromptCacheWarmLog) => void;
  now?: () => number;
};

type ActiveWarmRun = PromptCacheWarmRequest & {
  isCurrent: () => boolean;
  ttlMs: number;
  delayMs: number;
  startedAt: number;
  nextWarmAt: number;
  refreshDeadlineAt: number;
  phase: CacheWarmingPhase;
  controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  decision?: CacheWarmingDecision;
};

/**
 * Keeps prompt cache entries warm across streaming tool loops and idle pauses
 * by replaying the most recent request with `maxTokens: 1` shortly before TTL
 * expiry when `evaluateCacheWarming` predicts net savings.
 */
export class PromptCacheWarmer {
  private run?: ActiveWarmRun;
  private inactiveReason = "waiting for first request";
  private warmCount = 0;
  private lastWarmedAt?: number;
  private lastWarmCost?: number;
  private totalWarmCost = 0;
  private readonly now: () => number;

  constructor(private readonly opts: PromptCacheWarmerOptions) {
    this.now = opts.now ?? Date.now;
  }

  get status(): CacheWarmingStatusSummary {
    const mode = this.opts.getMode();
    const shared = {
      mode,
      warmCount: this.warmCount,
      ...(this.lastWarmedAt !== undefined ? { lastWarmedAt: this.lastWarmedAt } : {}),
      ...(this.lastWarmCost !== undefined ? { lastWarmCost: this.lastWarmCost } : {}),
      ...(this.warmCount > 0 ? { totalWarmCost: this.totalWarmCost } : {}),
    };
    if (mode === "off") {
      return {
        ...shared,
        state: "inactive",
        reason: "cache warming disabled",
      };
    }
    const run = this.run;
    if (!run) {
      return {
        ...shared,
        state: "inactive",
        reason: this.inactiveReason,
      };
    }
    if (!run.isCurrent()) {
      return {
        ...shared,
        state: "inactive",
        reason: "conversation context changed",
      };
    }
    const refreshing = run.timer === undefined;
    const decision = run.decision ?? this.evaluate(run);
    if (!decision.economicsAvailable && !refreshing) {
      return {
        ...shared,
        state: "inactive",
        reason: "cache economics unavailable",
      };
    }
    return {
      ...shared,
      state: refreshing ? "refreshing" : "scheduled",
      ...(refreshing ? {} : { nextWarmAt: run.nextWarmAt }),
    };
  }

  /** Keep the prompt cache entry written by `request` warm while `isCurrent` holds. */
  start(request: PromptCacheWarmRequest, isCurrent: () => boolean): void {
    this.clearRun();
    const mode = this.opts.getMode();
    if (mode === "off") {
      this.stop("cache warming disabled");
      return;
    }
    if (!isCacheWarmingReplayable(request.model, request.options)) {
      this.stop("request cannot be replayed safely");
      return;
    }
    const ttlMs = getPromptCacheTtlMs(request.model, request.options);
    if (ttlMs === undefined) {
      this.stop(
        request.options.cacheRetention === "none"
          ? "request disabled prompt caching"
          : "cache lifetime unavailable",
      );
      return;
    }
    const delayMs = getCacheWarmingDelayMs(ttlMs);
    if (delayMs === undefined) {
      this.stop("cache lifetime unavailable");
      return;
    }
    this.run = {
      ...request,
      isCurrent,
      ttlMs,
      delayMs,
      startedAt: this.now(),
      nextWarmAt: 0,
      refreshDeadlineAt: 0,
      phase: "streaming",
      controller: new AbortController(),
    };
    this.schedule(this.run);
  }

  /** Transition an active warming run from streaming to idle (or stop in streaming-only mode). */
  onAgentSettled(): void {
    const run = this.run;
    if (!run) return;
    if (this.opts.getMode() === "streaming") {
      this.stop("agent run settled", run.phase);
      return;
    }
    run.phase = "idle";
    const deadline = run.startedAt + CACHE_WARMING_MAX_IDLE_AGE_MS;
    if (run.nextWarmAt > deadline || this.now() >= deadline) {
      this.stop("30-minute idle safety limit reached", run.phase);
      return;
    }
    this.notifyStatus();
  }

  /** Reconcile active warming immediately after settings change. */
  onModeChanged(): void {
    const run = this.run;
    if (!run) {
      this.notifyStatus();
      return;
    }
    const reason = this.getModeStopReason(run);
    if (reason) {
      this.stop(reason, run.phase);
      return;
    }
    this.notifyStatus();
  }

  /** Cancel any scheduled or in-flight warming request. */
  cancel(reason = "inactive"): void {
    this.stop(reason);
  }

  private clearRun(): void {
    const run = this.run;
    if (!run) return;
    this.run = undefined;
    if (run.timer !== undefined) {
      clearTimeout(run.timer);
      run.timer = undefined;
    }
    run.controller.abort();
  }

  private stop(reason: string, phase?: CacheWarmingPhase, decision?: CacheWarmingDecision): void {
    const hadRun = this.run !== undefined;
    this.clearRun();
    this.inactiveReason = reason;
    if (hadRun) {
      this.opts.onLog?.({
        outcome: "stopped",
        reason,
        ...(phase ? { phase } : {}),
        ...(decision ? { decision } : {}),
      });
    }
    this.notifyStatus();
  }

  private schedule(run: ActiveWarmRun): void {
    const currentNow = this.now();
    run.nextWarmAt = currentNow + run.delayMs;
    run.refreshDeadlineAt = run.nextWarmAt + Math.floor((run.ttlMs - run.delayMs) / 2);
    const maxAge =
      run.phase === "idle" ? CACHE_WARMING_MAX_IDLE_AGE_MS : CACHE_WARMING_MAX_AGE_MS;
    const deadline = run.startedAt + maxAge;
    if (run.nextWarmAt > deadline || currentNow >= deadline) {
      this.stop(
        run.phase === "idle"
          ? "30-minute idle safety limit reached"
          : "one-hour safety limit reached",
        run.phase,
      );
      return;
    }
    run.timer = setTimeout(() => {
      void this.refresh(run);
    }, Math.max(0, run.nextWarmAt - currentNow));
    run.timer.unref?.();
    this.notifyStatus();
  }

  private async refresh(run: ActiveWarmRun): Promise<void> {
    run.timer = undefined;
    if (!this.validateRun(run) || this.refreshDeadlineMissed(run)) {
      return;
    }
    const decision = this.evaluate(run);
    run.decision = decision;
    if (decision.action === "stop") {
      const reason = decision.economicsAvailable
        ? "expected savings below threshold"
        : "cache economics unavailable";
      this.stop(reason, run.phase, decision);
      return;
    }
    this.notifyStatus();
    try {
      const requestOptions = getCacheWarmingRequestOptions(
        run.options,
        run.controller.signal,
      );
      const message = await this.opts.executeWarm(run.model, run.context, requestOptions);
      if (!this.validateRun(run)) {
        return;
      }
      if (message.stopReason === "error") {
        this.opts.onLog?.({
          outcome: "error",
          phase: run.phase,
          modelId: run.model.id,
          error: "warm request returned error stopReason",
        });
        this.stop("warm request errored", run.phase, decision);
        return;
      }
      if (message.stopReason !== "aborted") {
        const costStatus = nativeCostStatus(this.opts.nativeCost ?? run.model.cost);
        const usage = usageFromPi(message.usage, {
          ...requestUsageIdentity(run.model, this.opts.providerId),
          ...(costStatus ? { costStatus } : {}),
        });
        const warmCost = usage?.cost?.total ?? message.usage?.cost?.total ?? 0;
        this.warmCount += 1;
        this.lastWarmedAt = this.now();
        this.lastWarmCost = warmCost;
        if (Number.isFinite(warmCost) && warmCost > 0) {
          this.totalWarmCost += warmCost;
        }
        this.opts.onWarmed?.({
          model: run.model,
          message,
          usage,
          phase: run.phase,
          decision,
        });
        this.opts.onLog?.({
          outcome: "warmed",
          phase: run.phase,
          modelId: run.model.id,
          warmCost: decision.warmCost,
          expectedSavings: decision.expectedSavings,
          ...(usage ? { usage } : {}),
        });
      }
    } catch (error) {
      this.opts.onLog?.({
        outcome: "error",
        phase: run.phase,
        modelId: run.model.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (this.run === run && this.validateRun(run)) {
      this.schedule(run);
    }
  }

  private refreshDeadlineMissed(run: ActiveWarmRun): boolean {
    if (this.now() <= run.refreshDeadlineAt) return false;
    this.stop("cache refresh deadline missed", run.phase);
    return true;
  }

  private validateRun(run: ActiveWarmRun): boolean {
    if (this.run !== run) return false;
    const reason =
      this.getModeStopReason(run) ??
      (!run.isCurrent() ? "conversation context changed" : undefined);
    if (!reason) return true;
    this.stop(reason, run.phase);
    return false;
  }

  private getModeStopReason(run: ActiveWarmRun): string | undefined {
    const mode = this.opts.getMode();
    if (mode === "off") return "cache warming disabled";
    if (mode === "streaming" && run.phase === "idle") return "agent run settled";
    return undefined;
  }

  private evaluate(run: ActiveWarmRun): CacheWarmingDecision {
    return evaluateCacheWarming(run.model, this.opts.getLastPromptTokens(), run.phase);
  }

  private notifyStatus(): void {
    this.opts.onStatusChange?.(this.status);
  }
}
