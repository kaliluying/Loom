import type { Agent, AgentContext, AgentMessage, AgentTool, PrepareNextTurnContext } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model, Models, Usage } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import type {
  AgentActivity,
  AgentEventEnvelope,
  ContextCompactionFallback,
  ContextCompactionReason,
  ContextCompactionRecord,
  ContextCompactionSettings,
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
  contextBudgetFor,
  contextBudgetLimitsFor,
  retainedUserMessageBudget as computeRetainedUserMessageBudget,
  type ContextBudget,
} from "./context-budget.js";
import type { ContextCalibration, ContextEstimateCalibration } from "./context-calibration.js";
import type { TrustedExtensionRunner } from "./extensions/runner.js";
import type { RuntimeHost } from "./host-client.js";
import { effectiveModelContextWindow } from "./output-cap.js";
import { prepareCompaction } from "./pi-runtime-compaction-plan.js";
import type { compact } from "./pi-runtime-compaction-summary.js";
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
  ShapedPreparation,
} from "./runtime-helpers.js";
import type { RuntimeCompactionHost } from "./runtime-compaction-summary.js";

export function reasoningReplayIdentity(host: RuntimeCompactionHost): ReasoningReplayIdentity {
  const requiresCompletionsReasoningReplay =
    host.model.api === "openai-completions" &&
    (
      host.model.compat as
        | { requiresReasoningContentOnAssistantMessages?: boolean }
        | undefined
    )?.requiresReasoningContentOnAssistantMessages === true;
  return {
    api: host.model.api,
    provider: host.model.provider,
    model: host.model.id,
    requiresCompletionsReasoningReplay,
  };
}


export function liveSessionContext(
  host: RuntimeCompactionHost,
  checkpoint: ContextCompactionRecord | undefined = host.activeCompaction,
): { messages: AgentMessage[] } {
  return buildSessionContext(
    host.entriesWithCompaction(checkpoint),
    host.reasoningReplayIdentity(),
  );
}

/**
 * When the bound model requires DeepSeek-style reasoning replay, keep the
 * last few thinking turns inside opaque checkpoint details so post-compaction
 * context can echo real reasoning without restoring tool-call pairs (#296).
 */

export function retainedReasoningForCheckpoint(
  host: RuntimeCompactionHost,preparation: ShapedPreparation): {
  retainedReasoning?: ReturnType<typeof harvestRetainedReasoning>;
} {
  const compat = host.model.compat as
    | { requiresReasoningContentOnAssistantMessages?: boolean }
    | undefined;
  if (!compat?.requiresReasoningContentOnAssistantMessages) return {};
  const retainedReasoning = harvestRetainedReasoning(
    preparation.messagesToSummarize,
  );
  return retainedReasoning.length > 0 ? { retainedReasoning } : {};
}


export function checkpointDetails(
  host: RuntimeCompactionHost,preparation: ShapedPreparation) {
  return {
    readFiles: [...preparation.fileOps.read].sort(),
    modifiedFiles: [
      ...new Set([
        ...preparation.fileOps.written,
        ...preparation.fileOps.edited,
      ]),
    ].sort(),
  };
}


export function createCheckpoint(
  host: RuntimeCompactionHost,
  preparation: ShapedPreparation,
  throughMessageId: string,
  summary: string,
  usage?: Usage,
  details?: unknown,
): ContextCompactionRecord {
  return {
    id: randomUUID(),
    summary,
    firstKeptMessageId: preparation.firstKeptEntryId,
    throughMessageId,
    tokensBefore: preparation.tokensBefore,
    ...(usage ? { usage } : {}),
    retainedTail: preparation.retainedTail,
    details: host.checkpointDetailsWithGeneration(details),
    providerId: host.provider.id,
    modelId: host.provider.modelId,
    createdAt: nowIso(),
  };
}

/**
 * Stamp the checkpoint with its generation so the context inspector can show
 * how many times a session has been compacted. A non-object `details` value
 * is nested rather than dropped: it belongs to whoever produced it.
 */

