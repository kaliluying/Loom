import type { ContextCompactionRecord } from "@loom/shared";
import {
  automaticCompactionThresholdFor,
  backgroundCompactionThresholdFor,
} from "./context-budget.js";

/**
 * Off-critical-path speculative pre-compaction controller (ADR 0352).
 *
 * Starts an isolated, abortable background checkpoint build when estimated
 * context usage reaches 70% of `hardLimit` (and stays below 90%). When the
 * session later crosses 90%, `tryConsumeCandidate()` performs an O(1) atomic
 * pointer swap (<5 ms) if the candidate's session, revision, base checkpoint,
 * anchor message, and model budget still match; otherwise it discards the
 * candidate so the caller falls back safely to inline compaction.
 */

export type SpeculativeCompactionPhase = "idle" | "building" | "ready";

export interface SpeculativeCompactionCandidate {
  readonly checkpoint: ContextCompactionRecord;
  readonly sessionId: string;
  readonly revision: number;
  readonly activeCheckpointId: string | undefined;
  readonly builtHardLimit: number;
  readonly createdAtMs: number;
}

export interface SpeculativeScheduleRequest {
  sessionId: string;
  revision: number;
  activeCheckpointId: string | undefined;
  tokens: number;
  hardLimit: number;
  build: (signal: AbortSignal) => Promise<ContextCompactionRecord | undefined>;
}

export interface SpeculativeConsumeContext {
  sessionId: string;
  revision: number;
  activeCheckpointId: string | undefined;
  entryIds: ReadonlySet<string>;
  hardLimit: number;
}

export interface SpeculativeConsumeResult {
  checkpoint: ContextCompactionRecord;
  swapDurationMs: number;
}

export interface SpeculativeCompactionState {
  phase: SpeculativeCompactionPhase;
  hasCandidate: boolean;
  lastSwapDurationMs: number | undefined;
  lastInvalidationReason: string | undefined;
}

export class SpeculativeCompactionController {
  private candidate: SpeculativeCompactionCandidate | undefined;
  private inFlightAbort: AbortController | undefined;
  private inFlightPromise: Promise<void> | undefined;
  private inFlightKey: string | undefined;
  private generation = 0;
  private disposed = false;
  private lastSwapDurationMs: number | undefined;
  private lastInvalidationReason: string | undefined;

  /**
   * Schedule an isolated background pre-compaction build when tokens are in
   * `[70%, 90%)` of `hardLimit`. Returns true if a new build was started.
   */
  schedule(request: SpeculativeScheduleRequest): boolean {
    if (this.disposed) return false;
    const backgroundLimit = backgroundCompactionThresholdFor({
      hardLimit: request.hardLimit,
    });
    const autoLimit = automaticCompactionThresholdFor({
      hardLimit: request.hardLimit,
    });
    if (request.tokens < backgroundLimit || request.tokens >= autoLimit) {
      return false;
    }

    const key = `${request.sessionId}:${request.revision}:${request.activeCheckpointId ?? "none"}`;
    if (this.inFlightKey === key) {
      return false;
    }
    if (
      this.candidate &&
      this.candidate.sessionId === request.sessionId &&
      this.candidate.revision === request.revision &&
      this.candidate.activeCheckpointId === request.activeCheckpointId &&
      this.candidate.builtHardLimit <= request.hardLimit
    ) {
      return false;
    }

    this.invalidate("superseded");
    const abortController = new AbortController();
    const runGeneration = ++this.generation;
    this.inFlightAbort = abortController;
    this.inFlightKey = key;

    const promise = (async () => {
      try {
        const checkpoint = await request.build(abortController.signal);
        if (
          this.disposed ||
          abortController.signal.aborted ||
          this.generation !== runGeneration ||
          !checkpoint
        ) {
          return;
        }
        this.candidate = Object.freeze({
          checkpoint,
          sessionId: request.sessionId,
          revision: request.revision,
          activeCheckpointId: request.activeCheckpointId,
          builtHardLimit: request.hardLimit,
          createdAtMs: Date.now(),
        });
      } catch {
        // Background failure is deliberately silent: the 90% / hardLimit
        // inline fallback remains the authoritative safety guard.
      } finally {
        if (this.generation === runGeneration) {
          this.inFlightAbort = undefined;
          this.inFlightPromise = undefined;
          this.inFlightKey = undefined;
        }
      }
    })();

    this.inFlightPromise = promise;
    return true;
  }

  /**
   * Attempt an O(1) atomic swap of a ready candidate checkpoint. Always clears
   * the stored candidate slot so each candidate can be consumed at most once.
   */
  tryConsumeCandidate(
    context: SpeculativeConsumeContext,
  ): SpeculativeConsumeResult | undefined {
    const start = performance.now();
    const candidate = this.candidate;
    this.candidate = undefined;
    if (!candidate) return undefined;

    const matchesSession = candidate.sessionId === context.sessionId;
    const matchesRevision = candidate.revision === context.revision;
    const matchesBase =
      candidate.activeCheckpointId === context.activeCheckpointId;
    const anchorPresent = context.entryIds.has(
      candidate.checkpoint.throughMessageId,
    );
    const fitsBudget = candidate.builtHardLimit <= context.hardLimit;

    if (
      !matchesSession ||
      !matchesRevision ||
      !matchesBase ||
      !anchorPresent ||
      !fitsBudget
    ) {
      this.lastInvalidationReason = !matchesSession
        ? "session_mismatch"
        : !matchesRevision
          ? "revision_mismatch"
          : !matchesBase
            ? "base_checkpoint_mismatch"
            : !anchorPresent
              ? "anchor_missing"
              : "budget_shrank";
      return undefined;
    }

    const swapDurationMs = performance.now() - start;
    this.lastSwapDurationMs = swapDurationMs;
    return {
      checkpoint: candidate.checkpoint,
      swapDurationMs,
    };
  }

  /** Abort any in-flight speculative build and discard any cached candidate. */
  invalidate(reason: string): void {
    this.generation += 1;
    this.lastInvalidationReason = reason;
    if (this.inFlightAbort) {
      this.inFlightAbort.abort();
      this.inFlightAbort = undefined;
    }
    this.inFlightKey = undefined;
    this.inFlightPromise = undefined;
    this.candidate = undefined;
  }

  /** Dispose controller on session close or runtime shutdown. */
  dispose(): void {
    this.disposed = true;
    this.invalidate("disposed");
  }

  /** Await any currently running background build (used by tests and cleanup). */
  async waitForIdle(): Promise<void> {
    while (this.inFlightPromise) {
      await this.inFlightPromise;
    }
  }

  getState(): SpeculativeCompactionState {
    const phase: SpeculativeCompactionPhase = this.inFlightPromise
      ? "building"
      : this.candidate
        ? "ready"
        : "idle";
    return {
      phase,
      hasCandidate: this.candidate !== undefined,
      lastSwapDurationMs: this.lastSwapDurationMs,
      lastInvalidationReason: this.lastInvalidationReason,
    };
  }
}
