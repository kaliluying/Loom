import type { Agent, AgentContext, AgentLoopTurnUpdate, AgentMessage, AgentTool, PrepareNextTurnContext } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model, Models, Usage } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import type {
  AgentActivity,
  AgentEventEnvelope,
  ContextCompactionFallback,
  ContextCompactionReason,
  ContextCompactionRecord,
  ContextCompactionSettings,
  MessageUsage,
  SessionThinkingLevel,
} from "@loom/shared";
import { checkpointGeneration, contextCompactionMark } from "@loom/shared";
import { isRecord, nowIso, timestampMs, toJsonValue, truncateTextWithMarker, usageFromPi } from "./agent-messages.js";
import type { CompactionRequestShape } from "./compaction-diagnostics.js";
import {
  COMPACTION_FALLBACK_KEEP_RECENT_RATIO,
  COMPACTION_FALLBACK_MARKER,
  COMPACTION_FALLBACK_MAX_SUMMARY_CHARS,
  COMPACTION_FALLBACK_NOTICE_TOKENS,
  COMPACTION_FALLBACK_NO_SUMMARY,
  CONTEXT_FALLBACK_REMINDER_TOKENS,
  CONTEXT_REMINDER_MAX_TOKENS,
  CONTEXT_REMINDER_MIN_TOKENS,
  CONTEXT_REMINDER_RATIO,
  CONTEXT_ROLLOVER_SUMMARY,
  boundedText,
  compactionEnabled,
  contextBudgetReminder,
  contextFallbackReminder,
  emptyFileOps,
  stripCompactionFallbackNotice,
  turnAbortedError,
  type CompactionStrategy,
} from "./compaction-policy.js";
import {
  COMPACTION_SUMMARY_RETRY_POLICY,
  addSummaryUsage,
  compactionSummaryInputLimit,
  compactionSummaryOutputBudget,
  estimateSummaryPromptTokens,
  planSummaryChunks,
  reduceSummaryInput,
} from "./compaction-summary-input.js";
import {
  CHECKPOINT_TRUNCATION_MARKER,
  COMPACTION_RETAINED_TAIL_SHAPE,
  compactionRetentionMode,
  retainedTailForContext,
  selectRecentTail,
  selectRetainedUserMessages,
  type CompactionRetentionMode,
} from "./compaction-tail.js";
import { withCompactionRequestHeaders } from "./compaction-request.js";
import {
  automaticCompactionThresholdFor,
  backgroundCompactionThresholdFor,
  contextBudgetFor,
  contextBudgetLimitsFor,
  retainedUserMessageBudget as computeRetainedUserMessageBudget,
  type ContextBudget,
} from "./context-budget.js";
import {
  READ_AGED_OBSERVATION_TOOL_NAME,
  applyObservationAging,
  buildReadAgedObservationTool,
  disposeHostObservationStore,
  hasAgeableToolOutputs,
  hostHasAgedObservations,
  observationStoreFor,
  readAgedObservation,
} from "./observation-aging.js";
export {
  applyObservationAging,
  buildReadAgedObservationTool,
  observationStoreFor,
  readAgedObservation,
};
import { buildCacheFriendlySystemPrompt } from "./prompt-prefix-layout.js";
import { SpeculativeCompactionController } from "./speculative-compaction.js";
import type { ContextCalibration, ContextEstimateCalibration } from "./context-calibration.js";
import type { TrustedExtensionRunner } from "./extensions/runner.js";
import type { RuntimeHost } from "./host-client.js";
import { effectiveModelContextWindow, estimateOutputCapInputTokens } from "./output-cap.js";
import { prepareCompaction } from "./pi-runtime-compaction-plan.js";
import { compact } from "./pi-runtime-compaction-summary.js";
import { ESTIMATED_TEXT_CHARS_PER_TOKEN, estimateContextTokens, estimateTokens } from "./pi-runtime-estimates.js";
import { convertToLlm } from "./pi-runtime-messages.js";
import type { CompactionEntry, CompactionPreparation, CompactionSettings, Entry, MessageEntry } from "./pi-runtime-types.js";
import type { PromptCacheWarmer } from "./prompt-cache-warmer.js";
import { apiBindingForProviderModel, type RuntimeProviderConfig } from "./provider-binding.js";
import { alignRetainedReasoningIdentity, harvestRetainedReasoning, type ReasoningReplayIdentity } from "./reasoning-replay.js";
import { buildSessionContext } from "./session-context.js";
import { CONTEXT_BUDGET_SECTION, syncSystemSections, systemPromptContent, systemTranscriptCheckpoint } from "./system-transcript.js";
import type { SystemTranscriptJournal } from "./system-transcript-journal.js";
import { agentThinkingLevel } from "./thinking-level.js";
import {
  detectTransformReasoningDrops,
  promptTokensFromUsage,
  type SessionCacheTracker,
  type SessionReasoningDropTracker,
} from "./turn-diagnostics.js";
import type { ReasoningDropDiagnostic } from "@loom/shared";
import type {
  CheckpointBuild,
  CheckpointPersistResult,
  CompactionFailureReason,
  CheckpointBuildSuccess,
  ShapedPreparation,
} from "./runtime-helpers.js";
import type { RuntimeCompactionHost } from "./runtime-compaction-summary.js";

