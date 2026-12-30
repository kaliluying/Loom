import type { Agent, AgentEvent, AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import {
  addUsage,
  cumulativeDelta,
  hostedSearchFromMessage,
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
import { classifyAgentError } from "./agent-errors.js";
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
import { isContextOverflow, type Usage } from "@earendil-works/pi-ai";
import { taskMessageSnapshot } from "./delegation-message.js";
import { readLocalRequestErrorDetails } from "./local-request-errors.js";
import { effectiveModelContextWindow } from "./output-cap.js";
import { DEFAULT_CONTEXT_WINDOW } from "./provider-binding.js";
import { SUBAGENT_TOOL_NAME } from "./subagent.js";
import { isValidToolCall } from "./tool-call-recovery.js";
import { looksLikePseudoToolCall } from "./compaction-policy.js";

import type { RuntimeAgentEventsHost } from "./runtime-agent-events-finalize.js";

export async function handleAgentEvent(
  host: RuntimeAgentEventsHost,event: AgentEvent) {
  host.forwardAgentEventToExtensions(event);
  switch (event.type) {
    case "agent_start":
      if (host.steeringContinuation) break;
      if (
        host.providerRetryInProgress ||
        host.overflowRecoveryInProgress ||
        host.silentTurnRerunInProgress ||
        host.progressTurnRerunInProgress
      ) {
        break;
      }
      host.emit({ type: "agent_start" });
      break;
    case "turn_start":
      if (
        host.providerRetryInProgress ||
        host.overflowRecoveryInProgress ||
        host.silentTurnRerunInProgress ||
        host.progressTurnRerunInProgress
      ) {
        break;
      }
      host.emit({ type: "turn_start" });
      break;
    case "message_start": {
      if (event.message.role === "assistant") {
        host.clearAgentActivity();
        host.streamStartedAt = Date.now();
        const content = assistantContent((event.message as StreamMessageView).content);
        const retryingAssistant =
          host.providerRetryInProgress ||
          host.overflowRecoveryInProgress ||
          host.silentTurnRerunInProgress ||
          host.progressTurnRerunInProgress
            ? host.currentAssistant
            : undefined;
        const requestWaitMs =
          host.requestStartedAt !== undefined
            ? Math.max(0, Date.now() - host.requestStartedAt)
            : undefined;
        const cumulativeProviderWaitMs =
          requestWaitMs !== undefined ||
          retryingAssistant?.providerWaitMs !== undefined
            ? (retryingAssistant?.providerWaitMs ?? 0) + (requestWaitMs ?? 0)
            : undefined;
        const initialText =
          content.hasText && content.text.length > 0
            ? content.text
            : host.progressTurnRerunInProgress || host.overflowRecoveryInProgress
              ? retryingAssistant?.content ?? ""
              : content.text;
        host.currentAssistant = {
          id: retryingAssistant?.id ?? randomUUID(),
          role: "assistant",
          content: initialText,
          ...(content.hasThinking && content.thinking
            ? { thinking: content.thinking }
            : {}),
          createdAt: nowIso(),
          status: "streaming",
          modelId: host.provider.modelId,
          providerId: host.provider.id,
          ...(retryingAssistant?.modelStreamDurationMs !== undefined
            ? { modelStreamDurationMs: retryingAssistant.modelStreamDurationMs }
            : {}),
          ...(cumulativeProviderWaitMs !== undefined
            ? { providerWaitMs: cumulativeProviderWaitMs }
            : {}),
        };
        if (retryingAssistant) {
          // Keep one visible assistant bubble across the bounded retry. The
          // failed partial response is replaced instead of leaving a
          // duplicate error row when the second request succeeds. The same
          // applies to a silent-turn re-run: one bubble, no empty row.
          host.providerRetryInProgress = false;
          host.overflowRecoveryInProgress = false;
          host.silentTurnRerunInProgress = false;
          host.progressTurnRerunInProgress = false;
          host.emit({ type: "message_update", message: host.currentAssistant });
        } else {
          host.emit({ type: "message_start", message: host.currentAssistant });
        }
        host.applyHostedSearch(event.message);
      }
      // User messages are echoed and persisted by the desktop main process
      // (agentPrompt handler); re-emitting them here would duplicate the
      // bubble in the transcript since each emit mints a fresh id.
      break;
    }
    case "message_update": {
      if (host.currentAssistant && event.message.role === "assistant") {
        host.applyHostedSearch(event.message);
        const content = assistantContent((event.message as StreamMessageView).content);
        const previousText = host.currentAssistant.content;
        const previousThinking = host.currentAssistant.thinking ?? "";
        const nextText = content.hasText ? content.text : previousText;
        const nextThinking = content.hasThinking
          ? content.thinking
          : previousThinking;
        const textDelta = content.hasText
          ? cumulativeDelta(previousText, content.text)
          : { delta: "", reset: false };
        const thinkingDelta = content.hasThinking
          ? cumulativeDelta(previousThinking, content.thinking)
          : { delta: "", reset: false };
        host.currentAssistant = {
          ...host.currentAssistant,
          content: nextText,
          ...(nextThinking
            ? { thinking: nextThinking }
            : content.hasThinking
              ? { thinking: undefined }
              : {}),
          status: "streaming",
        };
        if (
          textDelta.delta ||
          thinkingDelta.delta ||
          textDelta.reset ||
          thinkingDelta.reset
        ) {
          host.emit({
            type: "message_update",
            message: host.currentAssistant,
            ...(textDelta.delta ? { deltaText: textDelta.delta } : {}),
            ...(thinkingDelta.delta ? { deltaThinking: thinkingDelta.delta } : {}),
            ...(textDelta.reset ? { resetText: true } : {}),
            ...(thinkingDelta.reset ? { resetThinking: true } : {}),
          });
        }
      }
      break;
    }
    case "message_end": {
      if (event.message.role === "user") {
        const steering = host.pendingSteering.get(event.message);
        const id = steering?.id ?? host.pendingUserMessageId ?? randomUUID();
        if (steering) {
          if (steering.toolNames.length) {
            host.activateDeferredTools(steering.toolNames);
            host.setAgentTools(host.activeTools());
          }
          host.pendingSteering.delete(event.message);
          // User input is now part of the model context: whatever the model
          // says next answers the user, not a completion notice, so the
          // ordinary response contract applies again.
          host.allowSilentCompletion = false;
        } else {
          host.pendingUserMessageId = undefined;
        }
        host.appendLiveEntry(id, event.message);
        break;
      }
      if (event.message.role === "toolResult") {
        host.appendLiveEntry(event.message.toolCallId || randomUUID(), event.message);
        break;
      }
      if (host.currentAssistant && event.message.role === "assistant") {
        const assistantId = host.currentAssistant.id;
        const content = assistantContent((event.message as StreamMessageView).content);
        // pi-agent-core encodes stream failures in the final message
        // (stopReason "error"/"aborted" + errorMessage) and resolves the
        // prompt normally, so this is where provider/model errors surface.
        const stopReason = event.message.stopReason;
        const localError = readLocalRequestErrorDetails(event.message);
        const overflow = !localError && isContextOverflow(
          event.message,
          effectiveModelContextWindow(host.model) || DEFAULT_CONTEXT_WINDOW,
        );
        const aborted = stopReason === "aborted" || localError?.causeName === "AbortError";
        const failed = !aborted && (stopReason === "error" || overflow);
        const failureText = (event.message as StreamMessageView).errorMessage;
        const errorMessage =
          failed && typeof failureText === "string" && failureText
            ? failureText
            : failed
              ? "provider stream failed"
              : undefined;
        let classifiedError = overflow
          ? errorMessage
            ? classifyAgentError(errorMessage)
            : {
                code: "CONTEXT_TOO_LARGE",
                message:
                  "The provider rejected or truncated an oversized model context",
                retriable: false,
              }
          : errorMessage
            ? classifyProviderError(event.message, host.providerResponseStatus)
            : undefined;
        const nextText = content.hasText
          ? content.text
          : host.currentAssistant.content;
        const nextThinking = content.hasThinking
          ? content.thinking
          : host.currentAssistant.thinking ?? "";
        // `nextText` may include text retained in a reused assistant bubble
        // from an earlier recovery attempt. Recovery classification must
        // inspect only the response that just ended, or a silent retry after
        // progress text would look non-silent forever.
        const responseText = content.hasText ? content.text : "";
        if (looksLikePseudoToolCall(nextText)) {
          // The visible text is a lost tool batch, not an answer. Logging it
          // separates "the model went quiet" from "the model tried to act and
          // the call never reached the host" when a session is reviewed.
          process.stderr.write(
            `[agent-runtime] assistant emitted a tool call as text (session=${host.sessionId} turn=${host.turnId})\n`,
          );
        }
        const usage = usageFromPi((event.message as StreamMessageView).usage as Usage | undefined);
        // Measure the estimator against this request: the parked estimate
        // describes the same context, and only a settled, non-aborted
        // response actually carried the request. Consumed either way, so a
        // failed attempt cannot pair with a later usage report.
        host.recordContextCalibration(usage, failed || aborted);
        const hostedSearch = hostedSearchFromMessage({
          content: event.message.content,
          citations: event.message.hostedSearchCitations,
        });
        if (hostedSearch) {
          const terminal = failed || aborted ? "failed" : "completed";
          for (const round of hostedSearch.rounds) {
            if (round.status === "searching") round.status = terminal;
          }
          hostedSearch.status = hostedSearch.rounds.some(
            (round) => round.status === "failed",
          )
            ? "failed"
            : "completed";
        }
        const endedAt = Date.now();
        const providerWaitMs =
          host.requestStartedAt !== undefined &&
          host.streamStartedAt !== undefined
            ? host.streamStartedAt - host.requestStartedAt
            : undefined;
        const streamMs =
          host.streamStartedAt !== undefined
            ? Math.max(0, endedAt - host.streamStartedAt)
            : undefined;
        const modelStreamDurationMs =
          (host.currentAssistant.modelStreamDurationMs ?? 0) +
          (streamMs ?? 0);
        if (classifiedError) {
          classifiedError = host.providerErrorWithDiagnostics(
            classifiedError,
            "stream",
            providerWaitMs,
            streamMs,
          );
        }
        // Only a completed response replenishes both budgets. Headers and
        // partial output must not let a repeatedly broken stream retry forever.
        if (!failed && !aborted) {
          host.providerTransientRetryAttempt = 0;
          host.providerRateLimitRetryAttempt = 0;
        }
        // Re-run an invisible answer once before surfacing a finished turn.
        const silence =
          !failed &&
          !aborted &&
          responseText.trim().length === 0 &&
          !messageRequestsTools(event.message);
        // A completion notice needs no acknowledgement, so its own reply may
        // stay silent (D446). The exception covers exactly that reply: the
        // first settled response spends it, whether silent, textual, or a
        // tool batch, so later replies in the same run answer tool results
        // or user input under the ordinary contract. A provider failure
        // keeps it for the retried attempt.
        const exemptSilence = silence && host.allowSilentCompletion;
        if (!failed && !aborted) host.allowSilentCompletion = false;
        const silentTurn = silence && !exemptSilence;
        if (silentTurn && !host.silentTurnRerunAttempted) {
          host.silentTurnRerunAttempted = true;
          host.pendingSilentTurnRerun = true;
          host.suppressSilentTurnRunEnd = true;
          // Hold the bubble open. The re-run streams into this same one, so
          // a recovered turn leaves no empty message behind in the
          // transcript and the user never learns it happened.
          host.currentAssistant = {
            ...host.currentAssistant,
            content: nextText,
            ...(nextThinking
              ? { thinking: nextThinking }
              : content.hasThinking
                ? { thinking: undefined }
                : {}),
            status: "streaming",
            modelId: host.provider.modelId,
            providerId: host.provider.id,
            ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
            ...(usage ? { usage } : {}),
          };
          host.emit({ type: "message_update", message: host.currentAssistant });
          host.streamStartedAt = undefined;
          break;
        }
        if (silentTurn) {
          // The re-run came back silent too. Stop guessing and say so: an
          // error row with a retriable code gives the UI its "continue"
          // affordance instead of leaving the user to invent one.
          classifiedError = host.providerErrorWithDiagnostics(
            {
              code: "EMPTY_MODEL_RESPONSE",
              message:
                "The model ended its turn without producing any output",
              retriable: true,
            },
            "stream",
            providerWaitMs,
            streamMs,
          );
        }
        // Autonomous plan/goal: clearly forward-looking text without a tool
        // call is probably progress, not a final answer. Nudge once (#43).
        const progressOnlyTurn =
          !failed &&
          !aborted &&
          !silentTurn &&
          host.autonomousExecution &&
          !host.silentTurnRerunAttempted &&
          !host.progressTurnRerunAttempted &&
          isProgressOnlyAssistantTurn(event.message);
        if (progressOnlyTurn) {
          host.progressTurnRerunAttempted = true;
          host.pendingProgressTurnRerun = true;
          host.suppressProgressTurnRunEnd = true;
          host.currentAssistant = {
            ...host.currentAssistant,
            content: nextText,
            ...(nextThinking
              ? { thinking: nextThinking }
              : content.hasThinking
                ? { thinking: undefined }
                : {}),
            status: "streaming",
            modelId: host.provider.modelId,
            providerId: host.provider.id,
            ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
            ...(usage ? { usage } : {}),
          };
          host.emit({ type: "message_update", message: host.currentAssistant });
          host.streamStartedAt = undefined;
          break;
        }
        const canRecoverOverflow =
          host.compactionEnabled &&
          overflow &&
          !host.overflowRecoveryAttempted;
        if (canRecoverOverflow) {
          // Keep the failed response inside the same visible assistant bubble
          // while compaction prepares the retry. A provider overflow is an
          // internal recovery transition, not a terminal user-facing error.
          host.currentAssistant = {
            ...host.currentAssistant,
            content: nextText,
            ...(nextThinking
              ? { thinking: nextThinking }
              : content.hasThinking
                ? { thinking: undefined }
                : {}),
            status: "streaming",
            modelId: host.provider.modelId,
            providerId: host.provider.id,
            ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
            ...(usage ? { usage } : {}),
          };
          host.emit({ type: "message_update", message: host.currentAssistant });
          host.streamStartedAt = undefined;
          host.pendingOverflow = true;
          host.suppressOverflowRunEnd = true;
          break;
        }
        const emptyResponse = silentTurn;
        const diagnosticError = classifiedError;
        const retryProviderAttempt =
          !overflow &&
          diagnosticError !== undefined &&
          diagnosticError.details?.origin !== "local"
            ? host.claimProviderRetry(diagnosticError, "stream")
            : undefined;
        if (
          retryProviderAttempt !== undefined &&
          diagnosticError !== undefined
        ) {
          host.pendingProviderRetry = diagnosticError;
          host.suppressProviderRetryRunEnd = true;
          host.currentAssistant = {
            ...host.currentAssistant,
            content: nextText,
            ...(nextThinking
              ? { thinking: nextThinking }
              : content.hasThinking
                ? { thinking: undefined }
                : {}),
            status: "streaming",
            modelId: host.provider.modelId,
            providerId: host.provider.id,
            ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
            ...(usage ? { usage } : {}),
          };
          host.emit({ type: "message_update", message: host.currentAssistant });
          host.streamStartedAt = undefined;
          break;
        }
        // Pi 1.1.0 measures from request start with a monotonic clock. Keep the
        // sidecar stopwatch for stopped and older streams that have no final message.
        const piDurationMs = event.message.durationMs;
        const responseDurationMs =
          typeof piDurationMs === "number" &&
          Number.isFinite(piDurationMs) &&
          piDurationMs > 0
            ? piDurationMs
            : host.streamStartedAt !== undefined
              ? Math.max(0, endedAt - host.streamStartedAt)
              : undefined;
        const responseOutputTokens =
          aborted && (!usage || usage.outputTokens <= 0)
            ? estimateVisibleResponseOutputTokens({
                content: nextText,
                thinking: nextThinking,
              })
            : undefined;
        let turnDiagnostics: MessageDiagnostic[] = [];
        if (!failed && !aborted && !emptyResponse) {
          const promptTokens = promptTokensFromUsage(usage);
          if (promptTokens > 0) host.lastPromptTokens = promptTokens;
          const cacheMiss = host.cacheTracker.observeAssistantMessage({
            modelKey: `${host.provider.id}/${host.provider.modelId}`,
            usage,
            timestamp: endedAt,
            ttlMs: host.lastCacheTtlMs,
            modelCacheReadRatePerMillion: host.model.cost?.cacheRead,
          });
          const providerDrops = extractProviderReasoningDrops(event.message);
          const transformDrops = host.pendingTransformReasoningDrops;
          host.pendingTransformReasoningDrops = [];
          const newDrops = host.reasoningDropTracker.filterNew([
            ...providerDrops,
            ...transformDrops,
          ]);
          turnDiagnostics = [
            ...(cacheMiss ? [cacheMiss] : []),
            ...newDrops,
          ];
          if (turnDiagnostics.length > 0) {
            host.onDiagnostic({
              kind: "turn_diagnostics",
              sessionId: host.sessionId,
              ...(host.turnId ? { turnId: host.turnId } : {}),
              requestId: randomUUID(),
              data: {
                modelId: host.provider.modelId,
                diagnostics: turnDiagnostics,
              },
            });
          }
        } else {
          host.pendingTransformReasoningDrops = [];
        }
        host.currentAssistant = {
          ...host.currentAssistant,
          content: nextText,
          ...(nextThinking
            ? { thinking: nextThinking }
            : content.hasThinking
              ? { thinking: undefined }
              : {}),
          status: failed || emptyResponse
            ? "error"
            : aborted
              ? "aborted"
              : "complete",
          modelId: host.provider.modelId,
          providerId: host.provider.id,
          ...(usage ? { usage } : {}),
          ...(turnDiagnostics.length > 0 ? { diagnostics: turnDiagnostics } : {}),
          ...(responseDurationMs !== undefined ? { responseDurationMs } : {}),
          ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
          ...(responseOutputTokens !== undefined
            ? { responseOutputTokens }
            : {}),
          ...(classifiedError
            ? { error: classifiedError, isError: true }
            : {}),
          ...(hostedSearch ? { hostedSearch } : {}),
        };
        host.emit({ type: "message_end", message: host.currentAssistant });
        host.activeProviderRetryAttempt = 0;
        host.streamStartedAt = undefined;
        host.currentAssistant = undefined;
        if (exemptSilence) {
          // Accepted silence is still nothing worth resending: keep it out
          // of the runtime entries, exactly as a restored transcript would,
          // and out of pi's transcript state so the next request carries no
          // empty assistant message. pi appends the message before it
          // notifies listeners; the identity check keeps this from touching
          // anything else should that order ever change.
          const messages = host.agent.state.messages;
          if (messages.at(-1) === event.message) {
            host.setAgentMessages(messages.slice(0, -1));
          }
        } else if (!failed && !aborted && !emptyResponse) {
          host.appendLiveEntry(assistantId, event.message);
        } else {
          host.turnHadError = true;
        }
        if (diagnosticError) {
          host.terminateParentTurn();
          host.emit({ type: "error", error: diagnosticError });
        }
      }
      break;
    }
    case "tool_execution_start": {
      const startedAt = Date.now();
      host.clearAgentActivity();
      host.activeToolCalls.set(event.toolCallId, {
        toolName: event.toolName,
        args: event.args,
        startedAt,
      });
      host.emit({
        type: "tool_start",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
      }, undefined, startedAt);
      break;
    }
    case "tool_execution_update":
      host.emit({
        type: "tool_update",
        toolCallId: event.toolCallId,
        partialResult: event.partialResult,
      });
      break;
    case "tool_execution_end":
      // The agent issues the follow-up provider request as soon as the tool
      // results are in, so this is the anchor for the next providerWaitMs.
      {
        const endedAt = Date.now();
        const activeTool = host.activeToolCalls.get(event.toolCallId);
        host.activeToolCalls.delete(event.toolCallId);
        if (
          host.activeToolCalls.size === 0 &&
          !host.disposed &&
          !host.runCancelled &&
          host.agentActivity?.phase !== "waiting-subagents"
        ) {
          host.setAgentActivity({ phase: "preparing", since: Date.now() });
        }
        const toolUsage = activeTool
          ? estimateToolTokenUsage(
              host.model,
              event.toolCallId,
              activeTool.toolName,
              activeTool.args,
              event.result,
              event.isError,
              endedAt,
            )
          : undefined;
        host.requestStartedAt = endedAt;
        host.emit({
          type: "tool_end",
          toolCallId: event.toolCallId,
          result: event.result,
          isError: event.isError,
          ...(toolUsage ? { toolUsage } : {}),
        }, undefined, endedAt);
        if (activeTool?.toolName === SUBAGENT_TOOL_NAME && isRecord(event.result)) {
          const details = event.result.details;
          const record = isRecord(details) && typeof details.delegationId === "string"
            ? host.delegations.get(details.delegationId)
            : undefined;
          if (record) {
            record.taskMessage = taskMessageSnapshot({
              ...activeTool,
              toolCallId: event.toolCallId,
              result: event.result,
              endedAt,
              ...(toolUsage ? { toolUsage } : {}),
            });
            // A fast delegate may settle before its Task tool_end arrives.
            host.publishDelegationSettlement(record);
          }
        }
      }
      break;
    case "turn_end":
      if (
        host.suppressOverflowRunEnd ||
        host.suppressProviderRetryRunEnd ||
        host.suppressSilentTurnRunEnd ||
        host.suppressProgressTurnRunEnd ||
        host.keepTurnOpenForDelegates()
      )
        break;
      const subagentUsage = host.turnSubagentUsage;
      host.turnSubagentUsage = undefined;
      host.emit({
        type: "turn_end",
        ...(subagentUsage ? { subagentUsage } : {}),
      });
      break;
    case "agent_end":
      // Input admitted after pi's last queue poll still belongs to this turn.
      // Continue after the current run settles; never wake the follow-up FIFO.
      if (host.pendingSteering.size && host.acceptingSteering && !host.runCancelled && !host.turnHadError) break;
      if (
        host.suppressOverflowRunEnd ||
        host.suppressProviderRetryRunEnd ||
        host.suppressSilentTurnRunEnd ||
        host.suppressProgressTurnRunEnd ||
        host.keepTurnOpenForDelegates()
      )
        break;
      host.acceptingSteering = false;
      host.retainPendingSteering();
      host.autonomousExecution = false;
      host.clearAgentActivity();
      host.reportMutationTermination();
      host.emit({
        type: "agent_end",
        messageIds: [],
      });
      host.cacheWarmer.onAgentSettled();
      break;
    default:
      break;
  }
}

/**
 * The recovery guard stops the agent loop by terminating the tool batch, so
 * the turn would otherwise end on a failed tool card with nothing said. Give
 * it the same visible, retriable error row an empty response gets: the user
 * learns the agent stopped on purpose, and the UI keeps its continue
 * affordance (spec 18-line-anchored-edit-contract §9.3).
 */

