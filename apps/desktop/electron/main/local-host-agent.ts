import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { addUsage, applyMessageUpdate, usageForEvent, TOOL_ARTIFACT_PREVIEW_MAX_BYTES, type AgentEventEnvelope, type MessageUsage, type PlanExecutionFinishStatus, type UiMessage, type ContextCompactionRecord } from "@loom/shared";
import { AgentSidecar, type TrustedExtensionSidecarBridge } from "./agent-sidecar.ts";
import type { SidecarHostLink } from "@loom/host-runtime";
import { oauthProviderIds, prepareLocalHostPrompt } from "./local-host-agent-prompt.ts";
import { errorCode, grpcToolError } from "./local-host-agent-errors.ts";
import { admittedBrowserTarget, type BrowserHost } from "./browser-host.ts";
import { COMPUTER_USE_TOOL_SUMMARIES, executeComputerUseTool, isComputerUseTool } from "./computer-use-host.ts";
import type { RegisteredAgentExtension, RegisteredPluginTool } from "./plugin-runtime-types.ts";
import type { UserMcpRuntime } from "./user-mcp.ts";
import type {
  LocalHostClient,
  HostSession,
  HostExecutionTask,
  HostTurnCancellation,
  HostTurnAdmission,
  HostTurnResult,
} from "./local-host-client.ts";

export type LocalHostTurnEvent = {
  sessionId: string;
  turnId: string;
  ts: number;
  parentToolCallId?: string;
  agentName?: string;
  event: Record<string, unknown>;
};

export type LocalHostTurnProposal = {
  turnId: string;
  sessionId: string;
  runtimeGeneration: number;
  owner: string;
  leaseToken: string;
  status: "completed" | "error" | "cancelled";
  messages: unknown[];
  usage?: unknown;
  notification?: unknown;
  errorCode?: string;
};

/** gRPC/host failures reach tool handlers as unknown values carrying these fields. */
type ToolErrorFields = {
  code?: number;
  errorCode?: string;
  details?: string;
  message?: string;
};

export type LocalHostAgentOptions = {
  client: LocalHostClient;
  runtimeGeneration?: number;
  owner?: string;
  onEvent?: (event: LocalHostTurnEvent) => void;
  onStderr?: (text: string) => void;
  browserHost?: BrowserHost;
  userMcp?: Pick<UserMcpRuntime, "callTool" | "hasTool" | "toolsForProject" | "cancelSessionCalls" | "findTool">;
  pluginRuntime?: {
    getTools(): RegisteredPluginTool[];
    cancelSessionInvocations?: (sessionId: string) => void;
    getAgentExtensions(): RegisteredAgentExtension[];
  };
  pluginActiveInProject?: (pluginId: string, projectPath: string) => boolean;
  /**
   * Answers the sidecar's `extensions.*` calls. Without it a turn loads the
   * extensions but their commands, diagnostics, prompts and model switches are
   * dropped, and the plugin rows never leave "enabled".
   */
  extensionBridge?: TrustedExtensionSidecarBridge;
  /** Launch parameters for out-of-turn runtimes, built the same way a turn is. */
  sessionLaunchParams?: (sessionId: string) => Promise<Record<string, unknown> | null>;
  /**
   * Resolves short-lived auth for an OAuth provider row (ADR 0098). The refresh
   * token stays in main; the turn only ever sees the access token.
   */
  vendorOAuth?: { resolveAuth(providerId: string): Promise<unknown> };
  onComputerUseActivity?: (event: import("@loom/shared").ComputerUseActivityEvent) => void;
  beforeTool?: (input: {
    toolName: "Read" | "Glob" | "Grep" | "Write" | "Edit" | "Bash" | "Browser" | string;
    sessionId: string;
    turnId: string;
    toolCallId: string;
    args: Record<string, unknown>;
    signal: AbortSignal;
    permissionScope?: "inherit" | "ask" | "accept-edits" | "auto";
  }) => Promise<(() => Promise<void>) | undefined>;
};

type RuntimeSession = HostSession & {
  messages?: unknown[];
  compaction?: ContextCompactionRecord;
  compactions?: ContextCompactionRecord[];
};

type LocalHostPermissionScope = "inherit" | "ask" | "accept-edits" | "auto";

type ActiveLocalHostTurn = {
  admission: HostTurnAdmission;
  tasks: Map<string, HostExecutionTask>;
  subagentPermissionScopes: Map<string, LocalHostPermissionScope>;
  taskPermissionScopes: Map<string, LocalHostPermissionScope>;
  toolAborts: Map<string, AbortController>;
  sidecar: AgentSidecar;
  waitForTerminal: () => Promise<void>;
  fail: (error: Error) => void;
  cancellationRequested: boolean;
  runtimeDispatched: boolean;
  finishRuntime: () => void;
  runtimeAbort?: Promise<unknown>;
  runtimeClosing: boolean;
  abort: AbortController;
  withLease: <T>(operation: () => Promise<T>) => Promise<T>;
  withToolLease: <T>(lease: HostTurnAdmission | HostExecutionTask, signal: AbortSignal, operation: () => Promise<T>) => Promise<T>;
};

function toolScopeKey(taskId: string | undefined, toolCallId: string): string {
  return `${taskId ?? "root"}:${toolCallId}`;
}

function parseMessages(session: HostSession): unknown[] {
  return (session.messagesJson ?? []).flatMap((encoded) => {
    try {
      const message = JSON.parse(encoded) as unknown;
      return message && typeof message === "object" ? [message] : [];
    } catch {
      throw new Error("Local Host returned an invalid transcript message");
    }
  });
}

function parseCompactions(session: HostSession): ContextCompactionRecord[] {
  return (session.compactionsJson ?? []).flatMap((encoded) => {
    try {
      const compaction = JSON.parse(encoded) as unknown;
      return compaction && typeof compaction === "object" ? [compaction as ContextCompactionRecord] : [];
    } catch {
      return [];
    }
  });
}

function runtimeSession(session: HostSession): RuntimeSession {
  const compactions = parseCompactions(session);
  return {
    ...session,
    messages: parseMessages(session),
    compactions,
    compaction: compactions.at(-1),
  };
}

function messageId(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const id = (message as { id?: unknown }).id;
  return typeof id === "string" && id ? id : undefined;
}

function appendUnique(target: unknown[], message: unknown): void {
  const id = messageId(message);
  const index = id ? target.findIndex((item) => messageId(item) === id) : -1;
  if (index >= 0) {
    target[index] = message;
    return;
  }
  target.push(message);
}

export class LocalHostAgent {
  private readonly runtimeGeneration: number;
  private readonly owner: string;
  private readonly options: LocalHostAgentOptions;
  private readonly activeTurns = new Map<string, ActiveLocalHostTurn>();
  /**
   * The sidecar is the session's runtime, so it outlives one turn: an extension
   * command, its prompts, and the abort that cancels it all run outside a turn
   * (spec 16 §8). A sidecar is dropped when the session is deleted or the app
   * disposes this agent.
   */
  private readonly commandSidecars = new Map<string, AgentSidecar>();
  private readonly commandSidecarStarts = new Map<string, Promise<AgentSidecar>>();

  constructor(options: LocalHostAgentOptions) {
    this.options = options;
    this.runtimeGeneration = options.runtimeGeneration ?? 1;
    this.owner = options.owner ?? "electron-main";
  }

  async getSession(sessionId: string): Promise<RuntimeSession> {
    return runtimeSession(await this.options.client.getSession(sessionId));
  }

  async commitProposal(proposal: LocalHostTurnProposal): Promise<HostTurnResult> {
    return this.options.client.commitTurnResult(proposal);
  }

  activeTurn(sessionId: string): HostTurnAdmission | undefined {
    return this.activeTurns.get(sessionId)?.admission;
  }