export function checkpointDetailsWithGeneration(
  host: RuntimeCompactionHost,details: unknown): unknown {
  const base =
    details && typeof details === "object" && !Array.isArray(details)
      ? (details as Record<string, unknown>)
      : details === undefined
        ? {}
        : { value: details };
  return {
    ...base,
    generation: host.activeCompaction
      ? checkpointGeneration(host.activeCompaction.details) + 1
      : 1,
  };
}

/**
 * Build the checkpoint a failed compaction installs: the summary it was
 * carrying forward, a recovery notice, and the real recent window of the range
 * it could not summarize (ADR 0049, issue #827).
 *
 * The window, not the notice, is what makes this checkpoint usable: with no
 * fresh summary it is the only thing carrying the range forward, so the
 * continuation text names it as the tail of the turn instead of presenting one
 * leftover user line as the whole job.
 */

export function createFallbackCheckpoint(
  host: RuntimeCompactionHost,
  preparation: ShapedPreparation,
  throughMessageId: string,
  maxSummaryChars: number,
  retentionMode: CompactionRetentionMode,
  budget: ContextBudget,
  failureReason: CompactionFailureReason,
): ContextCompactionRecord {
  const previousSummary = preparation.previousSummary
    ? boundedText(
        preparation.previousSummary,
        Math.min(COMPACTION_FALLBACK_MAX_SUMMARY_CHARS, maxSummaryChars),
      )
    : COMPACTION_FALLBACK_NO_SUMMARY;
  const continuation =
    retentionMode === "active_turn"
      ? "The provider is continuing the active turn: the recent messages carried below are the tail of that turn and the carried summary is the older history. Continue the work they describe."
      : "The previous turn is complete. Treat this summary and the recent messages below as historical context; the next user message is the only new task to execute.";
  const summary = [
    previousSummary,
    COMPACTION_FALLBACK_MARKER,
    "The automatic summary request did not complete. Older messages before this checkpoint are omitted from the next model request.",
    `The complete transcript remains available in the session. ${continuation}`,
  ].join("\n\n");
  const retainedTail = host.fallbackRetainedTail(
    preparation,
    budget,
    maxSummaryChars,
    retentionMode,
  );
  return host.createCheckpoint(
    {
      ...preparation,
      retainedTail,
    },
    throughMessageId,
    summary,
    undefined,
    {
      ...host.checkpointDetails(preparation),
      fallback: "retained_tail" satisfies ContextCompactionFallback,
      failureCode: "CONTEXT_COMPACTION_FAILED",
      failureReason,
      retainedTailMode: retentionMode,
      // The shape tells a rebuild to replay the whole window. Without it a
      // restored checkpoint narrows the tail back to one user message, which
      // is the defect this window exists to fix (#827).
      retainedTailShape: COMPACTION_RETAINED_TAIL_SHAPE,
      retainedTailCount: retainedTail.length,
      ...host.retainedReasoningForCheckpoint(preparation),
    },
  );
}

/**
 * The recent window a fallback retains. Bounded by the keep-recent target so a
 * failure never carries more history than a successful checkpoint would, and
 * by what the safe budget leaves once the carried-forward summary and the
 * recovery notice are paid for — `persistCheckpoint` re-estimates the installed
 * context, and an oversized fallback would fail the run outright.
 */

