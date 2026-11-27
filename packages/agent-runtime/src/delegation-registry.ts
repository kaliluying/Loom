import type {
  AgentActivityAgentPhase,
  SubagentPermission,
  SubagentRunStatus,
  SubagentThinkingLevel,
  UiMessage,
} from "@pi-desktop/shared";
import type { SubagentRunResult } from "./subagent.js";

export type DelegationStatus = "running" | SubagentRunStatus | "stopped";

/**
 * One background delegation owned by the session runtime. `completion`
 * resolves when the delegate settles; `abort` stops the delegate's agent.
 */
export type DelegationRecord = {
  delegationId: string;
  /** Parent `Task` toolCallId that started this delegation. */
  parentToolCallId?: string;
  /** True when the delegate declares file-mutating tools (`Write` / `Edit`). */
  writable?: boolean;
  /**
   * Chain id under which the Python Host keeps this Write/Edit subagent's own git
   * worktree in an isolated session (ADR 0329); absent otherwise.
   */
  worktreeKey?: string;
  /** Original Task transcript snapshot, available after its immediate result. */
  taskMessage?: UiMessage;
  taskTurnId?: string;
  agentName: string;
  modelId: string;
  thinkingLevel: SubagentThinkingLevel;
  status: DelegationStatus;
  startedAt: number;
  completedAt?: number;
  result?: SubagentRunResult;
  completion: Promise<void>;
  resolveCompletion: () => void;
  abort: () => void;
  /** True when `TaskStop` asked for this stop, so an aborted run reads as
   * `stopped` rather than `aborted`. */
  stopRequested: boolean;
  /** System interruption preserves resume eligibility; explicit Stop wins. */
  parentErrorInterrupted?: boolean;
  turns: number;
  toolCalls: number;
  lastToolName?: string;
  lastPhase?: AgentActivityAgentPhase;
  lastActivityAt: number;
  /** `prompt()` / `executeApprovedPlan()` generation that started this run.
   * Resume-after-idle only waits for the current turn's delegates (D352). */
  startedEpoch: number;
  /** The settled report reached the parent's context once: through a
   * `TaskWait` result or the resume-after-idle prompt. Auto-delivery is a
   * single shot per record. */
  reportDelivered: boolean;
  /** Stable chain identity; never appears in a tool parameter (ADR 0279). */
  delegateSessionId: string;
  /** Prior `delegationId` this run continues, when `Task.resume` was set. */
  resumedFrom?: string;
  /** Model the run kept before the resume could not re-resolve it (ADR 0279
   * §4): recorded so the parent can see that the delegate's binding moved. */
  modelChangedFrom?: string;
  /** `toolCallId`s of this run's calls that have not ended yet: dropped when the
   * run settles, so an aborted call cannot pin its captured arguments. */
  pendingToolCallIds?: Set<string>;
};

/** A delegate tool call seen through the parent's event stream. */
export type DelegateToolCall = {
  name: string;
  args: unknown;
};

export type MutationTermination = { code: string; message: string };

/**
 * The delegation state one session runtime owns: which delegates are running,
 * which tool calls belong to them, and the per-call facts the host needs when
 * one of those calls executes. Lifecycle transitions still live in the runtime
 * until they can take the event and worktree ports with them.
 */
export class DelegationRegistry {
  private readonly records = new Map<string, DelegationRecord>();
  private readonly toolCalls = new Map<string, DelegateToolCall>();
  private readonly permissionScopes = new Map<string, SubagentPermission>();
  private readonly worktrees = new Map<string, string>();
  private readonly mutationTerminations = new Map<string, MutationTermination>();
  /** Delegates a `TaskWait` call is currently blocked on, if any. */
  waitTargets?: DelegationRecord[];

  add(record: DelegationRecord): void {
    this.records.set(record.delegationId, record);
  }

  remove(delegationId: string): void {
    this.records.delete(delegationId);
  }

  get(delegationId: string): DelegationRecord | undefined {
    return this.records.get(delegationId);
  }

  has(delegationId: string): boolean {
    return this.records.has(delegationId);
  }

  all(): DelegationRecord[] {
    return [...this.records.values()];
  }

  running(): DelegationRecord[] {
    return this.all().filter((record) => record.status === "running");
  }

  trackToolCall(toolCallId: string, call: DelegateToolCall): void {
    this.toolCalls.set(toolCallId, call);
  }

  toolCall(toolCallId: string): DelegateToolCall | undefined {
    return this.toolCalls.get(toolCallId);
  }

  untrackToolCall(toolCallId: string): void {
    this.toolCalls.delete(toolCallId);
  }

  setPermissionScope(toolCallId: string, scope: SubagentPermission): void {
    this.permissionScopes.set(toolCallId, scope);
  }

  permissionScope(toolCallId: string): SubagentPermission | undefined {
    return this.permissionScopes.get(toolCallId);
  }

  clearPermissionScope(toolCallId: string): void {
    this.permissionScopes.delete(toolCallId);
  }

  setWorktree(toolCallId: string, worktreeKey: string): void {
    this.worktrees.set(toolCallId, worktreeKey);
  }

  worktreeKey(toolCallId: string): string | undefined {
    return this.worktrees.get(toolCallId);
  }

  clearWorktree(toolCallId: string): void {
    this.worktrees.delete(toolCallId);
  }

  setMutationTermination(toolCallId: string, termination: MutationTermination): void {
    this.mutationTerminations.set(toolCallId, termination);
  }

  /** Read and forget: the termination is reported once, when the call ends. */
  takeMutationTermination(toolCallId: string): MutationTermination | undefined {
    const termination = this.mutationTerminations.get(toolCallId);
    this.mutationTerminations.delete(toolCallId);
    return termination;
  }

  clearMutationTermination(toolCallId: string): void {
    this.mutationTerminations.delete(toolCallId);
  }

  /** Drop the per-call bookkeeping; settled records stay readable. */
  /**
   * Record a settled run. The status transition lives here so a stopped or
   * already settled record cannot be rewritten by a late result.
   * Returns false when the run had already settled.
   */
  settle(record: DelegationRecord, result: SubagentRunResult): boolean {
    if (record.status !== "running") return false;
    record.status =
      record.stopRequested && result.status === "aborted"
        ? "stopped"
        : result.status;
    record.result = result;
    record.completedAt = Date.now();
    // Resolve before the caller publishes or bookkeeps: none of those side
    // effects may strand TaskWait or the parent's idle auto-resume.
    record.resolveCompletion();
    return true;
  }

  /** Cap retained history so a long session cannot grow the registry forever.
   * Finished records are dropped oldest-first; running ones never are. */
  prune(maxRetained: number): void {
    const finished = this.all()
      .filter((record) => record.status !== "running")
      .sort((left, right) => (left.completedAt ?? 0) - (right.completedAt ?? 0));
    const excess = finished.length - maxRetained;
    for (const record of finished.slice(0, Math.max(0, excess))) {
      this.records.delete(record.delegationId);
    }
  }

  clearCallTracking(): void {
    this.toolCalls.clear();
    this.mutationTerminations.clear();
  }
}