const speculativeControllers = new WeakMap<
  RuntimeCompactionHost,
  SpeculativeCompactionController
>();

function speculativeControllerFor(
  host: RuntimeCompactionHost,
): SpeculativeCompactionController {
  let controller = speculativeControllers.get(host);
  if (!controller) {
    controller = new SpeculativeCompactionController();
    speculativeControllers.set(host, controller);
  }
  return controller;
}

/** Invalidate any pending speculative pre-compaction for this runtime host. */
export function invalidateSpeculativeCompaction(
  host: RuntimeCompactionHost,
  reason: string,
): void {
  speculativeControllers.get(host)?.invalidate(reason);
}

/** Dispose speculative pre-compaction state and aged observation store on runtime shutdown. */
export function disposeSpeculativeCompaction(
  host: RuntimeCompactionHost,
): void {
  speculativeControllers.get(host)?.dispose();
  speculativeControllers.delete(host);
  disposeHostObservationStore(host);
}

export function setCompactionSettings(
  host: RuntimeCompactionHost,settings?: ContextCompactionSettings): void {
  const nextEnabled = compactionEnabled(settings);
  host.pendingModelCompaction = false;
  if (nextEnabled === host.compactionEnabled) return;
  host.compactionEnabled = nextEnabled;
  if (!nextEnabled) invalidateSpeculativeCompaction(host, "disabled");
  host.rebuildToolCatalog();
  host.setAgentTools(host.activeTools());
}


export function contextBudget(
  host: RuntimeCompactionHost,messages: AgentMessage[]): ContextBudget {
  const budget = contextBudgetFor(host.model, messages);
  // Calibration learns from message usage; the output-cap estimator adds the
  // active system prompt and tool schemas that the provider also receives.
  // Taking the larger full-request estimate avoids double-counting overhead
  // once unanchored calibration has learned it, while keeping that overhead as
  // a hard floor before the first usable sample.
  const calibratedMessageTokens = host.contextCalibration.correct(
    estimateContextTokens(messages, host.model),
  );
  const requestTokens = estimateOutputCapInputTokens(
    {
      messages: messages.filter(
        (message): message is Extract<AgentMessage, { content: unknown }> =>
          message.role !== "system" && "content" in message,
      ),
      ...(typeof host.agent.state.systemPrompt === "string"
        ? { systemPrompt: host.agent.state.systemPrompt }
        : {}),
      tools: host.declaredTools(),
    },
    host.model,
  );
  return {
    ...budget,
    tokens: Math.max(calibratedMessageTokens, requestTokens),
  };
}

/**
 * Fold one provider report into the estimate calibration.
 *
 * Only a completed, non-aborted response is a measurement: a failed stream
 * never carried the request, and counting one would teach the estimator from
 * a request the provider rejected. The pair is recorded against the estimate
 * parked by `streamFn`, which describes the same context.
 *
 * The measured value is the request side only (`input + cacheRead +
 * cacheWrite`): the response's own output is not in the projection the parked
 * estimate described, and it becomes part of the *next* request's anchor.
 */

export function recordContextCalibration(
  host: RuntimeCompactionHost,
  usage: MessageUsage | undefined,
  unusable: boolean,
): void {
  const estimate = host.inFlightContextEstimate;
  host.inFlightContextEstimate = undefined;
  if (!estimate || unusable || !usage) return;
  const realRequestTokens =
    usage.inputTokens +
    (usage.cacheReadTokens ?? 0) +
    (usage.cacheWriteTokens ?? 0);
  if (realRequestTokens <= 0) return;
  const anchored =
    estimate.lastUsageIndex !== null && estimate.usageTokens > 0;
  if (anchored) {
    host.contextCalibration.recordAnchored(
      estimate.usageTokens,
      estimate.trailingTokens,
      realRequestTokens,
    );
  } else {
    host.contextCalibration.recordUnanchored(
      Math.max(0, Math.round(estimate.tokens)),
      realRequestTokens,
    );
  }
}


