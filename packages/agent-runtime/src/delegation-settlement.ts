import type {
  AgentActivity,
  AgentActivityAgentPhase,
  AgentEventEnvelope,
  MessageUsage,
  UiMessage,
} from "@loom/shared";
import { addUsage } from "@loom/shared";
import { isRecord, truncateTextWithMarker } from "./agent-messages.js";
import {
  delegateWorktreeNote,
  type DelegateWorktreeSettlement,
} from "./delegate-worktree.js";
import type { DelegationChainRegistry } from "./delegation-chain.js";
import { extractReadFiles, isReadOnlyToolName } from "./delegation-history.js";
import { settledDelegationMessage } from "./delegation-message.js";
import type {
  DelegationRecord,
  DelegationRegistry,
} from "./delegation-registry.js";
import {
  DELEGATION_RESUME_PROMPT,
  MAX_RETAINED_DELEGATIONS,
  delegationSummary,
  formatDelegationHeartbeat,
  formatDelegationResults,
  waitingSubagentsActivity,
} from "./delegation-tools.js";
import type { RuntimeHost } from "./host-client.js";
import {
  MAX_SUBAGENT_REPORT_CHARS,
  type SubagentRunResult,
} from "./subagent.js";

/** Narrow view of the `tool_end` agent event; the envelope carries the rest. */
type ToolEndEvent = {
  type: "tool_end";
  toolCallId: string;
  result: unknown;
  isError?: boolean;
};

/** Narrow view of the `tool_start` agent event; the envelope carries the rest. */
type ToolStartEvent = {
  type: "tool_start";
  toolCallId: string;
  toolName: string;
  args?: unknown;
};

/** Runtime callbacks and state needed by delegation settlement and auto-resume. */
export type DelegationSettlementHost = {
  readonly sessionId: string;
  readonly host: RuntimeHost;
  readonly hostTaskLeases: boolean;
  readonly delegations: DelegationRegistry;
  readonly delegationChains: DelegationChainRegistry;
  readonly transcriptHistory: UiMessage[];
  readonly appendedDelegationRowIds: Set<string>;
  getDisposed(): boolean;
  getRunCancelled(): boolean;
  getTurnHadError(): boolean;
  getTurnEpoch(): number;
  getAgentActivity(): AgentActivity | undefined;
  setAgentActivity(activity: AgentActivity): void;
  clearAgentActivity(): void;
  addTurnSubagentUsage(usage: MessageUsage): void;
  clearMutationRecovery(delegationId: string): void;
  emit(event: AgentEventEnvelope["event"], turnId?: string): void;
  publishDelegationSettlement(record: DelegationRecord): void;
  terminateParentTurn(): void;
  getPendingSteeringSize(): number;
  getSteeringWaitAbort(): AbortController | undefined;
  setSteeringWaitAbort(controller: AbortController | undefined): void;
  setRequestStartedAt(ts: number): void;
  promptAgent(text: string): Promise<void>;
  waitForIdleAndSteering(): Promise<void>;
  runPendingRecoveries(): Promise<boolean>;
};

/** Ask host-core to settle a delegate worktree; returns a report note. */
export async function settleDelegateWorktreeCall(
  host: DelegationSettlementHost,
  worktreeKey: string,
  merge: boolean,
  delegationId: string,
): Promise<string> {
  const resume = `Task(resume: "${delegationId}")`;
  try {
    const { settlement } = await host.host.call<{
      settlement: DelegateWorktreeSettlement;
    }>("worktree.delegate.settle", {
      sessionId: host.sessionId,
      delegationId: worktreeKey,
      merge,
    });
    return delegateWorktreeNote(settlement, resume);
  } catch (error) {
    return `Isolated worktree: merge-back failed (${
      error instanceof Error ? error.message : String(error)
    }); the subagent's changes are kept. Continue with ${resume} to retry.`;
  }
}

/**
 * Settle a delegate's worktree before its report is published: a completed
 * run is merged back into the session worktree, anything else is kept for a
 * resume. The outcome is appended to the report the parent reads.
 */
