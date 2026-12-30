import type { Agent, AgentEvent, AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import {
  addUsage,
  cumulativeDelta,
  splitInlineContent,
  type AgentActivity,
  type AgentEventEnvelope,
  type MessageDiagnostic,
  type MessageUsage,
  type ReasoningDropDiagnostic,
  type ToolTokenUsage,
  type UiMessage,
} from "@loom/shared";
import {
  assistantContent,
  isRecord,
  nowIso,
  toJsonObject,
  usageFromPi,
} from "./agent-messages.js";
import type { classifyAgentError } from "./agent-errors.js";
import type { ContextCalibration } from "./context-calibration.js";
import type { DelegationRegistry } from "./delegation-registry.js";
import { isProgressOnlyAssistantTurn, messageRequestsTools } from "./progress-turn.js";
import type { PromptCacheWarmer } from "./prompt-cache-warmer.js";
import {
  carriesRetryDelayHeaders,
  captureProviderResponse,
  classifyProviderError,
} from "./provider-retry.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { mutationTerminationAdvice, mutationTerminationMessage } from "./mutation-recovery.js";
import {
  estimateToolTokenUsage,
  estimateVisibleResponseOutputTokens,
  safeJson,
  type StreamMessageView,
} from "./runtime-helpers.js";
import { extractProviderReasoningDrops, promptTokensFromUsage, type SessionCacheTracker, type SessionReasoningDropTracker } from "./turn-diagnostics.js";
import { toolSearchActivatedNames, TOOL_SEARCH_NAME } from "./tool-search-markers.js";
import { isContextOverflow } from "@earendil-works/pi-ai";
import { isValidToolCall } from "./tool-call-recovery.js";
import { looksLikePseudoToolCall } from "./compaction-policy.js";

/**
 * Host contract for processing live pi-agent-core stream events, updating
 * assistant/tool transcript state, managing recovery triggers, and emitting
 * normalized runtime envelopes.
 */
export interface RuntimeAgentEventsHost {
  readonly sessionId: string;
  readonly turnId: string | undefined;
  readonly agent: Agent;
  readonly model: Model<Api>;
  readonly provider: RuntimeProviderConfig;
  readonly delegations: DelegationRegistry;
  readonly cacheWarmer: PromptCacheWarmer;
  readonly cacheTracker: SessionCacheTracker;
  readonly reasoningDropTracker: SessionReasoningDropTracker;
  readonly activeToolCalls: Map<string, { toolName: string; args: unknown; startedAt: number }>;
  readonly failedHostToolCalls: Set<string>;
  readonly terminatingToolCalls: Set<string>;
  readonly pendingSteering: Map<AgentMessage, { id: string; toolNames: string[] }>;
  readonly onDiagnostic: (diagnostic: {
    kind: "compaction_failure" | "compaction_shape" | "cache_warming" | "turn_diagnostics";
    sessionId: string;
    turnId?: string;
    requestId: string;
    data: Record<string, unknown>;
  }) => void;
  readonly compactionEnabled: boolean;
  autonomousExecution: boolean;
  readonly disposed: boolean;
  readonly runCancelled: boolean;
  currentAssistant: UiMessage | undefined;
  agentActivity: AgentActivity | undefined;
  requestStartedAt: number | undefined;
  streamStartedAt: number | undefined;
  providerResponseStatus: number | undefined;
  providerRetryHeaders: Record<string, string> | undefined;
  providerTransientRetryAttempt: number;
  providerRateLimitRetryAttempt: number;
  activeProviderRetryAttempt: number;
  providerRetryInProgress: boolean;
  suppressProviderRetryRunEnd: boolean;
  pendingProviderRetry: ReturnType<typeof classifyAgentError> | undefined;
  pendingOverflow: boolean;
  overflowRecoveryAttempted: boolean;
  overflowRecoveryInProgress: boolean;
  suppressOverflowRunEnd: boolean;
  pendingSilentTurnRerun: boolean;
  silentTurnRerunAttempted: boolean;
  allowSilentCompletion: boolean;
  silentTurnRerunInProgress: boolean;
  suppressSilentTurnRunEnd: boolean;
  pendingProgressTurnRerun: boolean;
  progressTurnRerunAttempted: boolean;
  progressTurnRerunInProgress: boolean;
  suppressProgressTurnRunEnd: boolean;
  pendingUserMessageId: string | undefined;
  acceptingSteering: boolean;
  steeringContinuation: boolean;
  turnHadError: boolean;
  lastPromptTokens: number;
  lastCacheTtlMs: number | undefined;
  turnSubagentUsage: MessageUsage | undefined;
  pendingTransformReasoningDrops: ReasoningDropDiagnostic[];
  pendingMutationTermination: {
    kind: "edit" | "patch-command";
    target: string;
    lastErrorCode?: string;
  } | undefined;
  forwardAgentEventToExtensions(event: AgentEvent): void;
  applyHostedSearch(message: AssistantMessage): void;
  appendLiveEntry(id: string, message: AgentMessage): void;
  activateDeferredTools(names: readonly string[]): string[];
  activeTools(): AgentTool[];
  setAgentTools(tools: AgentTool[]): void;
  setAgentMessages(messages: AgentMessage[]): void;
  setAgentActivity(activity: AgentActivity): void;
  clearAgentActivity(): void;
  recordContextCalibration(usage: MessageUsage | undefined, unusable: boolean): void;
  claimProviderRetry(error: ReturnType<typeof classifyAgentError>, phase: "request" | "stream"): number | undefined;
  providerErrorWithDiagnostics(
    error: ReturnType<typeof classifyAgentError>,
    phase: "request" | "stream",
    providerWaitMs?: number,
    streamMs?: number,
  ): ReturnType<typeof classifyAgentError>;
  keepTurnOpenForDelegates(): boolean;
  retainPendingSteering(): void;
  terminateParentTurn(): void;
  publishDelegationSettlement(record: import("./delegation-registry.js").DelegationRecord): void;
  reportMutationTermination(): void;
  finalizeCurrentAssistant(
    status: "error" | "aborted",
    error?: ReturnType<typeof classifyAgentError>,
  ): void;
  emit(event: AgentEventEnvelope["event"], turnId?: string, timestamp?: number): void;
}

export function reportMutationTermination(host: RuntimeAgentEventsHost): void {
  const termination = host.pendingMutationTermination;
  if (!termination) return;
  host.pendingMutationTermination = undefined;
  const recovery = mutationTerminationAdvice(
    termination.kind,
    termination.lastErrorCode,
  );
  const message = mutationTerminationMessage(
    termination.kind,
    termination.target,
    termination.lastErrorCode,
  );
  const error = {
    code: "MUTATION_RETRY_BUDGET_EXHAUSTED",
    message,
    retriable: true,
    details: {
      kind: termination.kind,
      ...(termination.lastErrorCode
        ? { lastErrorCode: termination.lastErrorCode }
        : {}),
      recovery,
    },
  };
  host.terminateParentTurn();
  host.finalizeCurrentAssistant("error", error);
  host.emit({ type: "error", error });
}

/** Resolve a bubble left in "streaming" when the run dies without a
 * message_end (rejected prompt), so the transcript never sticks mid-stream. */

export function finalizeCurrentAssistant(
  host: RuntimeAgentEventsHost,
  status: "error" | "aborted",
  error?: ReturnType<typeof classifyAgentError>,
) {
  if (!host.currentAssistant) {
    if (status !== "error" || !error) return;
    host.currentAssistant = {
      id: randomUUID(),
      role: "assistant",
      content: "",
      createdAt: nowIso(),
      status,
      modelId: host.provider.modelId,
      providerId: host.provider.id,
      error,
      isError: true,
    };
    host.emit({ type: "message_start", message: host.currentAssistant });
  } else {
    const responseDurationMs =
      host.streamStartedAt !== undefined
        ? Math.max(0, Date.now() - host.streamStartedAt)
        : undefined;
    const modelStreamDurationMs =
      (host.currentAssistant.modelStreamDurationMs ?? 0) +
      (responseDurationMs ?? 0);
    const responseOutputTokens =
      status === "aborted"
        ? estimateVisibleResponseOutputTokens(host.currentAssistant)
        : undefined;
    host.currentAssistant = {
      ...host.currentAssistant,
      status,
      ...(responseDurationMs !== undefined ? { responseDurationMs } : {}),
      ...(responseDurationMs !== undefined
        ? { modelStreamDurationMs }
        : {}),
      ...(responseOutputTokens !== undefined
        ? { responseOutputTokens }
        : {}),
      ...(error ? { error, isError: true } : {}),
    };
  }
  host.emit({ type: "message_end", message: host.currentAssistant });
  // The failure path is where a slow turn matters most: a provider that
  // burns its retries before giving up shows here as a large providerWaitMs.
  host.streamStartedAt = undefined;
  host.currentAssistant = undefined;
}

/** Keep a pre-flight user message in context so a reused runtime and the
 * next turn both see it, even though no provider request was made. */

