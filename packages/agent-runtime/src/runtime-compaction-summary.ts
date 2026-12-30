import type { Agent, AgentContext, AgentMessage, AgentTool, PrepareNextTurnContext } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model, Models, Usage, UserMessage } from "@earendil-works/pi-ai";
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
import { compact } from "./pi-runtime-compaction-summary.js";
import { ESTIMATED_TEXT_CHARS_PER_TOKEN, estimateContextTokens, estimateTokens } from "./pi-runtime-estimates.js";
import { convertToLlm } from "./pi-runtime-messages.js";
import type { CompactionEntry, CompactionPreparation, CompactionSettings, Entry, MessageEntry } from "./pi-runtime-types.js";
import type { PromptCacheWarmer } from "./prompt-cache-warmer.js";
import { apiBindingForProviderModel, type RuntimeProviderConfig } from "./provider-binding.js";
import { alignRetainedReasoningIdentity, type harvestRetainedReasoning, type ReasoningReplayIdentity } from "./reasoning-replay.js";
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

export interface RuntimeCompactionHost {
  readonly sessionId: string;
  readonly turnId: string | undefined;
  readonly host: RuntimeHost;
  readonly agent: Agent;
  readonly models: Models;
  readonly model: Model<Api>;
  readonly provider: RuntimeProviderConfig;
  readonly thinkingLevel: SessionThinkingLevel;
  readonly systemJournal: SystemTranscriptJournal;
  readonly fullEntries: MessageEntry[];
  readonly contextCalibration: ContextEstimateCalibration;
  readonly compactionStrategy: CompactionStrategy;
  readonly cacheWarmer: PromptCacheWarmer;
  readonly cacheTracker: SessionCacheTracker;
  readonly reasoningDropTracker: SessionReasoningDropTracker;
  readonly extensionRunner: TrustedExtensionRunner | undefined;
  readonly onDiagnostic: (diagnostic: {
    kind: "compaction_failure" | "compaction_shape" | "cache_warming" | "turn_diagnostics";
    sessionId: string;
    turnId?: string;
    requestId: string;
    data: Record<string, unknown>;
  }) => void;
  disposed: boolean;
  runCancelled: boolean;
  activeCompaction: ContextCompactionRecord | undefined;
  compactionEnabled: boolean;
  compactionAbort: AbortController | undefined;
  compactionInProgress: boolean;
  compactionAborted: boolean;
  pendingModelCompaction: boolean;
  contextReminderClaimed: boolean;
  contextFallbackReminderClaimed: boolean;
  inFlightContextEstimate: ContextCalibration | undefined;
  compactionRequestShape: CompactionRequestShape | undefined;
  compactionShapeLogged: boolean;
  compactionDiagnosticBudget: {
    hardLimit: number;
    outputBudget: number;
    plannedChunks: number;
  } | undefined;
  cacheContextRevision: number;
  pendingTransformReasoningDrops: ReasoningDropDiagnostic[];
  agentActivity: AgentActivity | undefined;
  setAgentActivity(activity: AgentActivity): void;
  clearAgentActivity(): void;
  setAgentMessages(messages: AgentMessage[]): void;
  setAgentTools(tools: AgentTool[]): void;
  activeTools(): AgentTool[];
  declaredTools(): AgentTool[];
  rebuildToolCatalog(): void;
  entriesWithCompaction(checkpoint?: ContextCompactionRecord): Entry[];
  emit(event: AgentEventEnvelope["event"], turnId?: string): void;
  contextBudget(messages: AgentMessage[]): ContextBudget;
  recordContextCalibration(usage: MessageUsage | undefined, unusable: boolean): void;
  automaticCompactionNeeded(additionalMessages?: AgentMessage[]): boolean;
  automaticCompactionWouldExceedHardLimit(additionalMessages?: AgentMessage[]): boolean;
  retainedUserMessageBudget(budget: ContextBudget): number;
  prepareCompactionInput(
    entries: Entry[],
    budget: ContextBudget,
    retainedUserTokens?: number,
    retentionMode?: CompactionRetentionMode,
  ): ReturnType<typeof prepareCompactionInput>;
  codexShapedPreparation(
    preparation: CompactionPreparation,
    retainedUserTokens: number,
    retentionMode: CompactionRetentionMode,
  ): ShapedPreparation;
  rebuiltAgentContext(): AgentContext;
  withContextBudgetReminder(context: AgentContext, budget: ContextBudget): AgentContext;
  claimContextBudgetReminder(remaining: number, budget: ContextBudget): string | undefined;
  runCompaction(
    reason: ContextCompactionReason,
    willRetry: boolean,
    retentionMode?: CompactionRetentionMode,
  ): Promise<boolean>;
  emitCompactionFailure(
    reason: ContextCompactionReason,
    tokensBefore: number | undefined,
    message: string,
  ): void;
  emitCompactionDiagnostic(
    kind: "compaction_failure" | "compaction_shape" | "cache_warming" | "turn_diagnostics",
    requestId: string,
    data: Record<string, unknown>,
  ): void;
  emitCompactionFailureDiagnostic(
    requestId: string,
    reason: CompactionFailureReason,
    tokensBefore: number | undefined,
    error: unknown,
    extra?: Record<string, unknown>,
  ): void;
  reasoningReplayIdentity(): ReasoningReplayIdentity;
  liveSessionContext(
    checkpoint?: ContextCompactionRecord,
  ): { messages: AgentMessage[] };
  retainedReasoningForCheckpoint(preparation: ShapedPreparation): {
    retainedReasoning?: ReturnType<typeof harvestRetainedReasoning>;
  };
  checkpointDetails(preparation: ShapedPreparation): Record<string, unknown>;
  createCheckpoint(
    preparation: ShapedPreparation,
    throughMessageId: string,
    summary: string,
    usage?: Usage,
    details?: unknown,
  ): ContextCompactionRecord;
  checkpointDetailsWithGeneration(details: unknown): unknown;
  createFallbackCheckpoint(
    preparation: ShapedPreparation,
    throughMessageId: string,
    maxSummaryChars: number,
    retentionMode: CompactionRetentionMode,
    budget: ContextBudget,
    failureReason: CompactionFailureReason,
  ): ContextCompactionRecord;
  fallbackRetainedTail(
    preparation: ShapedPreparation,
    budget: ContextBudget,
    maxSummaryChars: number,
    retentionMode: CompactionRetentionMode,
  ): AgentMessage[];
  prepareFallbackCompactionInput(
    entries: Entry[],
    budget: ContextBudget,
    retentionMode?: CompactionRetentionMode,
  ): ReturnType<typeof prepareCompactionInput>;
  summaryInputLimit(budget: { hardLimit: number; requestHeadroom: number }): number;
  compactionSummaryWouldExceedBudget(
    preparation: ShapedPreparation,
    budget: { hardLimit: number; requestHeadroom: number },
  ): boolean;
  fitSummaryInputToBudget(
    preparation: ShapedPreparation,
    budget: { hardLimit: number; requestHeadroom: number },
  ): ShapedPreparation | undefined;
  planSummaryRequests(
    preparation: ShapedPreparation,
    budget: { hardLimit: number; requestHeadroom: number },
  ): AgentMessage[][] | undefined;
  persistCheckpoint(
    checkpoint: ContextCompactionRecord,
    reason: ContextCompactionReason,
    willRetry: boolean,
    mustFitSafeBudget: boolean,
    fallback?: ContextCompactionFallback,
  ): Promise<CheckpointPersistResult>;
  fallbackPreparation(
    entries: Entry[],
    budget: ContextBudget,
    preparation?: ShapedPreparation,
    retentionMode?: CompactionRetentionMode,
  ): ShapedPreparation | undefined;
  recoverCompactionFailure(
    entries: Entry[],
    budget: ContextBudget,
    reason: ContextCompactionReason,
    willRetry: boolean,
    preparation: ShapedPreparation | undefined,
    failureMessage: string,
    retentionMode: CompactionRetentionMode,
    failureReason?: CompactionFailureReason,
  ): Promise<boolean>;
  generateCompaction(
    preparation: ShapedPreparation,
    signal: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof compact>>>;
  generateChunkedCompaction(
    preparation: ShapedPreparation,
    chunks: AgentMessage[][],
    signal: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof compact>>>;
  buildCheckpoint(
    signal: AbortSignal,
    retentionMode: CompactionRetentionMode,
  ): Promise<CheckpointBuild>;
  buildRolloverCheckpoint(
    entries: Entry[],
    budget: ContextBudget,
    preparation: ShapedPreparation,
  ): CheckpointBuild;
  installCheckpoint(
    build: Extract<CheckpointBuild, { ok: true }>,
    reason: ContextCompactionReason,
    willRetry: boolean,
    retentionMode: CompactionRetentionMode,
  ): Promise<boolean>;
  performCompaction(
    reason: ContextCompactionReason,
    willRetry: boolean,
    retentionMode: CompactionRetentionMode,
  ): Promise<boolean>;
}

export function prepareCompactionInput(
  host: RuntimeCompactionHost,
  entries: Entry[],
  budget: ContextBudget,
  retainedUserTokens = host.retainedUserMessageBudget(budget),
  retentionMode: CompactionRetentionMode = "completed_turn",
) {
  const prepared = prepareCompaction(entries, {
    enabled: host.compactionEnabled,
    reserveTokens: budget.requestHeadroom,
    keepRecentTokens: budget.keepRecentTokens,
  } satisfies CompactionSettings);
  if (!prepared.ok || !prepared.value) return prepared;
  // pi picks `previousSummary` straight from the previous compaction entry.
  // A retained-tail fallback stores its carried-forward summary ahead of a
  // recovery notice; feeding the notice to the next run makes the model
  // *update* a summary that never existed and cements the failure. Strip the
  // notice while keeping the carried-forward summary, so the next
  // summarization request still sees the history it was carrying (#224).
  const previousSummary = stripCompactionFallbackNotice(
    prepared.value.previousSummary,
  );
  return {
    ok: true as const,
    value: host.codexShapedPreparation(
      {
        ...prepared.value,
        ...(previousSummary === prepared.value.previousSummary
          ? {}
          : { previousSummary }),
      },
      retainedUserTokens,
      retentionMode,
    ),
  };
}

/**
 * Reshape a pi preparation the way Codex compacts:
 *
 * - Everything pi would have split across `messagesToSummarize`,
 *   `turnPrefixMessages` and `retainedTail` is summarized as one range. The
 *   three are contiguous and ordered, so concatenating them loses nothing —
 *   and it is what makes dropping the tail safe: no message leaves the model
 *   context without the summary covering it.
 * - The retained tail is rebuilt from the latest user message only when the
 *   turn is still active. Completed turns retain no user messages: their
 *   summary is authoritative, and the next prompt becomes the sole new
 *   instruction after the checkpoint. Dropping assistant messages also drops
 *   their `toolCall` blocks, and their results go with them in the same pass,
 *   so no orphaned tool call can reach a provider.
 * - `firstKeptEntryId` points at the anchor the checkpoint is filed against.
 *   It is ours, not pi's (see `ShapedPreparation`): pi 0.84 takes its own
 *   boundary from the compaction entry, so this only feeds the persisted
 *   record and the `compaction_end` event.
 */

export function codexShapedPreparation(
  host: RuntimeCompactionHost,
  preparation: CompactionPreparation,
  retainedUserTokens: number,
  retentionMode: CompactionRetentionMode,
): ShapedPreparation {
  // pi 0.84 replays a previous checkpoint's `retainedTail` as virtual entries
  // at the head of the compactable range, so those messages already arrive in
  // `preparation` — prepending them again (which is what this had to do while
  // pi walked back to `firstKeptEntryId` instead) would duplicate every one.
  const messagesToSummarize = [
    ...preparation.messagesToSummarize,
    ...preparation.turnPrefixMessages,
    ...preparation.retainedTail,
  ];
  const latestUser = messagesToSummarize
    .filter((message): message is UserMessage => message.role === "user")
    .at(-1);
  const candidates =
    retentionMode === "active_turn" && latestUser ? [latestUser] : [];
  return {
    ...preparation,
    firstKeptEntryId: host.fullEntries.at(-1)?.id,
    messagesToSummarize,
    turnPrefixMessages: [],
    isSplitTurn: false,
    retainedTail: selectRetainedUserMessages(candidates, retainedUserTokens),
  };
}


export function fallbackRetainedTail(
  host: RuntimeCompactionHost,
  preparation: ShapedPreparation,
  budget: ContextBudget,
  maxSummaryChars: number,
  retentionMode: CompactionRetentionMode,
): AgentMessage[] {
  const summaryTokens = Math.ceil(maxSummaryChars / 4);
  const available = Math.max(
    1,
    budget.hardLimit - summaryTokens - COMPACTION_FALLBACK_NOTICE_TOKENS,
  );
  const target = Math.max(
    1,
    Math.min(
      budget.keepRecentTokens,
      Math.floor(budget.hardLimit * COMPACTION_FALLBACK_KEEP_RECENT_RATIO),
    ),
  );
  return selectRecentTail(
    preparation.messagesToSummarize,
    Math.min(target, available),
    { latestUserGoal: retentionMode === "active_turn" },
  );
}

/**
 * The recovery path retains less than a normal checkpoint: its summary is a
 * carried-forward one rather than a fresh one, so the retained messages are
 * the only thing that has to fit.
 */

export function prepareFallbackCompactionInput(
  host: RuntimeCompactionHost,
  entries: Entry[],
  budget: ContextBudget,
  retentionMode: CompactionRetentionMode = "completed_turn",
) {
  return host.prepareCompactionInput(
    entries,
    budget,
    Math.max(
      1,
      Math.min(
        host.retainedUserMessageBudget(budget),
        Math.floor(budget.hardLimit * COMPACTION_FALLBACK_KEEP_RECENT_RATIO),
      ),
    ),
    retentionMode,
  );
}

/**
 * Tokens one summary prompt may carry for this model window. The preflight
 * guard and the chunk planner have to agree on it, so it is computed once here
 * from the shared formula.
 */

export function summaryInputLimit(
  host: RuntimeCompactionHost,budget: {
  hardLimit: number;
  requestHeadroom: number;
}): number {
  return compactionSummaryInputLimit({
    hardLimit: budget.hardLimit,
    requestHeadroom: budget.requestHeadroom,
    modelMaxTokens: host.model.maxTokens,
  });
}


export function compactionSummaryWouldExceedBudget(
  host: RuntimeCompactionHost,
  preparation: ShapedPreparation,
  budget: { hardLimit: number; requestHeadroom: number },
): boolean {
  // The summary covers the whole boundary range, so its input is the context
  // that tripped the hard limit. This sizes the prompt the way pi serializes
  // it — tool results already capped — rather than the raw messages, which
  // overstated tool-heavy sessions by several times and skipped summaries that
  // would have fit (#543). A prompt this large is now summarized in chunks
  // rather than skipped (#827); only the planner can still send the turn to
  // retained-tail recovery.
  return (
    estimateSummaryPromptTokens(preparation) >= host.summaryInputLimit(budget)
  );
}

/**
 * Fit the summary input under the provider budget. The full input is tried
 * first; when it is too large, one reduced pass (tool results cut to a short
 * prefix, thinking dropped) is tried before giving up. The reduced input still
 * covers every message the checkpoint files behind its boundary, so nothing is
 * silently dropped from the summary's scope (ADR 0282).
 */

export function fitSummaryInputToBudget(
  host: RuntimeCompactionHost,
  preparation: ShapedPreparation,
  budget: { hardLimit: number; requestHeadroom: number },
): ShapedPreparation | undefined {
  if (!host.compactionSummaryWouldExceedBudget(preparation, budget)) {
    return preparation;
  }
  const reduced = reduceSummaryInput(preparation);
  if (!reduced || host.compactionSummaryWouldExceedBudget(reduced, budget)) {
    return undefined;
  }
  return reduced;
}

/**
 * Plan the summary requests for a range no single prompt can carry: the
 * reduced input when one exists, split into contiguous chunks that each fit.
 * Returns undefined when the range cannot be planned, which is the only budget
 * failure that still routes a turn to retained-tail recovery (#827).
 */

export function planSummaryRequests(
  host: RuntimeCompactionHost,
  preparation: ShapedPreparation,
  budget: { hardLimit: number; requestHeadroom: number },
): AgentMessage[][] | undefined {
  const reduced = reduceSummaryInput(preparation) ?? preparation;
  const reserveTokens = Math.max(
    Math.ceil((preparation.previousSummary?.length ?? 0) / 4),
    compactionSummaryOutputBudget({
      requestHeadroom: budget.requestHeadroom,
      modelMaxTokens: host.model.maxTokens,
    }),
  );
  return planSummaryChunks(reduced, {
    summaryInputLimit: host.summaryInputLimit(budget),
    reserveTokens,
  });
}


export function fallbackPreparation(
  host: RuntimeCompactionHost,
  entries: Entry[],
  budget: ContextBudget,
  preparation?: ShapedPreparation,
  retentionMode: CompactionRetentionMode = "completed_turn",
): ShapedPreparation | undefined {
  const fallbackInput = host.prepareFallbackCompactionInput(
    entries,
    budget,
    retentionMode,
  );
  if (fallbackInput.ok && fallbackInput.value) return fallbackInput.value;

  // A persisted checkpoint can be the last entry when a new prompt pushes
  // its retained tail over the hard limit. pi correctly reports that there
  // is no new history to summarize; rebuild a smaller tail from the full
  // transcript while carrying the existing summary forward.
  const terminal = entries.at(-1);
  if (terminal?.type !== "compaction") return preparation;
  const sourceInput = host.prepareFallbackCompactionInput(
    entries.slice(0, -1),
    budget,
    retentionMode,
  );
  if (!sourceInput.ok || !sourceInput.value) return preparation;
  return {
    ...sourceInput.value,
    // Same rule as `prepareCompactionInput`: strip a fallback notice but keep
    // the summary it carries forward, so a chained fallback cannot bake in
    // the notice or discard the real history along with it (#224).
    previousSummary:
      stripCompactionFallbackNotice(terminal.summary) ??
      sourceInput.value.previousSummary,
  };
}


export async function generateCompaction(
  host: RuntimeCompactionHost,
  preparation: ShapedPreparation,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<typeof compact>>> {
  const usageTurnId = host.turnId;
  const requestId = randomUUID();
  host.compactionRequestShape = undefined;
  host.compactionShapeLogged = false;
  const models = withCompactionRequestHeaders(
    host.models,
    host.provider,
    host.sessionId,
    (usage) => host.emit({ type: "usage", usage }, usageTurnId),
    (shape) => {
      host.compactionRequestShape = shape;
      host.compactionShapeLogged = true;
      host.emitCompactionDiagnostic("compaction_shape", requestId, {
        requestShape: "observed",
        ...shape,
      });
    },
  );
  try {
    const result = await compact(
      preparation,
      // The summary is a provider request like any other turn. The desktop
      // compaction adapter calls `completeSimple` directly instead of
      // `streamFn`, so headers have to ride on the collection.
      models,
      host.model,
      undefined,
      agentThinkingLevel(host.thinkingLevel),
      // Without a policy pi-ai returns the first failed response as-is, which
      // made a single dropped stream or 503 discard the whole summary (#543).
      // pi's classifier decides what is transient; the waits honour `signal`.
      COMPACTION_SUMMARY_RETRY_POLICY,
      undefined,
      signal,
    );
    if (!result.ok) {
      host.emitCompactionFailureDiagnostic(
        requestId,
        "summary_provider",
        preparation.tokensBefore,
        result.error,
      );
    }
    return result;
  } catch (error) {
    host.emitCompactionFailureDiagnostic(requestId, "summary_provider", preparation.tokensBefore, error);
    throw error;
  }
}

/**
 * Summarize a range whose prompt does not fit the provider window, however far
 * it was reduced. Each chunk is one pi summary request — same prompt, retry
 * policy, and headers as the single-pass path — and each carries the summary of
 * the chunk before it, so the chain converges on one summary covering every
 * message the checkpoint files behind its boundary. Only the last chunk is given
 * the range's file operations, so the file list is appended to the summary
 * exactly once.
 */

export async function generateChunkedCompaction(
  host: RuntimeCompactionHost,
  preparation: ShapedPreparation,
  chunks: AgentMessage[][],
  signal: AbortSignal,
): Promise<Awaited<ReturnType<typeof compact>>> {
  let summary = preparation.previousSummary;
  let usage: Usage | undefined;
  let details: unknown;
  for (const [index, messages] of chunks.entries()) {
    const last = index === chunks.length - 1;
    const step = await host.generateCompaction(
      {
        ...preparation,
        messagesToSummarize: messages,
        turnPrefixMessages: [],
        isSplitTurn: false,
        previousSummary: summary,
        fileOps: last ? preparation.fileOps : emptyFileOps(),
      },
      signal,
    );
    if (!step.ok) return step;
    summary = step.value.summary;
    usage = addSummaryUsage(usage, step.value.usage);
    if (last) details = step.value.details;
  }
  return {
    ok: true,
    value: {
      summary: summary ?? "",
      tokensBefore: preparation.tokensBefore,
      usage,
      retainedTail: preparation.retainedTail,
      details: toJsonValue(details),
    },
  };
}

/**
 * Produce a checkpoint without touching the session: no persistence, no
 * `activeCompaction` mutation, no events. Keeping generation separate from
 * installation is what lets a failed build fall through to the retained-tail
 * recovery path without having already changed the session.
 */
