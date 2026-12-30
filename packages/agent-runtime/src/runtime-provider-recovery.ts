import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import {
  checkpointGeneration,
  type AgentActivity,
  type AgentActivityError,
  type AgentEventEnvelope,
  type ContextCompactionRecord,
} from "@loom/shared";
import { isRecord } from "./agent-messages.js";
import type { classifyAgentError } from "./agent-errors.js";
import { PROGRESS_TURN_NUDGE, SILENT_TURN_NUDGE } from "./compaction-policy.js";
import { rebuildNodeNetworkTransport } from "./node-proxy.js";
import {
  PROVIDER_RATE_LIMIT_MAX_RETRIES,
  PROVIDER_TRANSIENT_MAX_RETRIES,
  delayWithAbort,
  isTransientProviderRetryCode,
  providerRateLimitDelayMs,
  providerSetupRetryDelayMs,
} from "./provider-retry.js";
import {
  explainsProviderFetchFailure,
  withProviderFetchFailure,
  type ProviderFetchFailure,
  type ProviderTransportHealth,
} from "./provider-transport-recovery.js";
import { removeTrailingAssistantMessages } from "./system-transcript.js";

export type ClassifiedError = ReturnType<typeof classifyAgentError>;

/**
 * Host contract for provider retry, transport recovery, silent-turn reruns,
 * overflow recovery, and autonomous progress-only turn continuation.
 */
export interface RuntimeProviderRecoveryHost {
  readonly sessionId: string;
  readonly agent: Agent;
  readonly providerTransportHealth: ProviderTransportHealth;
  readonly mutationFailureCounts: Map<string, number>;
  readonly mutationRecoveryGraces: Set<string>;
  getDisposed(): boolean;
  getInfiniteProviderRetry(): boolean;
  getProviderResponseStatus(): number | undefined;
  getProviderRetryHeaders(): Record<string, string> | undefined;
  getProviderFetchFailure(): ProviderFetchFailure | undefined;
  setProviderFetchFailure(value: ProviderFetchFailure | undefined): void;
  setProviderRetryHeaders(value: Record<string, string> | undefined): void;
  getProviderRequestMessages(): number | undefined;
  getProviderRequestBytes(): number | undefined;
  getActiveCompaction(): ContextCompactionRecord | undefined;
  getProviderTransientRetryAttempt(): number;
  setProviderTransientRetryAttempt(value: number): void;
  getProviderRateLimitRetryAttempt(): number;
  setProviderRateLimitRetryAttempt(value: number): void;
  getActiveProviderRetryAttempt(): number;
  setActiveProviderRetryAttempt(value: number): void;
  setProviderRetryInProgress(value: boolean): void;
  setSuppressProviderRetryRunEnd(value: boolean): void;
  setProviderRetryAbort(controller: AbortController | undefined): void;
  getPendingProviderRetry(): ClassifiedError | undefined;
  setPendingProviderRetry(value: ClassifiedError | undefined): void;
  getPendingOverflow(): boolean;
  setPendingOverflow(value: boolean): void;
  setOverflowRecoveryAttempted(value: boolean): void;
  setOverflowRecoveryInProgress(value: boolean): void;
  setSuppressOverflowRunEnd(value: boolean): void;
  getPendingSilentTurnRerun(): boolean;
  setPendingSilentTurnRerun(value: boolean): void;
  setSilentTurnRerunAttempted(value: boolean): void;
  setSilentTurnRerunInProgress(value: boolean): void;
  setSuppressSilentTurnRunEnd(value: boolean): void;
  getPendingProgressTurnRerun(): boolean;
  setPendingProgressTurnRerun(value: boolean): void;
  setProgressTurnRerunAttempted(value: boolean): void;
  setProgressTurnRerunInProgress(value: boolean): void;
  setSuppressProgressTurnRunEnd(value: boolean): void;
  setAllowSilentCompletion(value: boolean): void;
  getProviderRetryAbort(): AbortController | undefined;
  setPendingMutationTermination(value: undefined): void;
  getCompactionAborted(): boolean;
  setTurnHadError(value: boolean): void;
  setRequestStartedAt(ts: number): void;
  setAgentMessages(messages: AgentMessage[]): void;
  agentSystemPromptContent(): string;
  setAgentSystemPrompt(prompt: string): void;
  setAgentActivity(activity: AgentActivity): void;
  emit(event: AgentEventEnvelope["event"], turnId?: string): void;
  runCompaction(
    reason: "overflow",
    allowFallback: boolean,
    phase: "active_turn",
  ): Promise<boolean>;
  terminateParentTurn(): void;
  finalizeCurrentAssistant(
    status: "aborted" | "error",
    error?: ClassifiedError,
  ): void;
  waitForIdleAndSteering(): Promise<void>;
}