export function automaticCompactionNeeded(
  host: RuntimeCompactionHost,
  additionalMessages: AgentMessage[] = [],
): boolean {
  const context = host.liveSessionContext();
  const messages = [...context.messages, ...additionalMessages];
  const budget = host.contextBudget(messages);
  return (
    host.compactionEnabled &&
    budget.tokens >= automaticCompactionThresholdFor(budget)
  );
}


export function automaticCompactionWouldExceedHardLimit(
  host: RuntimeCompactionHost,
  additionalMessages: AgentMessage[] = [],
): boolean {
  const context = host.liveSessionContext();
  const messages = [...context.messages, ...additionalMessages];
  const budget = host.contextBudget(messages);
  return budget.tokens >= budget.hardLimit;
}


export function retainedUserMessageBudget(
  host: RuntimeCompactionHost,budget: ContextBudget): number {
  return computeRetainedUserMessageBudget(budget);
}

/**
 * Prepare a checkpoint in Codex's shape: the summary covers every message
 * since the previous boundary, and the only messages carried past the
 * boundary are the latest user message only when the provider is still
 * continuing the same turn. A completed turn carries no naked historical
 * user messages into the next task.
 *
 * pi's cut point is still what marks the boundary, but the split it produces
 * is folded back together (see `codexShapedPreparation`), so
 * `budget.keepRecentTokens` no longer decides what survives — it only decides
 * which messages pi attributes file operations to.
 */

export function rebuiltAgentContext(host: RuntimeCompactionHost): AgentContext {
  const messages = host.liveSessionContext().messages;
  const tools = host.declaredTools();
  host.setAgentMessages(messages);
  host.setAgentTools(tools);
  return {
    // The loop owns its context array. pi appends every streamed assistant
    // message and every tool result to the context it was handed, and its own
    // `message_end` listener appends the same message object to
    // `state.messages`; handing over the live array makes both land in one
    // array, so every message of a run's later iterations is stored twice.
    // The next turn is then built from that array, and the duplicate of an
    // assistant message that carries text plus a tool call survives the
    // request guard as a text-only clone sitting between the call and the
    // result answering it. pi-ai then closes the still-pending call with a
    // synthesized "No result provided" output next to the real one — two
    // outputs for one call id, which the provider rejects (D620).
    // `createContextSnapshot()` copies for the same reason.
    messages: [...host.agent.state.messages],
    tools,
    systemPrompt: host.agent.state.systemPrompt,
  } as AgentContext;
}

/**
 * Shape the next in-run assistant turn. pi 0.84.4+ calls this only after
 * `shouldStopAfterTurn` and queued-message checks decide the loop will start
 * another assistant turn, including between a tool batch and the follow-up
 * model request. A new user prompt compacts separately in `prompt()` via
 * `automaticCompactionNeeded`, because that first turn does not go through
 * this hook.
 */