export async function persistCheckpoint(
  host: RuntimeCompactionHost,
  checkpoint: ContextCompactionRecord,
  reason: ContextCompactionReason,
  willRetry: boolean,
  mustFitSafeBudget: boolean,
  fallback?: ContextCompactionFallback,
): Promise<CheckpointPersistResult> {
  const systemMessage = systemTranscriptCheckpoint(host.agent.state.messages);
  checkpoint = {
    ...checkpoint,
    details: { ...(isRecord(checkpoint.details) ? checkpoint.details : {}), ...(systemMessage ? { systemMessageJson: JSON.stringify(systemMessage) } : {}) },
  };
  const compactedBudget = host.contextBudget(
    host.liveSessionContext(checkpoint).messages,
  );
  if (
    mustFitSafeBudget &&
    compactedBudget.tokens >= compactedBudget.hardLimit
  ) {
    return "oversized";
  }
  if (host.compactionAborted || host.runCancelled || host.disposed) {
    return "failed";
  }
  try {
    await host.host.call("session.appendCompaction", {
      sessionId: host.sessionId,
      compaction: checkpoint,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    host.emitCompactionFailure(reason, checkpoint.tokensBefore, message);
    return "failed";
  }
  if (host.compactionAborted || host.runCancelled || host.disposed) {
    return "failed";
  }

  host.activeCompaction = checkpoint;
  host.cacheContextRevision += 1;
  host.cacheWarmer.cancel("context compacted");
  host.cacheTracker.reset();
  host.reasoningDropTracker.reset();
  host.pendingTransformReasoningDrops = [];
  // A new window means both reminders are available again, matching Codex
  // resetting its `claim_*` flags when the context window turns over.
  host.contextReminderClaimed = false;
  host.contextFallbackReminderClaimed = false;
  host.agent.state.messages = host.liveSessionContext().messages;
  for (const message of host.agent.state.messages) {
    if (message.role === "system") host.systemJournal.remember(message, checkpoint.id);
  }
  host.emit({
    type: "compaction_end",
    reason,
    ok: true,
    tokensBefore: checkpoint.tokensBefore,
    firstKeptMessageId: checkpoint.firstKeptMessageId,
    willRetry,
    ...(fallback ? { fallback } : {}),
    mark: contextCompactionMark(checkpoint),
  });
  return "persisted";
}


export async function buildCheckpoint(
  host: RuntimeCompactionHost,
  signal: AbortSignal,
  retentionMode: CompactionRetentionMode,
): Promise<CheckpointBuild> {
  host.compactionDiagnosticBudget = undefined;
  const entries = host.entriesWithCompaction();
  const context = buildSessionContext(entries, host.reasoningReplayIdentity());
  const budget = host.contextBudget(context.messages);
  const preparation = host.prepareCompactionInput(
    entries,
    budget,
    host.retainedUserMessageBudget(budget),
    retentionMode,
  );
  if (!preparation.ok || !preparation.value) {
    host.emitCompactionFailureDiagnostic(
      randomUUID(),
      preparation.ok ? "no_new_history" : "summary_budget",
      undefined,
      preparation.ok ? "No new context is available to compact" : preparation.error,
      {
        requestShape: "not_sent",
        hardLimit: budget.hardLimit,
        outputBudget: compactionSummaryOutputBudget({
          requestHeadroom: budget.requestHeadroom,
          modelMaxTokens: host.model.maxTokens,
        }),
        plannedChunks: 0,
      },
    );
    return {
      ok: false,
      entries,
      budget,
      message: preparation.ok
        ? "No new context is available to compact"
        : preparation.error.message,
      failureReason: "no_new_history",
      recoverable: true,
    };
  }

  if (host.compactionStrategy === "fresh_window") {
    return host.buildRolloverCheckpoint(entries, budget, preparation.value);
  }

  const summaryInput = host.fitSummaryInputToBudget(preparation.value, budget);
  // No single prompt fits. The range is summarized in chunks instead of giving
  // up on the model: only a range that cannot be planned at all — empty, or
  // needing more requests than the planner allows — still falls back (#827).
  const chunks = summaryInput
    ? undefined
    : host.planSummaryRequests(preparation.value, budget);
  host.compactionDiagnosticBudget = {
    hardLimit: budget.hardLimit,
    outputBudget: compactionSummaryOutputBudget({
      requestHeadroom: budget.requestHeadroom,
      modelMaxTokens: host.model.maxTokens,
    }),
    plannedChunks: chunks?.length ?? 1,
  };
  if (!summaryInput && !chunks) {
    host.emitCompactionFailureDiagnostic(
      randomUUID(),
      "summary_budget",
      preparation.value.tokensBefore,
      "Compaction summary input exceeds the safe model budget",
      {
        requestShape: "not_sent",
        hardLimit: budget.hardLimit,
        outputBudget: compactionSummaryOutputBudget({
          requestHeadroom: budget.requestHeadroom,
          modelMaxTokens: host.model.maxTokens,
        }),
        plannedChunks: 0,
      },
    );
    return {
      ok: false,
      entries,
      budget,
      preparation: preparation.value,
      tokensBefore: preparation.value.tokensBefore,
      message: "Compaction summary input exceeds the safe model budget",
      failureReason: "summary_budget",
      recoverable: true,
    };
  }

  let result: Awaited<ReturnType<typeof compact>>;
  try {
    result = summaryInput
      ? await host.generateCompaction(summaryInput, signal)
      : await host.generateChunkedCompaction(
          preparation.value,
          chunks!,
          signal,
        );
  } catch (error) {
    return {
      ok: false,
      entries,
      budget,
      preparation: preparation.value,
      tokensBefore: preparation.value.tokensBefore,
      message: error instanceof Error ? error.message : String(error),
      failureReason: "summary_provider",
      recoverable: !signal.aborted,
    };
  }
  if (!result.ok) {
    return {
      ok: false,
      entries,
      budget,
      preparation: preparation.value,
      tokensBefore: preparation.value.tokensBefore,
      message: result.error.message,
      failureReason: "summary_provider",
      recoverable: result.error.code !== "aborted",
    };
  }

  const throughMessageId = host.fullEntries.at(-1)?.id;
  if (!throughMessageId) {
    return {
      ok: false,
      entries,
      budget,
      preparation: preparation.value,
      tokensBefore: result.value.tokensBefore,
      message: "Compaction has no durable transcript boundary",
      recoverable: false,
    };
  }
  return {
    ok: true,
    entries,
    budget,
    preparation: preparation.value,
    checkpoint: host.createCheckpoint(
      preparation.value,
      throughMessageId,
      result.value.summary,
      result.value.usage,
      {
        ...(isRecord(result.value.details) ? result.value.details : {}),
        strategy: "summary" satisfies CompactionStrategy,
        retainedTailMode: retentionMode,
        ...host.retainedReasoningForCheckpoint(preparation.value),
      },
    ),
  };
}

/**
 * Roll the context over without summarizing it, the way Codex's token-budget
 * compaction does. No model request, so nothing here can fail on the provider
 * and the ADR 0049 summary fallback has nothing to catch. The rest of the
 * lifecycle is shared with the summary family: this still produces a durable
 * checkpoint, a `compaction_end`, and everything the user sees.
 */

export function buildRolloverCheckpoint(
  host: RuntimeCompactionHost,
  entries: Entry[],
  budget: ContextBudget,
  preparation: ShapedPreparation,
): CheckpointBuild {
  const throughMessageId = host.fullEntries.at(-1)?.id;
  if (!throughMessageId) {
    return {
      ok: false,
      entries,
      budget,
      preparation,
      tokensBefore: preparation.tokensBefore,
      message: "Compaction has no durable transcript boundary",
      recoverable: false,
    };
  }
  // Codex clears history outright. Retaining nothing is the point of this
  // family: it buys the whole window back instead of a summary's worth.
  const rollover: ShapedPreparation = { ...preparation, retainedTail: [] };
  return {
    ok: true,
    entries,
    budget,
    preparation: rollover,
    checkpoint: host.createCheckpoint(
      rollover,
      throughMessageId,
      CONTEXT_ROLLOVER_SUMMARY,
      undefined,
      {
        ...host.checkpointDetails(rollover),
        strategy: "fresh_window" satisfies CompactionStrategy,
        retainedTailMode: "completed_turn" satisfies CompactionRetentionMode,
      },
    ),
  };
}

/**
 * Install an already-generated checkpoint on the blocking path. The budget
 * recheck inside `persistCheckpoint` runs against the current transcript, so
 * a checkpoint built earlier is still validated against what it would
 * actually produce now.
 */