  /**
   * Extension commands run outside a turn (spec 16 §8), so they need a runtime
   * that outlives one. A turn still gets its own sidecar: a fresh runtime
   * replays the Host transcript, which stays the source of truth.
   */
  private async commandSidecar(sessionId: string): Promise<AgentSidecar> {
    const existing = this.commandSidecars.get(sessionId);
    if (existing) return existing;
    const inflight = this.commandSidecarStarts.get(sessionId);
    if (inflight) return inflight;
    const startPromise = (async () => {
      const params = await this.options.sessionLaunchParams?.(sessionId);
      if (!params) throw new Error("session launch parameters unavailable");
      const sidecar = new AgentSidecar(this.options.onStderr, { hostTaskLeases: true });
      if (this.options.extensionBridge) sidecar.setTrustedExtensionBridge(this.options.extensionBridge);
      const vendorOAuth = this.options.vendorOAuth;
      const provider = params.provider as { id?: unknown; authKind?: unknown } | undefined;
      const providerId = typeof provider?.id === "string" ? provider.id : "";
      if (vendorOAuth) {
        sidecar.setVendorAuthResolver(({ providerId: row }) => vendorOAuth.resolveAuth(row));
        if (providerId && provider?.authKind === "oauth") {
          sidecar.setVendorAuthBindings(sessionId, [{ providerId }]);
        }
      }
      sidecar.setHost(this.commandHostLink(sessionId));
      try {
        await sidecar.call("runtime.ensure", params);
      } catch (error) {
        await sidecar.dispose().catch(() => {});
        throw error;
      }
      this.commandSidecars.set(sessionId, sidecar);
      return sidecar;
    })();
    this.commandSidecarStarts.set(sessionId, startPromise);
    try {
      return await startPromise;
    } finally {
      if (this.commandSidecarStarts.get(sessionId) === startPromise) {
        this.commandSidecarStarts.delete(sessionId);
      }
    }
  }

  /** Run a trusted extension command in the session's command runtime. */
  async runExtensionCommand(input: {
    sessionId: string;
    name: string;
    args?: string;
  }): Promise<{ handled: boolean }> {
    const sidecar = await this.commandSidecar(input.sessionId);
    return sidecar.call("extensions.command.run", {
      sessionId: input.sessionId,
      name: input.name,
      args: input.args ?? "",
    });
  }

  /** Abort whatever the session's runtime is doing, command runs included. */
  async abortRuntime(sessionId: string): Promise<void> {
    const sidecar = this.commandSidecars.get(sessionId);
    if (!sidecar) return;
    await sidecar.call("agent.abort", { sessionId }).catch(() => undefined);
  }

  async disposeSession(sessionId: string): Promise<void> {
    const sidecar = this.commandSidecars.get(sessionId);
    if (!sidecar) return;
    this.commandSidecars.delete(sessionId);
    await sidecar.dispose();
  }

  async dispose(): Promise<void> {
    for (const sessionId of this.activeTurns.keys()) {
      this.options.userMcp?.cancelSessionCalls?.(sessionId);
      this.options.pluginRuntime?.cancelSessionInvocations?.(sessionId);
    }
    await Promise.all([...this.activeTurns.values()].map(async (active) => {
      active.abort.abort();
      active.fail(new Error("Local Host agent disposed"));
    }));
    const sidecars = [...this.commandSidecars.values()];
    this.commandSidecars.clear();
    await Promise.all(sidecars.map((sidecar) => sidecar.dispose()));
  }

  async cancelTurn(input: {
    turnId: string;
    sessionId: string;
    leaseToken?: string;
    idempotencyKey?: string;
  }): Promise<HostTurnCancellation> {
    this.options.userMcp?.cancelSessionCalls?.(input.sessionId);
    this.options.pluginRuntime?.cancelSessionInvocations?.(input.sessionId);
    const active = this.activeTurns.get(input.sessionId);
    const cancel = async () => {
      const cancellation = await this.options.client.cancelTurn({
        turnId: input.turnId,
        sessionId: input.sessionId,
        runtimeGeneration: active?.admission.runtimeGeneration ?? this.runtimeGeneration,
        owner: active?.admission.owner ?? this.owner,
        leaseToken: input.leaseToken ?? active?.admission.leaseToken,
        idempotencyKey: input.idempotencyKey,
      });
      if (active?.admission.turnId === input.turnId && cancellation.status === "cancellation_requested") {
        active.cancellationRequested = true;
        active.abort.abort();
        if (!active.runtimeDispatched) {
          active.finishRuntime();
        } else if (!active.runtimeClosing) {
          active.runtimeAbort ??= active.sidecar.call("agent.abort", {
            sessionId: input.sessionId,
            turnId: input.turnId,
          });
          void active.runtimeAbort.catch(() => undefined);
        }
      }
      return cancellation;
    };
    if (active?.admission.turnId === input.turnId &&
        (input.leaseToken === undefined || input.leaseToken === active.admission.leaseToken)) {
      // Release in-flight read RPCs before cancellation waits on their lease queue.
      for (const controller of active.toolAborts.values()) controller.abort();
    }
    const cancellation = active ? await active.withLease(cancel) : await cancel();
    if (active?.admission.turnId !== input.turnId || cancellation.status !== "cancellation_requested") {
      return cancellation;
    }
    // Runtime abort can reverse-call into the lease queue.
    await active.runtimeAbort;
    await active.waitForTerminal();
    return cancellation;
  }


  /**
   * Host calls a command runtime may make outside a turn. Turn-scoped methods
   * (tools, tasks, plans) stay unavailable: they need an admission to lease.
   */
  commandHostLink(sessionId: string): SidecarHostLink {
    const sidecar = this.commandSidecars.get(sessionId);
    return {
      onNotification: () => () => undefined,
      onExit: (handler) => (sidecar ? sidecar.onExit(handler) : () => undefined),
      call: async <T>(method: string, params: unknown = {}): Promise<T> => {
        const inputParams = params as Record<string, unknown>;
        if (method === "session.get") {
          if (String(inputParams.id ?? sessionId) !== sessionId) throw new Error("session scope mismatch");
          return { session: await this.getSession(sessionId) } as T;
        }
        if (method === "session.rename") {
          if (String(inputParams.id ?? sessionId) !== sessionId) throw new Error("session scope mismatch");
          return (await this.options.client.renameSession(
            sessionId,
            String(inputParams.title ?? ""),
          )) as T;
        }
        if (method === "app.health") return { ok: true } as T;
        throw Object.assign(new Error(`Local Host bridge does not expose ${method}`), {
          code: 9,
          details: "UNIMPLEMENTED",
        });
      },
    };
  }