export function buildRetryActivityError(
  error: ClassifiedError,
  providerResponseStatus: number | undefined,
): AgentActivityError {
  const detailStatus = isRecord(error.details)
    ? error.details.providerStatus
    : undefined;
  const detailNetworkCode = isRecord(error.details)
    ? error.details.networkCode
    : undefined;
  const providerStatus =
    typeof detailStatus === "number" ? detailStatus : providerResponseStatus;
  return {
    code: error.code,
    message: error.message,
    ...(typeof providerStatus === "number" ? { providerStatus } : {}),
    // While the turn is still retrying, the transport errno is the only thing
    // that tells a DNS failure from a TLS failure from a dropped socket; the
    // localized summary cannot (issue #234).
    ...(typeof detailNetworkCode === "string"
      ? { networkCode: detailNetworkCode }
      : {}),
  };
}

/**
 * Claim a retry without exposing an intermediate error to the user. Rate
 * limits use one shared ten-retry budget across request setup and stream
 * recovery. Other transient failures share their own bounded budget across both
 * phases.
 */
export function claimProviderRetry(
  host: RuntimeProviderRecoveryHost,
  error: ClassifiedError,
  phase: "request" | "stream",
): number | undefined {
  if (!error.retriable || error.details?.origin === "local") return undefined;
  const infinite = host.getInfiniteProviderRetry();
  if (error.code === "PROVIDER_RATE_LIMITED") {
    const current = host.getProviderRateLimitRetryAttempt();
    if (!infinite && current >= PROVIDER_RATE_LIMIT_MAX_RETRIES) {
      return undefined;
    }
    const attempt = current + 1;
    host.setProviderRateLimitRetryAttempt(attempt);
    host.setActiveProviderRetryAttempt(attempt);
    return attempt;
  }

  // Request setup and stream delivery share this counter.
  void phase;
  if (!isTransientProviderRetryCode(error.code)) return undefined;
  const current = host.getProviderTransientRetryAttempt();
  if (!infinite && current >= PROVIDER_TRANSIENT_MAX_RETRIES) {
    return undefined;
  }
  const attempt = current + 1;
  host.setProviderTransientRetryAttempt(attempt);
  host.setActiveProviderRetryAttempt(attempt);
  return attempt;
}

export function enrichProviderErrorWithDiagnostics(
  host: RuntimeProviderRecoveryHost,
  error: ClassifiedError,
  phase: "request" | "stream",
  providerWaitMs?: number,
  streamMs?: number,
): ClassifiedError {
  if (error.details?.origin === "local") return error;
  const fetchFailure = host.getProviderFetchFailure();
  const explained = withProviderFetchFailure(error, fetchFailure);
  const existingDetails = explained.details ?? {};
  const retryAttempt =
    error.code === "PROVIDER_RATE_LIMITED"
      ? host.getProviderRateLimitRetryAttempt()
      : isTransientProviderRetryCode(error.code)
        ? host.getProviderTransientRetryAttempt()
        : 0;
  const captured =
    fetchFailure !== undefined && explainsProviderFetchFailure(error.code)
      ? fetchFailure
      : undefined;
  const requestMessages = host.getProviderRequestMessages();
  const requestBytes = host.getProviderRequestBytes();
  const activeCompaction = host.getActiveCompaction();
  const responseStatus = host.getProviderResponseStatus();
  return {
    ...explained,
    details: {
      ...existingDetails,
      phase: captured ? "request" : phase,
      ...(requestMessages !== undefined ? { requestMessages } : {}),
      ...(requestBytes !== undefined ? { requestBytes } : {}),
      ...(activeCompaction
        ? {
            compactionGeneration: checkpointGeneration(
              activeCompaction.details,
            ),
          }
        : {}),
      ...(providerWaitMs !== undefined ? { providerWaitMs } : {}),
      ...(streamMs !== undefined ? { streamMs } : {}),
      ...(responseStatus !== undefined &&
      existingDetails.providerStatus === undefined
        ? { providerStatus: responseStatus }
        : {}),
      ...(retryAttempt > 0 ? { retryAttempt } : {}),
    },
  };
}