export async function prepareNextTurn(
  host: RuntimeCompactionHost,
  turn: PrepareNextTurnContext,
  _signal?: AbortSignal,
): Promise<AgentLoopTurnUpdate> {
  let context = host.rebuiltAgentContext();
  const aging = hasAgeableToolOutputs(context.messages)
    ? await applyObservationAging(host, context.messages)
    : undefined;
  if ((aging && aging.agedCount > 0) || hostHasAgedObservations(host)) {
    const existingTools = context.tools ?? [];
    const hasReadTool = existingTools.some(
      (tool) => tool.name === READ_AGED_OBSERVATION_TOOL_NAME,
    );
    context = {
      ...context,
      ...(aging && aging.agedCount > 0 ? { messages: aging.messages } : {}),
      ...(!hasReadTool
        ? { tools: [...existingTools, buildReadAgedObservationTool(host)] }
        : {}),
    };
  }
  const budget = host.contextBudget(context.messages);
  const hardLimitReached = budget.tokens >= budget.hardLimit;
  if (!host.compactionEnabled) {
    host.pendingModelCompaction = false;
    if (hardLimitReached) {
      throw new Error(
        "CONTEXT_TOO_LARGE: context exceeds the safe model budget while automatic compaction is disabled",
      );
    }
    return { context };
  }

  const automaticThresholdReached =
    budget.tokens >= automaticCompactionThresholdFor(budget);
  const speculative = speculativeControllerFor(host);
  const retentionMode: CompactionRetentionMode =
    (turn.toolResults?.length ?? 0) > 0 ||
    turn.message?.stopReason === "toolUse"
      ? "active_turn"
      : "completed_turn";
  // Compact deterministically before the request approaches the hard limit.
  // `new_context` remains an optional earlier model request.
  const modelRequested = host.pendingModelCompaction;
  host.pendingModelCompaction = false;
  if (!automaticThresholdReached && !modelRequested) {
    if (budget.tokens >= backgroundCompactionThresholdFor(budget)) {
      speculative.schedule({
        sessionId: host.sessionId,
        revision: host.cacheContextRevision,
        activeCheckpointId: host.activeCompaction?.id,
        tokens: budget.tokens,
        hardLimit: budget.hardLimit,
        build: async (signal) => {
          const result = await host.buildCheckpoint(signal, retentionMode);
          return result.ok ? result.checkpoint : undefined;
        },
      });
    }
    return { context: host.withContextBudgetReminder(context, budget) };
  }

  let compacted = false;
  if (!modelRequested) {
    const entryIds = new Set(host.fullEntries.map((entry) => entry.id));
    const swapped = speculative.tryConsumeCandidate({
      sessionId: host.sessionId,
      revision: host.cacheContextRevision,
      activeCheckpointId: host.activeCompaction?.id,
      entryIds,
      hardLimit: budget.hardLimit,
    });
    if (swapped) {
      const persisted = await host.persistCheckpoint(
        swapped.checkpoint,
        "threshold",
        false,
        hardLimitReached,
      );
      compacted = persisted === "persisted";
    }
  }
  if (!compacted) {
    speculative.invalidate("inline_compaction");
    compacted = await host.runCompaction(
      "threshold",
      false,
      retentionMode,
    );
  }
  if (!compacted) {
    if (!hardLimitReached) return { context };
    // A user Stop that lands during the checkpoint aborts the compaction;
    // pi's loop is already aborting, so surface it as the abort it is.
    if (host.compactionAborted) {
      throw new Error("Turn aborted while compacting context");
    }
    // Continuing would immediately issue the provider request that this
    // guard exists to prevent. The Agent wrapper converts this failure to
    // the normal error/agent_end event sequence.
    throw new Error(
      "CONTEXT_COMPACTION_FAILED: unable to create a checkpoint before the next model request",
    );
  }
  context = host.rebuiltAgentContext();
  const postCompactionBudget = host.contextBudget(context.messages);
  if (postCompactionBudget.tokens >= postCompactionBudget.hardLimit) {
    throw new Error(
      "CONTEXT_COMPACTION_FAILED: checkpoint remained above the safe model context budget",
    );
  }
  return { context };
}

/** A replaceable reminder section expires when compaction opens a new window. */

export function withContextBudgetReminder(
  host: RuntimeCompactionHost,
  context: AgentContext,
  budget: ContextBudget,
): AgentContext {
  const remaining = Math.max(0, budget.hardLimit - budget.tokens);
  const reminder = host.claimContextBudgetReminder(remaining, budget);
  if (!reminder) return context;
  const legacyContext = context as AgentContext & { systemPrompt?: string };
  const systemPrompt =
    typeof legacyContext.systemPrompt === "string"
      ? buildCacheFriendlySystemPrompt({
          stableInstructions: legacyContext.systemPrompt,
          volatileMetadata: [reminder],
        }).fullPrompt
      : undefined;
  return {
    ...context,
    ...(systemPrompt ? { systemPrompt } : {}),
    messages: [
      ...context.messages,
      { role: "system", content: "", sections: { [CONTEXT_BUDGET_SECTION]: reminder }, timestamp: Date.now() },
    ],
  } as AgentContext;
}


export function claimContextBudgetReminder(
  host: RuntimeCompactionHost,
  remaining: number,
  budget: ContextBudget,
): string | undefined {
  if (
    remaining <= CONTEXT_FALLBACK_REMINDER_TOKENS &&
    !host.contextFallbackReminderClaimed
  ) {
    host.contextFallbackReminderClaimed = true;
    // The first tier is pointless once the second has fired.
    host.contextReminderClaimed = true;
    return contextFallbackReminder();
  }
  const threshold = Math.min(
    CONTEXT_REMINDER_MAX_TOKENS,
    Math.max(
      CONTEXT_REMINDER_MIN_TOKENS,
      Math.floor(budget.hardLimit * CONTEXT_REMINDER_RATIO),
    ),
  );
  if (remaining > threshold || host.contextReminderClaimed) return undefined;
  host.contextReminderClaimed = true;
  return contextBudgetReminder(remaining);
}