  createHostLink(
    input: { sessionId: string; projectPath: string },
    session: RuntimeSession,
    admission: HostTurnAdmission,
    staged: unknown[] = [],
    sidecar?: AgentSidecar,
    toolCalls: Map<string, { name: string; args: unknown; startedAt: number }> = new Map(),
    admittedUserMessageId?: string,
  ): SidecarHostLink {
    return {
      call: async <T>(method: string, params: unknown = {}): Promise<T> => {
        const inputParams = params as Record<string, unknown>;
        if (method === "session.get") {
          if (String(inputParams.id ?? input.sessionId) !== input.sessionId) throw new Error("session scope mismatch");
          const history = admittedUserMessageId
            ? runtimeSession(await this.options.client.getRuntimeSessionHistory(input.sessionId, admission.turnId, admittedUserMessageId))
            : await this.getSession(input.sessionId);
          return { session: history } as T;
        }
        if (method === "session.appendCompaction") {
          const sessionId = String(inputParams.sessionId ?? input.sessionId);
          if (sessionId !== input.sessionId) throw new Error("session scope mismatch");
          const compaction = inputParams.compaction as Record<string, unknown>;
          if (!compaction || typeof compaction !== "object") throw new Error("compaction required");
          const saved = await this.options.client.appendCompaction(sessionId, compaction);
          return { ok: true, compaction: saved } as T;
        }
        if (method === "tasks.begin" || method === "tasks.complete") {
          const active = this.activeTurns.get(input.sessionId);
          if (!active || inputParams.sessionId !== input.sessionId || inputParams.turnId !== admission.turnId ||
              typeof inputParams.taskId !== "string" || !inputParams.taskId) {
            throw new Error("Task scope mismatch");
          }
          if (method === "tasks.begin") {
            if (active.abort.signal.aborted || typeof inputParams.parentToolCallId !== "string") throw new Error("Task admission cancelled");
            const expectedScope = typeof inputParams.agentName === "string"
              ? active.subagentPermissionScopes.get(inputParams.agentName) : undefined;
            if (expectedScope === undefined || inputParams.permissionScope !== expectedScope) throw new Error("Subagent task permission scope mismatch");
            await active.withLease(async () => {
              const task = await this.options.client.beginTask(
                admission, String(inputParams.taskId), String(inputParams.parentToolCallId),
              );
              active.tasks.set(task.taskId, task);
              active.taskPermissionScopes.set(task.taskId, expectedScope);
            });
            return { ok: true } as T;
          }
          const { taskId, report, status: runtimeStatus, errorCode } = inputParams;
          if (typeof report !== "string" || report.length > 12000) throw new Error("Invalid Task report");
          await active.withLease(async () => {
            const task = active.tasks.get(taskId);
            if (!task || task.status !== "running") throw new Error("Task is not active");
            const status = active.cancellationRequested || runtimeStatus === "aborted" || runtimeStatus === "stopped"
              ? "cancelled" : runtimeStatus === "completed" ? "completed" : "error";
            await this.options.client.commitTaskResult(task, status, report, typeof errorCode === "string" ? errorCode : "");
            task.status = status;
            active.taskPermissionScopes.delete(taskId);
          });
          return { ok: true } as T;
        }
        if (method === "tools.abort") {
          const active = this.activeTurns.get(input.sessionId);
          const taskId = typeof inputParams.taskId === "string" ? inputParams.taskId : undefined;
          const toolCallId = inputParams.toolCallId;
          const task = taskId ? active?.tasks.get(taskId) : undefined;
          const scopeMismatch = !active || inputParams.sessionId !== input.sessionId ||
            inputParams.turnId !== active.admission.turnId || typeof toolCallId !== "string" || !toolCallId ||
            (inputParams.taskId !== undefined && typeof inputParams.taskId !== "string") ||
            (taskId !== undefined && (!task || (task.status !== "running" && task.status !== "cancelled")));
          if (scopeMismatch) {
            throw new Error(`Tool abort scope mismatch: ${JSON.stringify({
              active: Boolean(active), sessionMatches: inputParams.sessionId === input.sessionId,
              turnMatches: inputParams.turnId === active?.admission.turnId,
              toolCallIdValid: typeof toolCallId === "string" && Boolean(toolCallId),
              taskIdType: typeof inputParams.taskId, taskKnown: Boolean(task), taskStatus: task?.status,
            })}`);
          }
          active.toolAborts.get(toolScopeKey(taskId, toolCallId))?.abort();
          this.options.userMcp?.cancelSessionCalls?.(input.sessionId);
          this.options.pluginRuntime?.cancelSessionInvocations?.(input.sessionId);
          return { ok: true } as T;
        }
        if (method === "plans.enter") {
          const kind = typeof inputParams.kind === "string" ? inputParams.kind : undefined;
          const res = await this.options.client.enterPlan({
            sessionId: String(inputParams.sessionId ?? input.sessionId),
            turnId: String(inputParams.turnId ?? ""),
            toolCallId: String(inputParams.toolCallId ?? ""),
            kind,
          });
          session.mode = kind === "goal" ? "goal" : "plan";
          return res as T;
        }
        if (method === "plans.submit") {
          // The sidecar sends this input as JSON; the host client re-normalizes it.
          return this.options.client.submitPlan(
            inputParams as Parameters<LocalHostClient["submitPlan"]>[0],
          ) as T;
        }
        if (method === "plans.pending") {
          return this.options.client.getPendingPlans(String(inputParams.sessionId ?? input.sessionId)) as T;
        }
        if (method === "plans.resolve") {
          // The sidecar sends this input as JSON; the host client re-normalizes it.
          return this.options.client.resolvePlan(
            inputParams as Parameters<LocalHostClient["resolvePlan"]>[0],
          ) as T;
        }
        if (method === "plans.claimExecution") {
          return this.options.client.claimPlanExecution(String(inputParams.executionId)) as T;
        }
        if (method === "plans.finishExecution") {
          return this.options.client.finishPlanExecution(
            String(inputParams.executionId),
            inputParams.status as PlanExecutionFinishStatus,
            typeof inputParams.errorCode === "string" ? inputParams.errorCode : undefined,
          ) as T;
        }
        if (method === "plans.queuedExecutions") {
          return this.options.client.listQueuedPlanExecutions(
            typeof inputParams.sessionId === "string" ? inputParams.sessionId : undefined,
          ) as T;
        }
        if (method === "plans.abort") {
          const res = await this.options.client.abortPlan(String(inputParams.sessionId ?? input.sessionId));
          if (res.changed) session.mode = "agent";
          return res as T;
        }
        if (method === "scheduled.list") {
          return this.options.client.listScheduledTasks() as T;
        }
        if (method === "scheduled.create") {
          // The sidecar sends this input as JSON; the host client re-normalizes it.
          return this.options.client.createScheduledTask(
            inputParams as Parameters<LocalHostClient["createScheduledTask"]>[0],
          ) as T;
        }
        if (method === "scheduled.update") {
          return this.options.client.updateScheduledTask(
            inputParams as Parameters<LocalHostClient["updateScheduledTask"]>[0],
          ) as T;
        }
        if (method === "scheduled.delete") {
          return this.options.client.deleteScheduledTask(inputParams.id as string) as T;
        }
        if (method === "scheduled.run") {
          return this.options.client.runScheduledTask(
            inputParams.id as string,
            Boolean(inputParams.automatic),
            inputParams.nowMs as number | undefined,
          ) as T;
        }
        if (method === "scheduled.due") {
          return this.options.client.getDueScheduledTasks(inputParams.nowMs as number | undefined) as T;
        }
        if (method === "scheduled.finishRun") {
          return this.options.client.finishScheduledTaskRun(
            inputParams.runId as string,
            inputParams.status as string,
            typeof inputParams.errorCode === "string" ? inputParams.errorCode : undefined,
          ) as T;
        }
        if (method === "scheduled.listRuns") {
          return this.options.client.listScheduledTaskRuns(
            inputParams as Parameters<LocalHostClient["listScheduledTaskRuns"]>[0],
          ) as T;
        }
        if (method === "session.rename") {
          if (String(inputParams.id ?? input.sessionId) !== input.sessionId) {
            throw new Error("session scope mismatch");
          }
          return (await this.options.client.renameSession(
            input.sessionId,
            String(inputParams.title ?? ""),
          )) as T;
        }
        if (method === "session.appendMessage") {
          if (String(inputParams.sessionId ?? input.sessionId) !== input.sessionId) {
            throw new Error("session scope mismatch");
          }
          await this.options.client.appendMessage({
            sessionId: input.sessionId,
            turnId: typeof inputParams.turnId === "string" ? inputParams.turnId : admission.turnId,
            message: inputParams.message,
          });
          appendUnique(staged, inputParams.message);
          return { ok: true } as T;
        }
        if (method === "session.recordUsage") {
          if (String(inputParams.sessionId ?? input.sessionId) !== input.sessionId) {
            throw new Error("session scope mismatch");
          }
          return await this.options.client.recordUsage({
            sessionId: input.sessionId,
            turnId: String(inputParams.turnId ?? admission.turnId),
            usage: inputParams.usage,
          }) as T;
        }
        if (method === "session.saveInflightMessage") {
          if (String(inputParams.sessionId ?? input.sessionId) !== input.sessionId) {
            throw new Error("session scope mismatch");
          }
          return await this.options.client.saveInflightMessage({
            sessionId: input.sessionId,
            turnId: typeof inputParams.turnId === "string" ? inputParams.turnId : admission.turnId,
            message: inputParams.message,
          }) as T;
        }
        if (method === "tools.execute") {
          const toolName = String(inputParams.toolName ?? "");
          const turnId = String(inputParams.turnId ?? "");
          const toolCallId = String(inputParams.toolCallId ?? "");
          const active = this.activeTurns.get(input.sessionId);
          const isMcp = toolName.startsWith("mcp_"), isPlugin = toolName.startsWith("plugin_"), isComputerUse = isComputerUseTool(toolName);
          if (toolName !== "Read" && toolName !== "Glob" && toolName !== "Grep" && toolName !== "RepoMap" && toolName !== "SymbolSearch" && toolName !== "Write" && toolName !== "Edit" && toolName !== "Bash" && toolName !== "Browser" && !isMcp && !isPlugin && !isComputerUse) {
            return { ok: false, denied: true, isError: true, errorCode: "TOOL_NOT_ALLOWED", content: `Tool ${toolName || "(unknown)"} is unavailable in this Local Host slice.` } as T;
          }
          if (!active || active.admission.turnId !== turnId || !toolCallId || inputParams.sessionId !== input.sessionId) {
            return {
              ok: false,
              denied: true,
              isError: true,
              errorCode: "TOOL_TURN_INVALID",
              content: `${toolName} was requested outside the admitted Runtime turn.`,
            } as T;
          }
          const taskId = inputParams.taskId;
          const task = typeof taskId === "string" ? active.tasks.get(taskId) : undefined;
          const permissionScope = task && active.taskPermissionScopes.get(task.taskId);
          if (
            (taskId !== undefined && (
              !task || task.status !== "running" || !permissionScope ||
              (permissionScope === "inherit"
                ? inputParams.permissionScope !== undefined && inputParams.permissionScope !== "inherit"
                : inputParams.permissionScope !== permissionScope)
            )) ||
            (taskId === undefined && inputParams.permissionScope !== undefined)
          ) {
            return { ok: false, denied: true, isError: true, errorCode: "TASK_LEASE_INVALID",
              content: "Task permission scope does not match its admitted definition." } as T;
          }
          if ((toolName === "Write" || toolName === "Edit") && (taskId !== undefined || inputParams.mode !== "agent" || session.mode !== "agent")) {
            return { ok: false, denied: true, isError: true, errorCode: "TOOL_NOT_ALLOWED",
              content: `${toolName} requires an Agent root Turn.` } as T;
          }
          const args = inputParams.args;
          if (!args || typeof args !== "object" || Array.isArray(args)) {
            return { ok: false, denied: true, isError: true, errorCode: "INVALID_ARGUMENT", content: `${toolName} arguments must be an object.` } as T;
          }

          if (isComputerUse) {
            const c = new AbortController(), k = toolScopeKey(task?.taskId, toolCallId);
            active.toolAborts.set(k, c);
            try { return (await executeComputerUseTool({ client: this.options.client, sessionId: input.sessionId, turnId, toolCallId, toolName, args: args as Record<string, unknown>, signal: AbortSignal.any([active.abort.signal, c.signal]), ...(permissionScope ? { permissionScope } : {}), beforeTool: this.options.beforeTool, onActivity: this.options.onComputerUseActivity })) as T; } finally { active.toolAborts.delete(k); }
          }
          if (toolName === "Browser") {
            const action = String((args as { action?: unknown }).action ?? "").trim();
            if (!action) {
              return {
                ok: false,
                denied: true,
                isError: true,
                errorCode: "INVALID_ARGUMENT",
                content: "Browser tool requires an action.",
              } as T;
            }
            const toolController = new AbortController();
            const toolKey = toolScopeKey(task?.taskId, toolCallId);
            active.toolAborts.set(toolKey, toolController);
            const signal = AbortSignal.any([active.abort.signal, toolController.signal]);
            let release: (() => Promise<void>) | undefined;
            try {
              release = await this.options.beforeTool?.({
                toolName: "Browser",
                sessionId: input.sessionId,
                turnId,
                toolCallId,
                args: args as Record<string, unknown>,
                signal,
                ...(permissionScope ? { permissionScope } : {}),
              });
              if (signal.aborted) throw Object.assign(new Error("TURN_CANCELLED"), { code: 9, details: "TURN_CANCELLED" });
              if (!this.options.browserHost) {
                return {
                  ok: false,
                  denied: false,
                  isError: true,
                  errorCode: "UNAVAILABLE",
                  content: "Browser host is unavailable.",
                } as T;
              }
              const browserArgs = args as { url?: unknown; path?: unknown };
              const target = {
                url: typeof browserArgs.url === "string" ? browserArgs.url.trim() || undefined : undefined,
                path: typeof browserArgs.path === "string" ? browserArgs.path.trim() || undefined : undefined,
              };
              const admitted = await active.withLease(() => this.options.client.admitBrowserAction({
                sessionId: input.sessionId,
                action,
                ...target,
                turnId: active.admission.turnId,
                runtimeGeneration: active.admission.runtimeGeneration,
                owner: active.admission.owner,
                leaseToken: active.admission.leaseToken,
                principal: "agent-runtime",
                idempotencyKey: toolCallId,
                toolCallId,
              }, signal));
              const browserHost = this.options.browserHost;
              let payload: Record<string, unknown> = { ok: true, action };
              switch (action) {
                case "navigate": {
                  const state = await browserHost.navigate(admittedBrowserTarget(target, admitted.target), input.sessionId);
                  payload = { ok: true, action, state };
                  break;
                }
                case "snapshot": {
                  const tree = await browserHost.snapshot(input.sessionId);
                  payload = { ok: true, action, ...tree };
                  break;
                }
                case "screenshot": {
                  const shot = await browserHost.screenshot({
                    fullPage: (args as { fullPage?: boolean }).fullPage === true,
                  }, input.sessionId);
                  payload = {
                    ok: true,
                    action,
                    text: shot.path
                      ? `Captured screenshot (${shot.mimeType}) saved at ${shot.path}.`
                      : `Captured screenshot (${shot.mimeType}).`,
                    path: shot.path,
                    mimeType: shot.mimeType,
                    images: [{ mimeType: shot.mimeType, data: shot.data }],
                  };
                  break;
                }
                case "click": {
                  await browserHost.click(String((args as { uid?: unknown }).uid ?? ""), input.sessionId);
                  payload = { ok: true, action, uid: (args as { uid?: unknown }).uid };
                  break;
                }
                case "fill": {
                  await browserHost.fill(String((args as { uid?: unknown }).uid ?? ""), String((args as { text?: unknown }).text ?? ""), input.sessionId);
                  payload = { ok: true, action, uid: (args as { uid?: unknown }).uid };
                  break;
                }
                case "evaluate": {
                  const res = await browserHost.evaluate(String((args as { expression?: unknown }).expression ?? ""), input.sessionId);
                  payload = { ok: true, action, result: res };
                  break;
                }
                case "console": {
                  const limit = typeof (args as { limit?: unknown }).limit === "number" ? (args as { limit?: number }).limit : undefined;
                  const logs = browserHost.console(limit, input.sessionId);
                  payload = { ok: true, action, ...logs };
                  break;
                }
                case "cdp": {
                  const res = await browserHost.cdpCommand(String((args as { method?: unknown }).method ?? ""), (args as { params?: unknown }).params, input.sessionId);
                  payload = { ok: true, action, result: res };
                  break;
                }
                default:
                  return { ok: false, isError: true, errorCode: "INVALID_ARGUMENT", content: `unknown action "${action}"` } as T;
              }
              return payload as T;
            } catch (caught) {
              const err = caught as ToolErrorFields;
              const details = err.details || err.message || String(caught);
              const isDenied = err.code === 7 || details.includes("not granted") || details.includes("disallowed") || details.includes("outside project workspace");
              return {
                ok: false,
                denied: isDenied,
                isError: true,
                errorCode: err.details || (err.code ? String(err.code) : "BROWSER_ERROR"),
                content: details,
              } as T;
            } finally {
              active.toolAborts.delete(toolKey);
              if (release) await release().catch(() => undefined);
            }
          }
          if (isPlugin) {
            const registered = this.options.pluginRuntime?.getTools().find((t) => t.fullName === toolName);
            if (!registered) {
              return {
                ok: false,
                denied: false,
                isError: true,
                errorCode: "NOT_FOUND",
                content: `Plugin tool not found: ${toolName}`,
              } as T;
            }
            if (!(this.options.pluginActiveInProject?.(registered.pluginId, session.projectRoot) ?? true)) {
              return {
                ok: false,
                denied: true,
                isError: true,
                errorCode: "PERMISSION_DENIED",
                content: `Plugin ${registered.pluginId} is not active in this project.`,
              } as T;
            }
            const toolController = new AbortController();
            const toolKey = toolScopeKey(task?.taskId, toolCallId);
            active.toolAborts.set(toolKey, toolController);
            const signal = AbortSignal.any([active.abort.signal, toolController.signal]);
            signal.addEventListener("abort", () => this.options.pluginRuntime?.cancelSessionInvocations?.(input.sessionId), { once: true });
            let release: (() => Promise<void>) | undefined;
            try {
              release = await this.options.beforeTool?.({
                toolName,
                sessionId: input.sessionId,
                turnId,
                toolCallId,
                args: args as Record<string, unknown>,
                signal,
                ...(permissionScope ? { permissionScope } : {}),
              });
              if (signal.aborted) throw Object.assign(new Error("TURN_CANCELLED"), { code: 9, details: "TURN_CANCELLED" });
              if (!this.options.pluginRuntime) {
                return {
                  ok: false,
                  denied: false,
                  isError: true,
                  errorCode: "UNAVAILABLE",
                  content: "Plugin runtime is unavailable.",
                } as T;
              }
              await active.withLease(() => this.options.client.admitPluginTool({
                sessionId: input.sessionId,
                pluginId: registered.pluginId,
                toolName: registered.name,
                argumentsJson: JSON.stringify(args),
                turnId: active.admission.turnId,
                runtimeGeneration: active.admission.runtimeGeneration,
                owner: active.admission.owner,
                leaseToken: active.admission.leaseToken,
                principal: "agent-runtime",
                idempotencyKey: toolCallId,
                toolCallId,
              }, signal));

              const requestedMode = inputParams.mode;
              const res = await registered.execute(args, {
                sessionId: input.sessionId,
                turnId: active.admission.turnId,
                mode:
                  requestedMode === "plan" || requestedMode === "goal" || requestedMode === "agent"
                    ? requestedMode
                    : undefined,
                signal,
              });
              if (signal.aborted) throw Object.assign(new Error("TURN_CANCELLED"), { code: 9, details: "TURN_CANCELLED" });

              const jsonStr = typeof res === "string" ? res : JSON.stringify(res);
              if (Buffer.byteLength(jsonStr, "utf8") > TOOL_ARTIFACT_PREVIEW_MAX_BYTES) {
                const recorded = await this.options.client.recordArtifact(
                  input.sessionId,
                  toolCallId,
                  Buffer.from(jsonStr, "utf8"),
                  "application/json",
                  signal,
                );
                return {
                  ok: true,
                  content: {
                    content: [{ type: "text", text: jsonStr.slice(0, TOOL_ARTIFACT_PREVIEW_MAX_BYTES) }],
                    artifact: recorded,
                    truncated: true,
                  },
                } as T;
              }

              return {
                ok: true,
                content: res,
              } as T;
            } catch (caught) {
              const err = caught as ToolErrorFields;
              const details = err.details || err.message || String(caught);
              const isDenied = err.code === 7 || details.includes("not granted") || details.includes("disallowed") || details.includes("permission denied") || details.includes("CAPABILITY_DENIED") || details.includes("disabled");
              return {
                ok: false,
                denied: isDenied,
                isError: true,
                errorCode: err.errorCode || err.details || (err.code ? String(err.code) : "PLUGIN_ERROR"),
                content: details,
              } as T;
            } finally {
              active.toolAborts.delete(toolKey);
              if (release) await release().catch(() => undefined);
            }
          }
          if (isMcp) {
            const toolController = new AbortController();
            const toolKey = toolScopeKey(task?.taskId, toolCallId);
            active.toolAborts.set(toolKey, toolController);
            const signal = AbortSignal.any([active.abort.signal, toolController.signal]);
            signal.addEventListener("abort", () => this.options.userMcp?.cancelSessionCalls?.(input.sessionId), { once: true });
            let release: (() => Promise<void>) | undefined;
            try {
              release = await this.options.beforeTool?.({
                toolName,
                sessionId: input.sessionId,
                turnId,
                toolCallId,
                args: args as Record<string, unknown>,
                signal,
                ...(permissionScope ? { permissionScope } : {}),
              });
              if (signal.aborted) throw Object.assign(new Error("TURN_CANCELLED"), { code: 9, details: "TURN_CANCELLED" });
              if (!this.options.userMcp) {
                return {
                  ok: false,
                  denied: false,
                  isError: true,
                  errorCode: "UNAVAILABLE",
                  content: "User MCP runtime is unavailable.",
                } as T;
              }
              const found = this.options.userMcp.findTool(toolName);
              const serverId = found?.serverId ?? toolName.slice(4).split("_")[0];
              const mcpTool = found?.toolName ?? toolName.slice(4).split("_").slice(1).join("_");

              await active.withLease(() => this.options.client.admitMcpTool({
                sessionId: input.sessionId,
                serverId,
                toolName: mcpTool,
                argumentsJson: JSON.stringify(args),
                turnId: active.admission.turnId,
                runtimeGeneration: active.admission.runtimeGeneration,
                owner: active.admission.owner,
                leaseToken: active.admission.leaseToken,
                principal: "agent-runtime",
                idempotencyKey: toolCallId,
                toolCallId,
              }, signal));

              const res = await this.options.userMcp.callTool(toolName, args, session.projectRoot, input.sessionId);
              if (signal.aborted) throw Object.assign(new Error("TURN_CANCELLED"), { code: 9, details: "TURN_CANCELLED" });

              const jsonStr = typeof res === "string" ? res : JSON.stringify(res);
              if (Buffer.byteLength(jsonStr, "utf8") > TOOL_ARTIFACT_PREVIEW_MAX_BYTES) {
                const recorded = await this.options.client.recordArtifact(
                  input.sessionId,
                  toolCallId,
                  Buffer.from(jsonStr, "utf8"),
                  "application/json",
                  signal,
                );
                return {
                  ok: true,
                  content: {
                    content: [{ type: "text", text: jsonStr.slice(0, TOOL_ARTIFACT_PREVIEW_MAX_BYTES) }],
                    artifact: recorded,
                    truncated: true,
                  },
                } as T;
              }

              return {
                ok: true,
                content: res,
              } as T;
            } catch (caught) {
              const err = caught as ToolErrorFields;
              const details = err.details || err.message || String(caught);
              const isDenied = err.code === 7 || details.includes("not granted") || details.includes("disallowed") || details.includes("outside project workspace") || details.includes("permission denied") || details.includes("CAPABILITY_DENIED") || details.includes("disabled");
              return {
                ok: false,
                denied: isDenied,
                isError: true,
                errorCode: err.errorCode || err.details || (err.code ? String(err.code) : "MCP_ERROR"),
                content: details,
              } as T;
            } finally {
              active.toolAborts.delete(toolKey);
              if (release) await release().catch(() => undefined);
            }
          }
          const path = (args as { path?: unknown }).path;
          const filePath = typeof path === "string" ? path : "";
          const searchTool = toolName === "Glob" || toolName === "Grep" || toolName === "RepoMap" || toolName === "SymbolSearch";
          const isShell = toolName === "Bash";
          const command = (args as { command?: unknown }).command;
          const maxBytes = (args as { maxBytes?: unknown }).maxBytes;
          const writeContent = (args as { content?: unknown }).content;
          const tag = (args as { tag?: unknown }).tag;
          const ops = (args as { ops?: unknown }).ops;
          const editArgsValid = toolName !== "Edit" ||
            (typeof tag === "string" && typeof ops === "string");
          if ((!searchTool && !isShell && (typeof path !== "string" || !path.trim())) ||
              (isShell && (typeof command !== "string" || !command.trim())) ||
              (toolName === "Write" && typeof writeContent !== "string") ||
              !editArgsValid ||
              (maxBytes !== undefined && (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes)))) {
            return {
              ok: false,
              denied: true,
              isError: true,
              errorCode: "INVALID_ARGUMENT",
              content: `${toolName} requires ${isShell ? "a non-empty command" : "a non-empty path"} and valid tool arguments.`,
            } as T;
          }
          const toolController = new AbortController();
          const toolKey = toolScopeKey(task?.taskId, toolCallId);
          active.toolAborts.set(toolKey, toolController);
          const signal = AbortSignal.any([active.abort.signal, toolController.signal]);
          let release: (() => Promise<void>) | undefined;
          try {
            release = await this.options.beforeTool?.({
              toolName,
              sessionId: input.sessionId,
              turnId,
              toolCallId,
              args: args as Record<string, unknown>,
              signal,
              ...(permissionScope ? { permissionScope } : {}),
            });
            if (signal.aborted) throw Object.assign(new Error("TURN_CANCELLED"), { code: 9, details: "TURN_CANCELLED" });
            const result = await active.withToolLease(task ?? active.admission, signal, () => toolName === "Bash"
              ? this.options.client.executeBash(input.sessionId, toolCallId, args as Record<string, unknown>, toolCallId, task ?? active.admission, signal)
              : toolName === "Glob" || toolName === "Grep" || toolName === "RepoMap" || toolName === "SymbolSearch"
                ? this.options.client.executeSearchTool(toolName, input.sessionId, toolCallId, args as Record<string, unknown>, toolCallId, task ?? active.admission, signal)
                  : toolName === "Write"
                ? this.options.client.executeWrite(input.sessionId, toolCallId, filePath, writeContent as string,
                  toolCallId, active.admission)
                : toolName === "Edit"
                  ? this.options.client.executeEdit(input.sessionId, toolCallId, args as {
                    path: string; tag: string; ops: string;
                  }, toolCallId, active.admission)
                  : this.options.client.executeRead(
                input.sessionId,
                toolCallId,
                filePath,
                toolCallId,
                task ?? active.admission,
                maxBytes,
                signal,
              ));
            const metadata = result.content.find((item) => item.kind === "json" && item.json)?.json;
            const details = metadata ? (() => {
              try { return JSON.parse(metadata) as Record<string, unknown>; } catch { return {}; }
            })() : {};
            details.truncated = result.truncated;
            details.sha256 = result.resultHash;
            let content = result.content
              .filter((item) => item.kind !== "json")
              .map((item) => ({ type: item.kind === "text" ? "text" : item.kind, text: item.text }));
            if (result.status !== "succeeded") {
              return { ok: false, isError: true, errorCode: result.errorCode ?? "TOOL_FAILED",
                content: { content, status: result.status, errorCode: result.errorCode, ...details } } as T;
            }
            if (result.artifact && !(toolName === "Bash" && content.some((item) => item.type === "text" && item.text.includes("[distilled:")))) {
              const preview = await this.options.client.readArtifact({ sessionId: input.sessionId, artifactId: result.artifact.id, offset: 0, length: TOOL_ARTIFACT_PREVIEW_MAX_BYTES }, signal);
              const bytes = Buffer.from(preview.data);
              content = [{ type: "text", text: result.artifact.mediaType.startsWith("text/") ? bytes.toString("utf8") : bytes.toString("hex") }];
            }
            return {
              ok: true,
              content: result.artifact ? {
                content, artifact: result.artifact,
                truncated: result.truncated, sha256: result.resultHash, ...details,
              } : { content, ...details },
            } as T;
          } catch (error) {
            const grpcFailure = grpcToolError(error);
            const transportUncertain = (toolName === "Write" || toolName === "Edit" || toolName === "Bash") &&
              error !== null && typeof error === "object" && "code" in error &&
              [1, 2, 4, 13, 14].includes(Number(error.code));
            const failure = transportUncertain ? {
              errorCode: "TOOL_UNKNOWN_OUTCOME",
              content: `Unknown Outcome: ${toolName} may have occurred. Do not replay this operation.`,
            } : grpcFailure;
            const denied = failure.errorCode === "PERMISSION_DENIED";
            return {
              ok: false, denied, isError: true, errorCode: failure.errorCode,
              // Runtime preserves structured content in the tool result details.
              content: {
                content: [{ type: "text", text: failure.content }],
                errorCode: failure.errorCode, denied,
              },
            } as T;
          } finally {
            active.toolAborts.delete(toolKey);
            try {
              await release?.();
            } catch (error) {
              if (toolName !== "Write" && toolName !== "Edit" && toolName !== "Bash") throw error;
              this.options.onStderr?.(`Local Host ${toolName} capability cleanup failed.\n`);
            }
          }
        }
        if (method === "tools.list") {
          const list: { name: string; description: string; [k: string]: unknown }[] = [
            { name: "Read", description: "Read a bounded text file in the session workspace." },
            { name: "Glob", description: "Find workspace files using a bounded glob pattern." },
            { name: "Grep", description: "Search workspace text using a bounded regular expression." },
            { name: "RepoMap", description: "Generate a bounded repository map with ranked exported symbols." },
            { name: "SymbolSearch", description: "Search exact symbol definitions across the workspace index." },
            { name: "Write", description: "Write one workspace file after explicit permission." },
            { name: "Edit", description: "Apply a guarded line-anchored edit after explicit permission." },
            { name: "Bash", description: "Run a bounded shell command in the session workspace after explicit permission." },
            ...COMPUTER_USE_TOOL_SUMMARIES,
          ];
          if (this.options.pluginRuntime) {
            for (const t of this.options.pluginRuntime.getTools().filter((tool) =>
              this.options.pluginActiveInProject?.(tool.pluginId, session.projectRoot) ?? true,
            )) {
              list.push({ name: t.fullName, description: t.description });
            }
          }
          if (this.options.userMcp) {
            const mcpTools = await this.options.userMcp.toolsForProject(session.projectRoot);
            for (const t of mcpTools) {
              list.push({ name: t.fullName, description: t.description });
            }
          }
          return { tools: list } as T;
        }
        if (method === "app.health") return { ok: true } as T;
        throw Object.assign(new Error(`Local Host bridge does not expose ${method}`), {
          errorCode: "HOST_METHOD_NOT_ALLOWED",
        });
      },
      onNotification: () => () => undefined,
      onExit: (handler) => (sidecar ? sidecar.onExit(handler) : () => undefined),
    };
  }

  async runTurn(input: {
    sessionId: string;
    content: string;
    provider: Record<string, unknown>;
    projectPath: string;
    userMessageId?: string; userMessageCreatedAt?: string;
    sessionMessageId?: string; launchParams?: Record<string, unknown>;
    onAccepted?: (admission: HostTurnAdmission) => void;
  }): Promise<{ admission: HostTurnAdmission; result: HostTurnResult; events: LocalHostTurnEvent[] }> {
    const session = await this.getSession(input.sessionId);
    const launchParams = input.launchParams
      ?? await this.options.sessionLaunchParams?.(input.sessionId);
    const promptSetup = prepareLocalHostPrompt(
      input.content,
      launchParams,
      input.sessionMessageId === undefined,
    );
    const projectRoot = input.projectPath ? await realpath(input.projectPath) : "";
    if (projectRoot !== session.projectRoot) throw new Error("session project scope mismatch");
    const userMessage: UiMessage = {
      id: input.userMessageId ?? randomUUID(),
      role: "user",
      content: input.content,
      status: "complete",
      createdAt: input.userMessageCreatedAt ?? new Date().toISOString(),
    };
    const admission = await this.options.client.beginTurn(
      input.sessionId,
      this.runtimeGeneration,
      this.owner,
      undefined,
      undefined,
      { userMessage, sessionMessageId: input.sessionMessageId },
    );
    const staged: unknown[] = [];
    let usage: MessageUsage | undefined;
    let failureCode: string | undefined;
    const toolCalls = new Map<string, { name: string; args: unknown; startedAt: number }>();
    let terminalResolve: (() => void) | undefined;
    let terminalReject: ((error: Error) => void) | undefined;
    const terminal = new Promise<void>((resolve, reject) => {
      terminalResolve = resolve;
      terminalReject = reject;
    });
    // Startup or transport failure may precede the await below.
    void terminal.catch(() => undefined);
    const sidecar = new AgentSidecar(this.options.onStderr, { hostTaskLeases: true });
    if (this.options.extensionBridge) sidecar.setTrustedExtensionBridge(this.options.extensionBridge);
    const vendorOAuth = this.options.vendorOAuth;
    if (vendorOAuth) {
      sidecar.setVendorAuthResolver(({ providerId }) => vendorOAuth.resolveAuth(providerId));
      sidecar.setVendorAuthBindings(input.sessionId, oauthProviderIds(input.provider, promptSetup.subagentProviders).map((id) => ({ providerId: id })));
    }
    const hostLink = this.createHostLink(input, session, admission, staged, sidecar, toolCalls, userMessage.id);
    const events: LocalHostTurnEvent[] = [];
    const unsubscribe = sidecar.onNotification((method, params) => {
      if (method !== "agent.event" || !params || typeof params !== "object") return;
      const event = params as LocalHostTurnEvent;
      if (event.sessionId !== input.sessionId || event.turnId !== admission.turnId) return;
      events.push(event);
      // Renderer completion is published by the IPC adapter after Host commit.
      if (event.event?.type !== "agent_end") this.options.onEvent?.(event);
      if (!event.event || typeof event.event !== "object") return;
      const type = event.event.type;
      usage = addUsage(usage, usageForEvent(event as AgentEventEnvelope));
      const messageEvent = event.event as AgentEventEnvelope["event"];
      if (messageEvent.type === "message_start" || messageEvent.type === "message_end") {
        appendUnique(staged, messageEvent.message);
      } else if (messageEvent.type === "message_update") {
        const previous = staged.find((message) => messageId(message) === messageEvent.message.id) as UiMessage | undefined;
        appendUnique(staged, applyMessageUpdate(previous, messageEvent));
      }
      if (type === "tool_start") {
        const toolCallId = typeof event.event.toolCallId === "string" ? event.event.toolCallId : "";
        if (toolCallId) {
          toolCalls.set(toolCallId, {
            name: typeof event.event.toolName === "string" ? event.event.toolName : "Read",
            args: event.event.args,
            startedAt: event.ts,
          });
        }
      }
      if (type === "tool_end") {
        const toolCallId = typeof event.event.toolCallId === "string" ? event.event.toolCallId : "";
        const started = toolCalls.get(toolCallId);
        if (toolCallId && started) {
          const result = event.event.result;
          const denied = (result as { details?: { denied?: boolean } } | undefined)?.details?.denied === true;
          appendUnique(staged, {
            id: toolCallId,
            role: "tool",
            content: typeof result === "string" ? result : JSON.stringify(result),
            createdAt: new Date(started.startedAt).toISOString(),
            toolCallId,
            toolName: started.name,
            ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId, agentName: event.agentName } : {}),
            toolArgs: started.args,
            toolStatus: denied ? "denied" : event.event.isError ? "error" : "success",
            toolResult: result,
            isError: event.event.isError === true,
            status: "complete",
            toolCompletedAt: new Date(event.ts).toISOString(),
            toolDurationMs: Math.max(0, event.ts - started.startedAt),
          });
          toolCalls.delete(toolCallId);
        }
      }
      if (type === "error") {
        const error = event.event.error;
        failureCode = errorCode(error) ?? "PROVIDER_ERROR";
        if (!event.parentToolCallId) {
          terminalResolve?.();
        }
      }
      if (type === "agent_end") {
        terminalResolve?.();
      }
    });
    sidecar.setHost(hostLink);
    let leaseOperation: Promise<unknown> = Promise.resolve();
    let toolOperation: Promise<unknown> = Promise.resolve();
    const activeTurn: ActiveLocalHostTurn = {
      admission,
      tasks: new Map(),
      subagentPermissionScopes: new Map(promptSetup.subagents.flatMap((definition) =>
        typeof definition.name === "string"
          ? [[definition.name, definition.permission === "ask" || definition.permission === "accept-edits" || definition.permission === "auto" ? definition.permission : "inherit"] as const]
          : []
      )),
      taskPermissionScopes: new Map(),
      toolAborts: new Map(),
      sidecar,
      waitForTerminal: () => terminal,
      fail: (error) => terminalReject?.(error),
      cancellationRequested: false,
      runtimeDispatched: false,
      finishRuntime: () => terminalResolve?.(),
      runtimeClosing: false,
      abort: new AbortController(),
      withLease: <T>(operation: () => Promise<T>): Promise<T> => {
        const next = leaseOperation.then(operation);
        leaseOperation = next.catch(() => undefined);
        return next;
      },
      withToolLease: <T>(lease: HostTurnAdmission | HostExecutionTask, signal: AbortSignal, operation: () => Promise<T>): Promise<T> => {
        // Serialize tool calls, but only gate their dispatch on token rotation.
        const next = toolOperation.then(async () => {
          const attempt = await activeTurn.withLease(async () => {
            if (signal.aborted) throw Object.assign(new Error("TURN_CANCELLED"), { code: 9, details: "TURN_CANCELLED" });
            return { token: lease.leaseToken, result: operation() };
          });
          try {
            return await attempt.result;
          } catch (error) {
            const task = "parentToolCallId" in lease ? lease : undefined;
            if (error === null || typeof error !== "object" || !("code" in error) ||
                (error.code !== 9 && error.code !== 7) ||
                !("details" in error) || error.details !== (task ? "TASK_LEASE" : "TURN_LEASE")) throw error;
            const retry = await activeTurn.withLease(async () => {
              if (signal.aborted || activeTurn.cancellationRequested || activeTurn.runtimeClosing ||
                  this.activeTurns.get(input.sessionId) !== activeTurn || lease.status !== "running" ||
                  (task && activeTurn.tasks.get(task.taskId) !== task) || attempt.token === lease.leaseToken ||
                  Math.min(admission.leaseExpiresAtMs, lease.leaseExpiresAtMs) <= Date.now()) throw error;
              return { result: operation() };
            });
            return retry.result;
          }
        });
        toolOperation = next.catch(() => undefined);
        return next;
      },
    };
    this.activeTurns.set(input.sessionId, activeTurn);
    const unsubscribeExit = sidecar.onExit(() => {
      terminalReject?.(new Error("Local Host agent runtime disconnected"));
      activeTurn.abort.abort();
    });
    let renewal: ReturnType<typeof setTimeout> | undefined;
    let renewalOperation: Promise<void> | undefined;
    let renewing = true;
    const scheduleRenewal = () => {
      if (!renewing || activeTurn.cancellationRequested) return;
      renewal = setTimeout(() => {
        renewalOperation = activeTurn.withLease(async () => {
          if (!renewing || activeTurn.cancellationRequested) return;
          const renewed = await this.options.client.renewTurnLease(admission);
          Object.assign(admission, renewed);
          const taskRenewals = await Promise.allSettled(
            [...activeTurn.tasks.values()]
              .filter((task) => task.status === "running")
              .map(async (task) => {
                Object.assign(task, await this.options.client.renewTaskLease(task));
              }),
          );
          const failure = taskRenewals.find((result) => result.status === "rejected");
          if (failure) throw failure.reason;
        }).then(scheduleRenewal, (error: unknown) => {
          terminalReject?.(error instanceof Error ? error : new Error(String(error)));
          activeTurn.abort.abort();
        });
      }, Math.max(1, Math.floor((admission.leaseExpiresAtMs - Date.now()) / 3)));
    };
    scheduleRenewal();
    try {
      input.onAccepted?.(admission);
      try {
        let promptProvider = input.provider;
        const providerId = typeof input.provider?.id === "string" ? input.provider.id : undefined;
        const authKind = typeof input.provider?.authKind === "string" ? input.provider.authKind : undefined;
        const hasSecret = Boolean(input.provider?.hasSecret);
        // An OAuth row has no API key to read: the runtime asks for a
        // short-lived credential per request through `provider.resolveAuth`.
        if (!input.provider?.apiKey && providerId && authKind !== "oauth" && (hasSecret || (authKind && authKind !== "none"))) {
          const resolved = await activeTurn.withLease(() => this.options.client.resolveProviderSecret({
            sessionId: input.sessionId,
            providerId,
            purpose: "model.completion",
            turnId: admission.turnId,
            runtimeGeneration: admission.runtimeGeneration,
            owner: admission.owner,
            leaseToken: admission.leaseToken,
            principal: "electron-main",
          }));
          promptProvider = {
            ...input.provider,
            apiKey: resolved.secretValue,
            ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
            ...(resolved.apiStyle ? { apiStyle: resolved.apiStyle } : {}),
          };
        }
        const mcpTools = await Promise.race([
          this.options.userMcp?.toolsForProject(session.projectRoot) ?? [],
          terminal.then(() => []),
        ]);
        const prompt = {
          sessionId: input.sessionId,
          turnId: admission.turnId,
          userMessageId: userMessage.id,
          content: promptSetup.content,
          mode: "agent",
          provider: promptProvider,
          thinkingLevel: promptSetup.thinkingLevel,
          hostTaskLeases: true,
          subagents: promptSetup.subagents,
          subagentProviders: promptSetup.subagentProviders,
          subagentModelKeys: launchParams?.subagentModelKeys ?? [],
          pluginTools: [
            ...(this.options.pluginRuntime?.getTools() ?? [])
              .filter((tool) => this.options.pluginActiveInProject?.(tool.pluginId, session.projectRoot) ?? true)
              .map((tool) => ({
                name: tool.fullName,
                description: tool.description,
                parameters: tool.schema ?? { type: "object", properties: {} },
                ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
                ...(tool.risk === "low" || tool.risk === "medium" || tool.risk === "high"
                  ? { risk: tool.risk }
                  : {}),
                ...(tool.planSafeActions?.length ? { planSafeActions: [...tool.planSafeActions] } : {}),
              })),
            ...mcpTools.map((tool) => ({
              name: tool.fullName,
              mcpServerId: tool.serverId,
              description: tool.description,
              parameters: tool.schema ?? { type: "object", properties: {} },
              ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
            })),
          ],
          // Trusted extensions enabled for this project (spec 16 §3.2). Without
          // this the host-proxy turn loads none, so plugin hooks and tools vanish.
          trustedExtensions: [
            ...(this.options.pluginRuntime?.getAgentExtensions() ?? [])
              .filter(
                (extension) =>
                  this.options.pluginActiveInProject?.(extension.pluginId, session.projectRoot) ?? true,
              )
              .map((extension) => ({
                id: extension.id,
                entry: extension.entry,
                label: extension.pluginName,
                source: "plugin" as const,
                root: extension.root,
              })),
          ],
          commandShell: {
            id: "bash",
            label: "Bash",
            dialect: "posix",
            available: true,
            isDefault: true,
          },
          projectPath: session.projectRoot,
        };
        // Order dispatch against the durable Stop without holding the lease queue
        // across the prompt RPC, which can reverse-call Main during startup.
        const dispatch = await activeTurn.withLease(async () => {
          if (activeTurn.cancellationRequested) return;
          activeTurn.runtimeDispatched = true;
          return { result: sidecar.call("agent.prompt", prompt) };
        });
        if (dispatch) {
          await dispatch.result;
          await terminal;
        }
      } catch (error) {
        console.error(`[LocalHostAgent] runTurn failed for session ${input.sessionId}:`, error);
        this.options.onStderr?.(`[LocalHostAgent] runTurn failed: ${error instanceof Error ? (error.stack || error.message) : String(error)}`);
        if (!failureCode) {
          if (error instanceof Error && error.message.includes("PROVIDER_SECRET_MISSING")) {
            failureCode = "PROVIDER_SECRET_MISSING";
          } else if ((error as { errorCode?: string } | null | undefined)?.errorCode) {
            failureCode = (error as { errorCode: string }).errorCode;
          } else if (error instanceof Error && error.message.includes("MODEL_NOT_CONFIGURED")) {
            failureCode = "MODEL_NOT_CONFIGURED";
          } else {
            // Runtime transport failure is a durable failed Turn when Host is alive.
            failureCode = "RUNTIME_DISCONNECTED";
          }
        }
        activeTurn.abort.abort();
      }
      await activeTurn.withLease(async () => {
        activeTurn.runtimeClosing = true;
        // A parent terminal event may precede its delegates' acknowledgements.
        if ([...activeTurn.tasks.values()].some((task) => task.status === "running")) {
          activeTurn.runtimeAbort ??= sidecar.call("agent.abort", { sessionId: input.sessionId, turnId: admission.turnId });
          void activeTurn.runtimeAbort.catch(() => undefined);
        }
      });
      try {
        await activeTurn.runtimeAbort;
      } catch {
        failureCode ??= "RUNTIME_DISCONNECTED";
      }
      await sidecar.dispose();
      await toolOperation;
      // Stop renewal before terminal settlement; it rotates lease tokens.
      renewing = false;
      clearTimeout(renewal);
      await renewalOperation?.catch(() => undefined);
      return await activeTurn.withLease(async () => {
        for (const task of activeTurn.tasks.values()) {
          if (task.status !== "running") continue;
          const status = activeTurn.cancellationRequested ? "cancelled" : "error";
          await this.options.client.commitTaskResult(task, status, "", failureCode ?? "RUNTIME_DISCONNECTED");
          task.status = status;
        }
        const messages: unknown[] = [];
        appendUnique(messages, userMessage);
        const terminalErrorCode = activeTurn.cancellationRequested ? "USER_CANCELLED" : failureCode;
        for (const message of staged) {
          if (messageId(message) === userMessage.id) continue;
          const partial = message as UiMessage;
          appendUnique(messages, partial.status === "streaming"
            ? { ...partial, status: "error", error: {
              code: terminalErrorCode ?? "INCOMPLETE_RESPONSE",
              message: terminalErrorCode ?? "INCOMPLETE_RESPONSE",
            } }
            : message);
        }
        if (!messages.some((message) => {
          const assistant = message as UiMessage;
          return assistant.role === "assistant" &&
            (assistant.content?.trim() || assistant.thinking?.trim() || assistant.hostedSearch || assistant.error);
        })) {
          appendUnique(messages, {
            id: `assistant-${admission.turnId}`,
            role: "assistant",
            content: "",
            status: activeTurn.cancellationRequested || failureCode ? "error" : "complete",
            createdAt: new Date().toISOString(),
            ...(terminalErrorCode
              ? { error: { code: terminalErrorCode, message: terminalErrorCode } }
              : {}),
          });
        }
        // Keep request usage intact for context occupancy and throughput. The
        // terminal row also carries the complete ledger for transcript recovery.
        const lastAssistant = messages.findLastIndex((message) => (message as UiMessage).role === "assistant");
        if (usage && lastAssistant >= 0) {
          messages[lastAssistant] = { ...(messages[lastAssistant] as UiMessage), turnUsage: usage };
        }
        const status = activeTurn.cancellationRequested
          ? "cancelled"
          : failureCode
            ? "error"
            : "completed";
        const proposal: LocalHostTurnProposal = {
          turnId: admission.turnId,
          sessionId: input.sessionId,
          runtimeGeneration: admission.runtimeGeneration,
          owner: admission.owner,
          leaseToken: admission.leaseToken,
          status,
          messages,
          ...(usage === undefined ? {} : { usage }),
          notification: {
            kind: "turn",
            turnId: admission.turnId,
            status,
            unread: true,
          },
          ...(failureCode ? { errorCode: failureCode } : {}),
        };
        try {
          const result = await this.commitProposal(proposal);
          return { admission, result, events };
        } catch (error) {
          throw Object.assign(error instanceof Error ? error : new Error(String(error)), { proposal });
        }
      });
    } catch (error) {
      terminalReject?.(error instanceof Error ? error : new Error(String(error)));
      throw error;
    } finally {
      renewing = false;
      clearTimeout(renewal);
      await renewalOperation?.catch(() => undefined);
      activeTurn.abort.abort();
      unsubscribeExit();
      unsubscribe();
      if (this.activeTurns.get(input.sessionId) === activeTurn) {
        this.activeTurns.delete(input.sessionId);
      }
      await sidecar.dispose();
    }
  }
}