export async function finishDelegationRun(
  host: DelegationSettlementHost,
  record: DelegationRecord,
  result: SubagentRunResult,
): Promise<void> {
  if (host.hostTaskLeases && record.status === "running") {
    try {
      await host.host.call("tasks.complete", {
        sessionId: host.sessionId,
        turnId: record.taskTurnId,
        taskId: record.delegationId,
        status: result.status,
        report: result.report,
        errorCode: result.error?.code,
      });
    } catch (error) {
      result = {
        ...result,
        status: "failed",
        report: "",
        error: {
          code: "TASK_COMMIT_FAILED",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }
  if (record.worktreeKey && record.status === "running") {
    const note = await settleDelegateWorktreeCall(
      host,
      record.worktreeKey,
      result.status === "completed",
      record.delegationId,
    );
    if (note) {
      result = {
        ...result,
        report: result.report ? `${result.report}\n\n${note}` : note,
      };
    }
  }
  settleDelegationRecord(host, record, result);
}

/** Records a settled run and wakes every TaskWait waiting on it. */
export function settleDelegationRecord(
  host: DelegationSettlementHost,
  record: DelegationRecord,
  result: SubagentRunResult,
): void {
  if (record.status !== "running") return;
  if (
    result.status === "aborted" &&
    record.parentErrorInterrupted &&
    !record.stopRequested
  ) {
    const message = `The parent turn failed and interrupted this delegation. Continue it with Task(resume: "${record.delegationId}").`;
    result = {
      ...result,
      status: "failed",
      report: truncateTextWithMarker(
        `${message}\n\n${result.report}`,
        MAX_SUBAGENT_REPORT_CHARS,
        "\n[report truncated]\n",
      ),
      error: {
        code: "SUBAGENT_PARENT_FAILED",
        message,
        resumeId: record.delegationId,
      },
    };
  }
  if (!host.delegations.settle(record, result)) return;
  try {
    if (result.usage) {
      host.addTurnSubagentUsage(result.usage);
    }
    host.delegationChains.settle(record.delegateSessionId, record.status);
    // An aborted call never sends `tool_end`, so a settled run drops whatever
    // its calls left behind rather than pinning those arguments for the session.
    for (const toolCallId of record.pendingToolCallIds ?? []) {
      host.delegations.untrackToolCall(toolCallId);
      host.delegations.clearMutationTermination(toolCallId);
    }
    record.pendingToolCallIds = undefined;
    host.publishDelegationSettlement(record);
  } catch {
    process.stderr.write(
      `[agent-runtime] delegation settlement side effect failed (session=${host.sessionId} delegation=${record.delegationId})\n`,
    );
  } finally {
    host.clearMutationRecovery(record.delegationId);
    refreshDelegationWaitActivity(host);
    // The settlement reaches `TaskList` on its next read; nothing here may
    // touch the system prompt, which would invalidate the provider's prompt
    // cache mid-session (ADR 0337).
    host.delegations.prune(MAX_RETAINED_DELEGATIONS);
  }
}

export function publishDelegationSettlementEvent(
  host: DelegationSettlementHost,
  record: DelegationRecord,
): void {
  if (!record.taskMessage) return;
  const original = record.taskMessage.toolResult;
  const details =
    isRecord(original) && isRecord(original.details) ? original.details : undefined;
  if (
    record.status === "running" &&
    details?.modelId === record.modelId &&
    details?.thinkingLevel === record.thinkingLevel
  ) {
    return;
  }
  host.emit(
    {
      type: "message_end",
      message: settledDelegationMessage(record.taskMessage, delegationSummary(record)),
    },
    record.taskTurnId,
  );
}

/**
 * Current-turn delegates whose report the parent has not seen yet: still
 * running, or settled before the parent idled and never read through
 * `TaskWait`. A delegate that finished in a few hundred milliseconds is
 * "done and unpublished", not "unfinished"; keying the idle resume on
 * running delegates alone dropped such reports (#226). Stopped and
 * aborted runs are not auto-delivered.
 */
export function pendingCurrentTurnDelegations(
  host: DelegationSettlementHost,
): DelegationRecord[] {
  const epoch = host.getTurnEpoch();
  return host.delegations.all().filter(
    (record) =>
      record.startedEpoch === epoch &&
      !record.reportDelivered &&
      record.status !== "stopped" &&
      record.status !== "aborted",
  );
}

export function currentTurnDelegations(
  host: DelegationSettlementHost,
): DelegationRecord[] {
  const epoch = host.getTurnEpoch();
  return host.delegations
    .running()
    .filter((record) => record.startedEpoch === epoch);
}

/** D328 keeps the turn open on parent idle, not on a fatal parent error. */
export function keepTurnOpenForDelegates(host: DelegationSettlementHost): boolean {
  return (
    (host.delegations.running().length > 0 ||
      pendingCurrentTurnDelegations(host).length > 0) &&
    !host.getRunCancelled() &&
    !host.getTurnHadError()
  );
}

export function noteDelegationActivityEvent(
  host: DelegationSettlementHost,
  record: DelegationRecord,
  envelope: AgentEventEnvelope,
): void {
  record.lastActivityAt = Date.now();
  const event = envelope.event;
  if (event.type === "turn_start") {
    record.turns += 1;
    touchDelegationActivityPhase(host, record, "waiting-model");
    return;
  }
  if (event.type === "tool_start") {
    record.toolCalls += 1;
    touchDelegationActivityPhase(host, record, "tool", event.toolName);
    // The row a later `resume` replays needs the call's arguments, and
    // `tool_end` carries only the result (ADR 0279 §3).
    host.delegations.trackToolCall(event.toolCallId, {
      name: event.toolName,
      args: (envelope.event as ToolStartEvent).args,
    });
    (record.pendingToolCallIds ??= new Set()).add(event.toolCallId);
    return;
  }
  if (event.type === "tool_end") {
    touchDelegationActivityPhase(host, record, "waiting-model");
    appendDelegationTranscriptRow(
      host,
      record,
      envelope,
      toolRowFromDelegationEnvelope(host, envelope),
    );
    // The call is finished; its arguments are no longer needed.
    host.delegations.untrackToolCall(event.toolCallId);
    record.pendingToolCallIds?.delete(event.toolCallId);
    return;
  }
  if (event.type === "message_end" && event.message.role === "assistant") {
    appendDelegationTranscriptRow(host, record, envelope, event.message);
  }
  if (
    (event.type === "message_start" || event.type === "message_update") &&
    event.message.role === "assistant"
  ) {
    const thinking = Boolean(
      event.message.thinking?.trim() ||
        (event.type === "message_update" && event.deltaThinking),
    );
    const text = Boolean(
      event.message.content?.trim() ||
        (event.type === "message_update" && event.deltaText),
    );
    if (thinking && !text) touchDelegationActivityPhase(host, record, "thinking");
  }
}

/**
 * Keep `transcriptHistory` current with what a delegate produced, so a later
 * `Task.resume` in the same session replays the chain without waiting on
 * persistence (ADR 0276). A retried stream reuses the row id and appends once.
 */
function appendDelegationTranscriptRow(
  host: DelegationSettlementHost,
  record: DelegationRecord,
  envelope: AgentEventEnvelope,
  row: UiMessage,
): void {
  const tagged: UiMessage = {
    ...row,
    parentToolCallId: envelope.parentToolCallId ?? row.parentToolCallId,
    nestedParentToolCallId:
      envelope.nestedParentToolCallId ?? row.nestedParentToolCallId,
    agentName: envelope.agentName ?? row.agentName,
  };
  const key =
    tagged.role === "tool"
      ? `tool:${tagged.toolCallId ?? ""}`
      : `message:${tagged.id ?? ""}`;
  if (key.endsWith(":")) return;
  if (host.appendedDelegationRowIds.has(key)) return;
  host.appendedDelegationRowIds.add(key);
  host.transcriptHistory.push(tagged);
  if (tagged.role === "tool" && isReadOnlyToolName(tagged.toolName ?? "")) {
    const { files, lineCount } = extractReadFiles([tagged]);
    host.delegationChains.noteReads(record.delegateSessionId, files, lineCount);
  }
}

function toolRowFromDelegationEnvelope(
  host: DelegationSettlementHost,
  envelope: AgentEventEnvelope,
): UiMessage {
  const event = envelope.event as ToolEndEvent;
  const call = host.delegations.toolCall(event.toolCallId);
  const ts = new Date(envelope.ts ?? Date.now()).toISOString();
  return {
    id: `delegate-tool-${event.toolCallId}`,
    role: "tool",
    content: "",
    createdAt: ts,
    toolCompletedAt: ts,
    toolCallId: event.toolCallId,
    toolName: call?.name ?? "",
    toolArgs: call?.args,
    toolResult: event.result,
    toolStatus: event.isError ? "error" : "success",
    isError: Boolean(event.isError),
    parentToolCallId: envelope.parentToolCallId,
    nestedParentToolCallId: envelope.nestedParentToolCallId,
    agentName: envelope.agentName,
  };
}

function touchDelegationActivityPhase(
  host: DelegationSettlementHost,
  record: DelegationRecord,
  phase: AgentActivityAgentPhase,
  toolName?: string,
): void {
  const nextTool = toolName ?? record.lastToolName;
  if (record.lastPhase === phase && record.lastToolName === nextTool) return;
  record.lastPhase = phase;
  if (toolName) record.lastToolName = toolName;
  refreshDelegationWaitActivity(host);
}

export function beginDelegationWaitActivity(
  host: DelegationSettlementHost,
  targets: DelegationRecord[],
): void {
  const running = targets.filter((record) => record.status === "running");
  if (running.length === 0) return;
  host.delegations.waitTargets = targets;
  const current = host.getAgentActivity();
  const since =
    current?.phase === "waiting-subagents" ? current.since : Date.now();
  host.setAgentActivity(waitingSubagentsActivity(targets, since));
}

export function refreshDelegationWaitActivity(
  host: DelegationSettlementHost,
): void {
  const current = host.getAgentActivity();
  if (
    !host.delegations.waitTargets ||
    current?.phase !== "waiting-subagents"
  ) {
    return;
  }
  const running = host.delegations.waitTargets.filter(
    (record) => record.status === "running",
  );
  if (running.length === 0) return;
  host.setAgentActivity(
    waitingSubagentsActivity(host.delegations.waitTargets, current.since),
  );
}

export function endDelegationWaitActivity(
  host: DelegationSettlementHost,
): void {
  host.delegations.waitTargets = undefined;
  if (host.getAgentActivity()?.phase === "waiting-subagents") {
    host.clearAgentActivity();
  }
}

/**
 * Resolve once `targetCompleted` of the targets are settled, or the deadline
 * passes, or the calling run aborts. Returns true on timeout/abort.
 * `deadline` null waits until they settle (D328 auto-resume).
 */
export function waitForDelegations(
  targets: DelegationRecord[],
  targetCompleted: number,
  deadline: number | null,
  signal?: AbortSignal,
): Promise<boolean> {
  const settledCount = () =>
    targets.filter((record) => record.status !== "running").length;
  if (settledCount() >= targetCompleted) return Promise.resolve(false);
  if (signal?.aborted) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (timedOut: boolean) => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(timedOut);
    };
    const check = () => {
      if (settledCount() >= targetCompleted) finish(false);
    };
    for (const record of targets) {
      if (record.status === "running") {
        record.completion.then(check);
      }
    }
    const onAbort = () => finish(true);
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer =
      deadline === null
        ? undefined
        : setTimeout(() => finish(true), Math.max(0, deadline - Date.now()));
  });
}