export async function runCompaction(
  host: RuntimeCompactionHost,
  reason: ContextCompactionReason,
  willRetry: boolean,
  retentionMode: CompactionRetentionMode = "completed_turn",
): Promise<boolean> {
  if (host.compactionInProgress) return false;
  host.compactionInProgress = true;
  host.compactionAborted = false;
  const previous = host.agentActivity;
  host.setAgentActivity({
    phase: "compacting",
    since: Date.now(),
    reason,
  });
  try {
    const runner = host.extensionRunner;
    if (runner?.hasHandlers("session_before_compact")) {
      const decision = await runner.emit<{ cancel?: boolean }>(
        "session_before_compact",
        { type: "session_before_compact", reason, retentionMode },
        (acc, next) => (acc?.cancel ? acc : next),
      );
      if (decision?.cancel) return false;
    }
    const compacted = await host.performCompaction(reason, willRetry, retentionMode);
    if (runner) {
      void runner.emit(compacted ? "session_compact" : "session_compact_failed", {
        type: compacted ? "session_compact" : "session_compact_failed",
        reason,
        aborted: host.compactionAbort?.signal.aborted === true,
      });
    }
    return compacted;
  } finally {
    host.compactionAbort = undefined;
    host.compactionInProgress = false;
    if (host.agentActivity?.phase === "compacting") {
      if (previous && previous.phase !== "compacting") {
        host.setAgentActivity(previous);
      } else {
        host.clearAgentActivity();
      }
    }
  }
}


export function emitCompactionFailure(
  host: RuntimeCompactionHost,
  reason: ContextCompactionReason,
  tokensBefore: number | undefined,
  message: string,
): void {
  // A checkpoint cut short by the user's Stop is not a failed compaction;
  // it reports under the abort code so the turn reads as stopped.
  const aborted = host.compactionAborted;
  host.emit({
    type: "compaction_end",
    reason,
    ok: false,
    ...(tokensBefore !== undefined ? { tokensBefore } : {}),
    willRetry: false,
    error: aborted
      ? { code: "TURN_ABORTED", message: "Context compaction was stopped" }
      : { code: "CONTEXT_COMPACTION_FAILED", message },
  });
}


export function emitCompactionDiagnostic(
  host: RuntimeCompactionHost,
  kind: "compaction_failure" | "compaction_shape" | "cache_warming" | "turn_diagnostics",
  requestId: string,
  data: Record<string, unknown>,
): void {
  host.onDiagnostic({
    kind,
    sessionId: host.sessionId,
    ...(host.turnId ? { turnId: host.turnId } : {}),
    requestId,
    data,
  });
}


export function emitCompactionFailureDiagnostic(
  host: RuntimeCompactionHost,
  requestId: string,
  reason: CompactionFailureReason,
  tokensBefore: number | undefined,
  error: unknown,
  extra: Record<string, unknown> = {},
): void {
  if (!host.compactionShapeLogged) {
    host.emitCompactionDiagnostic("compaction_shape", requestId, {
      requestShape: extra.requestShape ?? "unobserved",
      ...(host.compactionRequestShape ?? {}),
    });
    host.compactionShapeLogged = true;
  }
  const candidate = error as {
    code?: unknown;
    details?: { providerStatus?: unknown; requestId?: unknown };
  };
  host.emitCompactionDiagnostic("compaction_failure", requestId, {
    provider: host.provider.id,
    model: host.provider.modelId,
    reason,
    ...(typeof candidate.code === "string" ? { errorCode: candidate.code } : {}),
    ...(typeof candidate.details?.providerStatus === "number"
      ? { httpStatus: candidate.details.providerStatus }
      : {}),
    ...(typeof candidate.details?.requestId === "string"
      ? { upstreamRequestId: candidate.details.requestId }
      : {}),
    ...(tokensBefore !== undefined ? { tokensBefore } : {}),
    ...(host.compactionDiagnosticBudget ?? {}),
    ...extra,
  });
}