export function recoverProviderTransport(
  host: Pick<
    RuntimeProviderRecoveryHost,
    "sessionId" | "providerTransportHealth"
  >,
  failure: ProviderFetchFailure,
): void {
  if (!host.providerTransportHealth.observeFailure(failure)) return;
  const result = rebuildNodeNetworkTransport();
  process.stderr.write(
    `[agent-runtime] provider transport ${
      result.rebuilt ? "rebuilt after" : "rebuild skipped within throttling for"
    } a ${failure.category} failure (session=${host.sessionId} route=${result.route})\n`,
  );
}

export function clearMutationRecovery(
  host: Pick<
    RuntimeProviderRecoveryHost,
    "mutationFailureCounts" | "mutationRecoveryGraces"
  >,
  owner: string,
): void {
  const prefix = `${owner}\0`;
  for (const key of host.mutationFailureCounts.keys()) {
    if (key.startsWith(prefix)) host.mutationFailureCounts.delete(key);
  }
  for (const key of host.mutationRecoveryGraces) {
    if (key.startsWith(prefix)) host.mutationRecoveryGraces.delete(key);
  }
}

export function resetRunRecoveryState(host: RuntimeProviderRecoveryHost): void {
  host.setPendingOverflow(false);
  host.setOverflowRecoveryAttempted(false);
  host.setOverflowRecoveryInProgress(false);
  host.setSuppressOverflowRunEnd(false);
  host.setPendingProviderRetry(undefined);
  host.setProviderTransientRetryAttempt(0);
  host.setProviderRateLimitRetryAttempt(0);
  host.setProviderRetryHeaders(undefined);
  host.setProviderFetchFailure(undefined);
  host.providerTransportHealth.reset();
  host.setActiveProviderRetryAttempt(0);
  host.setProviderRetryInProgress(false);
  host.setSuppressProviderRetryRunEnd(false);
  host.setProviderRetryAbort(undefined);
  host.setPendingSilentTurnRerun(false);
  host.setSilentTurnRerunAttempted(false);
  host.setAllowSilentCompletion(false);
  host.setSilentTurnRerunInProgress(false);
  host.setSuppressSilentTurnRunEnd(false);
  host.setPendingProgressTurnRerun(false);
  host.setProgressTurnRerunAttempted(false);
  host.setProgressTurnRerunInProgress(false);
  host.setSuppressProgressTurnRunEnd(false);
  host.getProviderRetryAbort()?.abort();
  host.setProviderRetryAbort(undefined);
  clearMutationRecovery(host, "parent");
  host.setPendingMutationTermination(undefined);
  host.setTurnHadError(false);
}

export async function retryPendingProviderFailure(
  host: RuntimeProviderRecoveryHost,
): Promise<void> {
  const retryError = host.getPendingProviderRetry();
  if (!retryError) return;
  const retryAttempt =
    host.getActiveProviderRetryAttempt() ||
    (retryError.code === "PROVIDER_RATE_LIMITED"
      ? host.getProviderRateLimitRetryAttempt()
      : host.getProviderTransientRetryAttempt() || 1);
  host.setActiveProviderRetryAttempt(retryAttempt);
  host.setPendingProviderRetry(undefined);

  const messages = removeTrailingAssistantMessages(host.agent.state.messages);
  host.setAgentMessages(messages);

  host.setProviderRetryInProgress(true);
  host.setRequestStartedAt(Date.now());
  const controller = new AbortController();
  host.setProviderRetryAbort(controller);
  try {
    const headers = host.getProviderRetryHeaders();
    const delayMs =
      retryError.code === "PROVIDER_RATE_LIMITED"
        ? providerRateLimitDelayMs(
            retryAttempt || host.getProviderRateLimitRetryAttempt(),
            headers,
          )
        : providerSetupRetryDelayMs(retryAttempt, undefined, headers);
    host.setAgentActivity({
      phase: "retrying",
      since: Date.now(),
      attempt: retryAttempt,
      ...(host.getInfiniteProviderRetry() ? { infinite: true } : {}),
      retryDelayMs: delayMs,
      error: buildRetryActivityError(
        retryError,
        host.getProviderResponseStatus(),
      ),
    });
    await delayWithAbort(delayMs, controller.signal);
    if (host.getDisposed()) throw new Error("runtime disposed");
    host.setSuppressProviderRetryRunEnd(false);
    await host.agent.continue();
    await host.waitForIdleAndSteering();
  } finally {
    host.setProviderRetryAbort(undefined);
    host.setActiveProviderRetryAttempt(0);
    host.setProviderRetryInProgress(false);
    host.setSuppressProviderRetryRunEnd(false);
  }
}