/**
 * Keep the parent turn open until running delegates finish, then feed their
 * reports back so the main agent can continue (D328). User Stop / dispose
 * set `runCancelled` and abort the delegates instead. A parent fatal error
 * aborts leftover delegates and returns without a resume prompt (D352).
 */
export async function resumeAfterDelegationsLoop(
  host: DelegationSettlementHost,
): Promise<void> {
  if (host.getDisposed() || host.getRunCancelled() || host.getTurnHadError()) {
    if (host.getTurnHadError()) host.terminateParentTurn();
    return;
  }
  const epoch = host.getTurnEpoch();
  while (
    !host.getDisposed() &&
    !host.getRunCancelled() &&
    !host.getTurnHadError() &&
    epoch === host.getTurnEpoch() &&
    pendingCurrentTurnDelegations(host).length > 0
  ) {
    const targets = pendingCurrentTurnDelegations(host);
    beginDelegationWaitActivity(host, targets);
    const waitAbort = new AbortController();
    host.setSteeringWaitAbort(waitAbort);
    try {
      if (!host.getPendingSteeringSize()) {
        await waitForDelegations(targets, targets.length, null, waitAbort.signal);
      }
    } finally {
      if (host.getSteeringWaitAbort() === waitAbort) {
        host.setSteeringWaitAbort(undefined);
      }
      endDelegationWaitActivity(host);
    }
    if (
      host.getPendingSteeringSize() &&
      !host.getRunCancelled() &&
      !host.getTurnHadError()
    ) {
      await host.waitForIdleAndSteering();
      if (!(await host.runPendingRecoveries())) return;
      continue;
    }
    if (
      host.getDisposed() ||
      host.getRunCancelled() ||
      host.getTurnHadError() ||
      epoch !== host.getTurnEpoch()
    ) {
      if (host.getTurnHadError()) host.terminateParentTurn();
      return;
    }
    const settled = targets.filter(
      (record) => record.status !== "running" && !record.reportDelivered,
    );
    if (settled.length === 0) return;
    const results = settled.map((record) => ({
      delegationId: record.delegationId,
      agent: record.agentName,
      status: record.status,
      report:
        record.result?.report ?? `(${record.status} without a report)`,
    }));
    const still = currentTurnDelegations(host);
    const heartbeat =
      still.length > 0
        ? `Still running:\n${still.map(formatDelegationHeartbeat).join("\n")}`
        : "";
    const formatted = formatDelegationResults(results);
    for (const record of settled) {
      if (formatted.includedDelegationIds.has(record.delegationId)) {
        record.reportDelivered = true;
      }
    }
    const text = [DELEGATION_RESUME_PROMPT, formatted.text, heartbeat]
      .filter((part) => part.trim())
      .join("\n\n");
    host.setRequestStartedAt(Date.now());
    await host.promptAgent(text);
    await host.waitForIdleAndSteering();
    if (!(await host.runPendingRecoveries())) return;
    if (host.getTurnHadError() || epoch !== host.getTurnEpoch()) {
      if (host.getTurnHadError()) host.terminateParentTurn();
      return;
    }
  }
}

export { addUsage };