export async function recoverCompactionFailure(
  host: RuntimeCompactionHost,
  entries: Entry[],
  budget: ContextBudget,
  reason: ContextCompactionReason,
  willRetry: boolean,
  preparation: ShapedPreparation | undefined,
  failureMessage: string,
  retentionMode: CompactionRetentionMode,
  failureReason: CompactionFailureReason = "summary_provider",
): Promise<boolean> {
  if (reason === "manual") {
    host.emitCompactionFailure(
      reason,
      preparation?.tokensBefore,
      failureMessage,
    );
    return false;
  }

  const fallbackPreparation = host.fallbackPreparation(
    entries,
    budget,
    preparation,
    retentionMode,
  );
  if (!fallbackPreparation) {
    host.emitCompactionFailure(reason, undefined, failureMessage);
    return false;
  }
  const throughMessageId = host.fullEntries.at(-1)?.id;
  if (!throughMessageId) {
    host.emitCompactionFailure(
      reason,
      fallbackPreparation.tokensBefore,
      "Compaction has no durable transcript boundary",
    );
    return false;
  }

  const checkpoint = host.createFallbackCheckpoint(
    fallbackPreparation,
    throughMessageId,
    Math.max(
      256,
      Math.min(
        COMPACTION_FALLBACK_MAX_SUMMARY_CHARS,
        Math.floor(budget.hardLimit * 0.75),
      ),
    ),
    retentionMode,
    budget,
    failureReason,
  );
  const persisted = await host.persistCheckpoint(
    checkpoint,
    reason,
    willRetry,
    true,
    "retained_tail",
  );
  if (persisted === "persisted") return true;
  if (persisted === "oversized") {
    host.emitCompactionFailure(
      reason,
      checkpoint.tokensBefore,
      "Automatic context recovery could not reduce the retained context below the safe model budget",
    );
  }
  return false;
}


export async function installCheckpoint(
  host: RuntimeCompactionHost,
  build: CheckpointBuildSuccess,
  reason: ContextCompactionReason,
  willRetry: boolean,
  retentionMode: CompactionRetentionMode,
): Promise<boolean> {
  const mustFitSafeBudget =
    reason === "overflow" || build.budget.tokens >= build.budget.hardLimit;
  const persisted = await host.persistCheckpoint(
    build.checkpoint,
    reason,
    willRetry,
    mustFitSafeBudget,
  );
  if (persisted === "persisted" || persisted === "failed") {
    return persisted === "persisted";
  }
  return await host.recoverCompactionFailure(
    build.entries,
    build.budget,
    reason,
    willRetry,
    build.preparation,
    "The checkpoint did not reduce context below the safe request budget",
    retentionMode,
    "checkpoint_oversized",
  );
}


export async function performCompaction(
  host: RuntimeCompactionHost,
  reason: ContextCompactionReason,
  willRetry: boolean,
  retentionMode: CompactionRetentionMode,
): Promise<boolean> {
  host.emit({ type: "compaction_start", reason });
  host.compactionAbort = new AbortController();
  let build: CheckpointBuild;
  try {
    build = await host.buildCheckpoint(host.compactionAbort.signal, retentionMode);
  } finally {
    host.compactionAbort = undefined;
  }
  if (!build.ok) {
    if (!build.recoverable) {
      host.emitCompactionFailure(reason, build.tokensBefore, build.message);
      return false;
    }
    return await host.recoverCompactionFailure(
      build.entries,
      build.budget,
      reason,
      willRetry,
      build.preparation,
      build.message,
      retentionMode,
      build.failureReason ?? "summary_provider",
    );
  }
  return await host.installCheckpoint(build, reason, willRetry, retentionMode);
}


export async function compactManually(host: RuntimeCompactionHost): Promise<void> {
  if (host.disposed) throw new Error("runtime disposed");
  if (host.agent.state.isStreaming || host.compactionInProgress) {
    throw Object.assign(new Error("session already has an active turn"), {
      errorCode: "AGENT_BUSY",
    });
  }
  try {
    const ok = await host.runCompaction("manual", false);
    if (!ok) {
      throw Object.assign(new Error("context compaction failed"), {
        errorCode: "CONTEXT_COMPACTION_FAILED",
      });
    }
  } finally {
    if (host.agentActivity?.phase === "compacting") host.clearAgentActivity();
  }
}

/**
 * Fold pi-ai hostedSearch content blocks and message citations into the
 * current assistant bubble as `UiMessage.hostedSearch`, emitting a
 * full-frame message_update when the normalized state actually changed.
 * Search state transitions are low frequency, so a full frame costs less
 * than teaching every delta path about the field.
 */