export async function rerunSilentTurn(
  host: RuntimeProviderRecoveryHost,
): Promise<void> {
  if (!host.getPendingSilentTurnRerun()) return;
  host.setPendingSilentTurnRerun(false);
  host.setSuppressSilentTurnRunEnd(false);

  const messages = removeTrailingAssistantMessages(host.agent.state.messages);
  host.setAgentMessages(messages);

  const promptBefore = host.agentSystemPromptContent();
  const promptWithNudge = `${promptBefore}\n\n${SILENT_TURN_NUDGE}`;
  host.setAgentSystemPrompt(promptWithNudge);
  host.setSilentTurnRerunInProgress(true);
  host.setRequestStartedAt(Date.now());
  host.setAgentActivity({ phase: "recovering", since: Date.now() });
  try {
    if (host.getDisposed()) throw new Error("runtime disposed");
    await host.agent.continue();
    await host.waitForIdleAndSteering();
  } finally {
    if (host.agentSystemPromptContent() === promptWithNudge) {
      host.setAgentSystemPrompt(promptBefore);
    }
    host.setSilentTurnRerunInProgress(false);
    host.setSuppressSilentTurnRunEnd(false);
  }
}

export async function rerunProgressOnlyTurn(
  host: RuntimeProviderRecoveryHost,
): Promise<void> {
  if (!host.getPendingProgressTurnRerun()) return;
  host.setPendingProgressTurnRerun(false);
  host.setSuppressProgressTurnRunEnd(false);

  const messages = removeTrailingAssistantMessages(host.agent.state.messages);
  host.setAgentMessages(messages);

  const promptBefore = host.agentSystemPromptContent();
  const promptWithNudge = `${promptBefore}\n\n${PROGRESS_TURN_NUDGE}`;
  host.setAgentSystemPrompt(promptWithNudge);
  host.setProgressTurnRerunInProgress(true);
  host.setRequestStartedAt(Date.now());
  host.setAgentActivity({ phase: "recovering", since: Date.now() });
  try {
    if (host.getDisposed()) throw new Error("runtime disposed");
    host.setSuppressProgressTurnRunEnd(false);
    await host.agent.continue();
    await host.waitForIdleAndSteering();
  } finally {
    if (host.agentSystemPromptContent() === promptWithNudge) {
      host.setAgentSystemPrompt(promptBefore);
    }
    host.setProgressTurnRerunInProgress(false);
    host.setSuppressProgressTurnRunEnd(false);
  }
}

export async function runPendingRecoveries(
  host: RuntimeProviderRecoveryHost,
): Promise<boolean> {
  while (
    host.getPendingProviderRetry() ||
    host.getPendingOverflow() ||
    host.getPendingSilentTurnRerun() ||
    host.getPendingProgressTurnRerun()
  ) {
    if (host.getPendingProviderRetry()) {
      await retryPendingProviderFailure(host);
      continue;
    }
    if (host.getPendingOverflow()) {
      host.setPendingOverflow(false);
      host.setSuppressOverflowRunEnd(false);
      host.setOverflowRecoveryAttempted(true);
      host.setOverflowRecoveryInProgress(true);
      try {
        const messages = removeTrailingAssistantMessages(
          host.agent.state.messages,
        );
        host.setAgentMessages(messages);
        const compacted = await host.runCompaction(
          "overflow",
          true,
          "active_turn",
        );
        if (!compacted) {
          host.terminateParentTurn();
          if (host.getCompactionAborted()) {
            host.finalizeCurrentAssistant("aborted");
            host.emit({ type: "turn_end" });
            host.emit({ type: "agent_end", messageIds: [] });
            return false;
          }
          const error = {
            code: "CONTEXT_COMPACTION_FAILED",
            message: "Context overflow recovery could not create a checkpoint",
            retriable: false,
          } satisfies ClassifiedError;
          host.finalizeCurrentAssistant("error", error);
          host.emit({ type: "error", error });
          return false;
        }
        host.setTurnHadError(false);
        host.setRequestStartedAt(Date.now());
        await host.agent.continue();
        await host.waitForIdleAndSteering();
      } finally {
        host.setOverflowRecoveryInProgress(false);
      }
      continue;
    }
    if (host.getPendingSilentTurnRerun()) {
      await rerunSilentTurn(host);
      continue;
    }
    await rerunProgressOnlyTurn(host);
  }
  return true;
}
