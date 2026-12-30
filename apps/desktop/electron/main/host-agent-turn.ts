import { randomUUID } from "node:crypto";
import type {
  AgentEventEnvelope, AgentPromptRequest, AgentStatus, ContextCompactionRecord,GlobalPermissionMode,Mode, PendingInteractiveRequests,PermissionMode,
  PlanExecution, 
  PlanExecutionFinishStatus, PlanResolutionResult, PlanResolveRequest, PlansPendingResult,
  ScheduledTask, ScheduledTaskRun,
  SessionDetail, 
  SessionSearchPage, SessionSummary, SessionThinkingLevel, 
  SessionWorktreeSummary, ToolPermissionRequest, UiMessage,
} from "@loom/shared";
import {
  applyMessageUpdate,
  COMPUTER_USE_TOOL_CAPABILITY,
  type ComputerUseActivityEvent,
  type ComputerUseRunningApp,
  isComputerUseActTool,
  isComputerUseObserveTool,
  isComputerUseTool,
  isForbiddenComputerTarget,
  readComputerUseBundleId,
  readComputerUsePid,
} from "@loom/shared";
import type { TrustedExtensionSidecarBridge } from "./agent-sidecar";
import { errorCodeOf, errorDetailsOf } from "./coded-error.ts";
import { LocalHostAgent, type LocalHostAgentOptions, type LocalHostTurnEvent } from "./local-host-agent.ts";
import { type HostSession, type HostSessionReadWindow, type LocalHostClient, readHostSessionConfiguration } from "./local-host-client.ts";
import { autoAllowsTool, resolvePermissionMode } from "./tool-permission-policy.ts";

function sessionSummary(session: HostSession): SessionSummary {
  let worktree: SessionWorktreeSummary | undefined;
  if (session.worktreeJson) {
    try {
      const parsed = JSON.parse(session.worktreeJson) as Partial<SessionWorktreeSummary>;
      if (typeof parsed.branch === "string" &&
          (parsed.status === "creating" || parsed.status === "active" ||
            parsed.status === "conflict" || parsed.status === "merged" || parsed.status === "missing")) {
        worktree = {
          branch: parsed.branch,
          status: parsed.status,
          ...(parsed.setupStatus === "none" || parsed.setupStatus === "running" ||
            parsed.setupStatus === "ok" || parsed.setupStatus === "failed" || parsed.setupStatus === null
            ? { setupStatus: parsed.setupStatus }
            : {}),
        };
      }
    } catch { worktree = undefined; }
  }
  const meta = readHostSessionConfiguration(session);
  return {
    id: session.id, title: session.title, projectPath: session.projectRoot,
    createdAt: new Date(session.createdAtMs).toISOString(),
    updatedAt: new Date(session.updatedAtMs).toISOString(),
    mode: (meta.mode as Mode) ?? (session.mode as Mode) ?? "agent",
    thinkingLevel: (meta.thinkingLevel as SessionThinkingLevel) ?? "off",
    permissionMode: (meta.permissionMode as PermissionMode) ?? (session.permissionMode as PermissionMode) ?? "inherit",
    ...(typeof meta.providerId === "string" ? { providerId: meta.providerId } : {}),
    ...(typeof meta.modelId === "string" ? { modelId: meta.modelId } : {}),
    ...(Object.hasOwn(meta, "fastMode") ? { fastMode: Boolean(meta.fastMode) } : {}),
    ...(typeof meta.createdBySessionId === "string" && meta.createdBySessionId
      ? { createdBySessionId: meta.createdBySessionId }
      : {}),
    scheduledRun: Boolean(session.scheduledRun),
    messageCount: session.messageCount,
    ...(worktree ? { worktree } : {}),
    capabilities: {
      canPrompt: true,
      canStop: true,
      canRefresh: true,
      canEditMessages: false,
    },
  };
}

type SessionReadResult = {
  session: SessionDetail | null;
  liveMessages?: UiMessage[];
  liveMessagePosition?: { turnId: string; sequence: number };
};

type PendingRead = {
  request: ToolPermissionRequest;
  turnId: string;
  settle: (decision: string) => void;
};

export type HostAgentTurnOptions = {
  client: LocalHostClient;
  provider?: Record<string, unknown>;
  emit: (event: AgentEventEnvelope) => void;
  onTurnStarted?: (sessionId: string, turnId: string) => void;
  onTurnEnded?: (sessionId: string, turnId: string) => void;
  onComputerUseActivity?: (event: ComputerUseActivityEvent) => void;
  onStderr?: (text: string) => void;
  browserHost?: LocalHostAgentOptions["browserHost"];
  userMcp?: LocalHostAgentOptions["userMcp"];
  pluginRuntime?: LocalHostAgentOptions["pluginRuntime"];
  pluginActiveInProject?: (pluginId: string, projectPath: string) => boolean;
  extensionBridge?: TrustedExtensionSidecarBridge;
  /** Signs OAuth vendor-account requests (ADR 0098); without it the turn has no auth. */
  vendorOAuth?: { resolveAuth(providerId: string): Promise<unknown> };
  sessionLaunchParams?: (sessionId: string) => Promise<Record<string, unknown> | null>;
  agent?: LocalHostAgent;
  resolveSessionSettings?: (sessionId: string) => Promise<Record<string, unknown>>;
};

export class HostAgentTurn {
  private readonly options: {
    client: LocalHostClient;
    provider: Record<string, unknown>;
    emit: (event: AgentEventEnvelope) => void;
    onTurnStarted?: (sessionId: string, turnId: string) => void;
    onTurnEnded?: (sessionId: string, turnId: string) => void;
    onStderr?: (text: string) => void;
    sessionLaunchParams?: (sessionId: string) => Promise<Record<string, unknown> | null>;
    resolveSessionSettings?: (sessionId: string) => Promise<Record<string, unknown>>;
  };
  private readonly agent: LocalHostAgent;
  private readonly pending = new Map<string, PendingRead>();
  private readonly running = new Map<string, Promise<unknown>>();
  private readonly admissions = new Map<string, Promise<unknown>>();
  private readonly sessionGrants = new Set<string>();
  private readonly messages = new Map<string, { admittedUserId: string; rows: Map<string, UiMessage> }>();
  private liveMessageSequence = 0;
  private disposed = false;

  constructor(options: HostAgentTurnOptions) {
    this.options = {
      client: options.client,
      provider: options.provider ?? {},
      emit: options.emit,
      onTurnStarted: options.onTurnStarted,
      onTurnEnded: options.onTurnEnded,
      onStderr: options.onStderr,
      sessionLaunchParams: options.sessionLaunchParams,
      resolveSessionSettings: options.resolveSessionSettings,
    };
    this.agent = options.agent ?? new LocalHostAgent({
      client: options.client,
      onStderr: options.onStderr,
      browserHost: options.browserHost,
      userMcp: options.userMcp,
      pluginRuntime: options.pluginRuntime,
      pluginActiveInProject: options.pluginActiveInProject,
      extensionBridge: options.extensionBridge,
      vendorOAuth: options.vendorOAuth,
      onComputerUseActivity: options.onComputerUseActivity,
      sessionLaunchParams: options.sessionLaunchParams,
      onEvent: (event) => this.onEvent(event),
      beforeTool: (input) => this.confirmTool(input),
    });
  }

  private onEvent(envelope: LocalHostTurnEvent): void {
    const event = envelope as AgentEventEnvelope;
    const rows = this.messages.get(event.sessionId)?.rows;
    if (event.event.type === "message_start" || event.event.type === "message_end") {
      if (event.event.type === "message_end" && event.event.replacesMessageId) {
        rows?.delete(event.event.replacesMessageId);
      }
      rows?.set(event.event.message.id, event.event.message);
    }
    if (event.event.type === "message_update") {
      rows?.set(event.event.message.id, applyMessageUpdate(rows.get(event.event.message.id), event.event));
    }
    this.emit(event);
  }

  private emit(envelope: AgentEventEnvelope): void {
    this.options.emit({ ...envelope, liveMessageSequence: ++this.liveMessageSequence });
  }

  async createSession(input: { projectPath?: string; title?: string }): Promise<{ session: SessionDetail }> {
    if (typeof input.projectPath !== "string" || !input.projectPath.trim()) throw new Error("Project path required");
    const session = await this.options.client.createSession(input.projectPath, input.title ?? "Read Turn");
    return this.getSession(session.id);
  }

  async listSessions(): Promise<{ sessions: SessionSummary[] }> {
    const { sessions } = await this.options.client.listSessions();
    return { sessions: sessions.map(sessionSummary) };
  }

  getClient(): LocalHostClient {
    return this.options.client;
  }

  async readArtifact(input: { sessionId: string; artifactId: string; offset: number; length: number }) {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    if (!input || typeof input.sessionId !== "string" || !input.sessionId.trim() || input.sessionId.length > 256 ||
        typeof input.artifactId !== "string" || !/^artifact_[0-9a-f]{32}$/.test(input.artifactId) ||
        !Number.isSafeInteger(input.offset) || input.offset < 0 ||
        !Number.isSafeInteger(input.length) || input.length < 1 || input.length > 65_536) {
      throw new Error("Invalid Artifact retrieval scope or range");
    }
    const result = await this.options.client.readArtifact(input);
    return {
      artifact: result.artifact, offset: result.offset,
      dataBase64: Buffer.from(result.data).toString("base64"), eof: result.eof,
    };
  }

  private reconcilePending(sessionId: string, activeTurnId?: string): void {
    for (const pending of this.pending.values()) {
      if (pending.request.sessionId === sessionId && pending.turnId !== activeTurnId) {
        pending.settle("deny");
        this.pending.delete(pending.request.requestId);
      }
    }
  }

  private async sessionMetadata(sessionId: string): Promise<HostSession> {
    const session = await this.options.client.getSessionMetadata(sessionId);
    this.reconcilePending(sessionId, session.activeTurnStatus === "running" ? session.activeTurnId : undefined);
    return session;
  }

  // Unwindowed callers (including transcript mutations) keep their lossless read.
  async getSession(sessionId: string): Promise<{ session: SessionDetail }>;
  async getSession(sessionId: string, window: HostSessionReadWindow): Promise<SessionReadResult>;
  async getSession(sessionId: string, window?: HostSessionReadWindow): Promise<SessionReadResult> {
    const snapshot = window ? undefined : await this.options.client.getSnapshot(sessionId);
    const session = snapshot?.session ?? await this.options.client.getSession(sessionId, window);
    if (!session.id) return { session: null };
    const activeTurn = snapshot?.turns.find((turn) =>
      turn.status === "running" || turn.status === "cancellation_requested");
    const activeTurnId = activeTurn?.turnId ?? session.activeTurnId;
    const activeTurnStatus = activeTurn?.status ?? session.activeTurnStatus;
    this.reconcilePending(sessionId, activeTurnStatus === "running" ? activeTurnId : undefined);
    const messages = (session.messagesJson ?? []).map((json) => JSON.parse(json) as UiMessage);
    const compactions = (session.compactionsJson ?? []).flatMap((json) => {
      try {
        const item = JSON.parse(json) as unknown;
        return item && typeof item === "object" ? [item as ContextCompactionRecord] : [];
      } catch {
        return [];
      }
    });
    const loaded = new Set(messages.map((message) => message.id));
    const isNewestWindow = window !== undefined && window.messageBefore === undefined && !window.messageAround;
    const live = this.messages.get(sessionId);
    const liveTurn = activeTurnId && live && this.agent.activeTurn(sessionId)?.turnId === activeTurnId
      ? activeTurnId : undefined;
    const liveMessages = liveTurn && (!window || isNewestWindow)
      ? [...(live?.rows.values() ?? [])].filter((message) =>
        !loaded.has(message.id) && (!window || message.id !== live?.admittedUserId))
      : [];
    if (!window) messages.push(...liveMessages);
    return {
      ...(isNewestWindow && liveTurn ? {
        liveMessages,
        liveMessagePosition: { turnId: liveTurn, sequence: this.liveMessageSequence },
      } : {}),
      session: {
        ...sessionSummary(session),
        messages, messageCount: window ? session.messageCount : messages.length,
        ...(window ? {
          messageStart: session.messageStart,
          messageEnd: session.messageEnd,
          hasMoreBefore: session.hasMoreBefore,
          hasMoreAfter: session.hasMoreAfter,
          ...(session.navigationParentJson ? { navigationParent: JSON.parse(session.navigationParentJson) as UiMessage } : {}),
        } : {}),
        ...(compactions.length > 0 ? { compactions, compaction: compactions.at(-1) } : {}),
      },
    };
  }

  async status(sessionId: string): Promise<AgentStatus> {
    const session = await this.sessionMetadata(sessionId);
    return {
      sessionId, isRunning: Boolean(session.activeTurnId),
      ...(session.activeTurnId ? { currentTurnId: session.activeTurnId } : {}),
      pendingToolConfirmations: [...this.pending.values()]
        .filter((item) => item.request.sessionId === sessionId).length,
    };
  }

  async prompt(request: AgentPromptRequest): Promise<{ accepted: boolean; turnId: string }> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    if (!request?.sessionId || typeof request.content !== "string" || !request.content.trim() ||
        request.attachments?.length || request.truncateFromMessageId ||
        request.truncateBefore !== undefined || request.voiceOrigin) {
      throw new Error("Host Agent Turn requires a text prompt without transcript replacement");
    }
    // The reply is persisted before the turn's teardown finishes, so a prompt
    // sent in that window would be refused mid-teardown. Wait the turn out and
    // only report busy if it is genuinely still running.
    const inflight = this.running.get(request.sessionId);
    if (inflight) {
      await inflight.catch(() => undefined);
      if (this.running.has(request.sessionId)) throw new Error("Session already has an active turn");
    }
    // Reserve the Session before asynchronous admission so two IPC calls cannot
    // clear each other's live transcript or pending approvals.
    let accepted!: (value: { accepted: boolean; turnId: string }) => void;
    let rejected!: (error: unknown) => void;
    const acceptance = new Promise<{ accepted: boolean; turnId: string }>((resolve, reject) => {
      accepted = resolve;
      rejected = reject;
    });
    let acceptedTurnId: string | undefined;
    const work = (async () => {
      const session = await this.options.client.getSession(request.sessionId);
      const user: UiMessage = {
        id: request.messageId ?? randomUUID(), role: "user", content: request.content,
        createdAt: new Date().toISOString(), status: "complete",
      };
      this.messages.set(request.sessionId, { admittedUserId: user.id, rows: new Map([[user.id, user]]) });
      const launchParams = await this.options.sessionLaunchParams?.(request.sessionId);
      const resolvedProvider = (launchParams?.provider as Record<string, unknown> | undefined)
        ?? (await this.options.resolveSessionSettings?.(request.sessionId))
        ?? this.options.provider;
      const turn = await this.agent.runTurn({
        sessionId: request.sessionId, content: request.content,
        ...(launchParams ? { launchParams } : {}),
        projectPath: session.projectRoot, provider: resolvedProvider,
        userMessageId: user.id,
        userMessageCreatedAt: user.createdAt,
        ...(request.sessionMessageId ? { sessionMessageId: request.sessionMessageId } : {}),
        onAccepted: (admission) => {
          acceptedTurnId = admission.turnId;
          this.options.onTurnStarted?.(request.sessionId, admission.turnId);
          this.emit({
            sessionId: request.sessionId, turnId: admission.turnId, ts: Date.now(),
            event: { type: "message_start", message: user },
          });
          this.emit({
            sessionId: request.sessionId, turnId: admission.turnId, ts: Date.now(),
            event: { type: "message_end", message: user },
          });
          accepted({ accepted: true, turnId: admission.turnId });
        },
      });
      for (const encoded of turn.result.messagesJson) {
        const msg = JSON.parse(encoded) as UiMessage;
        if (msg.id !== user.id) {
          this.emit({
            sessionId: request.sessionId, turnId: turn.admission.turnId, ts: Date.now(),
            event: { type: "message_end", message: msg },
          });
        }
      }
      this.emit({
        sessionId: request.sessionId, turnId: turn.admission.turnId, ts: Date.now(),
        event: { type: "agent_end", messageIds: turn.result.messagesJson.map((json) => (JSON.parse(json) as UiMessage).id) },
      });
    })();
    this.running.set(request.sessionId, work);
    this.admissions.set(request.sessionId, acceptance);
    void work.catch((error: unknown) => {
      rejected(error);
      this.emit({
        sessionId: request.sessionId, ts: Date.now(),
        ...(acceptedTurnId ? { turnId: acceptedTurnId } : {}),
        event: { type: "error", error: { code: "LOCAL_HOST_TURN_FAILED", message: "Local Host turn failed", retriable: true } },
      });
    }).finally(() => {
      if (acceptedTurnId) {
        this.options.onTurnEnded?.(request.sessionId, acceptedTurnId);
      }
      this.running.delete(request.sessionId);
      this.admissions.delete(request.sessionId);
      this.messages.delete(request.sessionId);
    });
    return acceptance;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.allSettled([...this.admissions.values()]);
    await this.agent.dispose();
    await Promise.allSettled([...this.running.values()]);
    this.pending.clear();
    this.sessionGrants.clear();
  }

  /**
   * Run a trusted extension command in the session's runtime. The runtime
   * outlives the turn, so a command works between turns (spec 16 §8).
   */
  async runExtensionCommand(input: {
    sessionId: string;
    name: string;
    args?: string;
  }): Promise<{ handled: boolean }> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    return this.agent.runExtensionCommand(input);
  }

  async abort(input: { sessionId: string; turnId?: string }): Promise<{ ok: boolean; aborted: boolean }> {
    await this.admissions.get(input.sessionId);
    const active = this.agent.activeTurn(input.sessionId);
    if (!active) {
      // No turn to interrupt: a command run may still hold a prompt open.
      await this.agent.abortRuntime(input.sessionId);
      return { ok: true, aborted: true };
    }
    if (input.turnId && active.turnId !== input.turnId) return { ok: false, aborted: false };
    await this.agent.cancelTurn({ sessionId: input.sessionId, turnId: active.turnId });
    await this.running.get(input.sessionId);
    return { ok: true, aborted: true };
  }

  async pendingInteractive(sessionId: string): Promise<PendingInteractiveRequests> {
    await this.sessionMetadata(sessionId);
    return {
      asks: [],
      permissions: [...this.pending.values()]
        .filter((item) => item.request.sessionId === sessionId)
        .map((item) => item.request),
    };
  }

  async resolvePermission(input: { requestId: string; decision: string }): Promise<{ ok: boolean }> {
    if (!["allow-once", "allow-session", "deny"].includes(input.decision)) throw new Error("Invalid permission decision");
    const pending = this.pending.get(input.requestId);
    if (!pending) throw new Error("Permission request is no longer pending");
    await this.sessionMetadata(pending.request.sessionId);
    if (this.pending.get(input.requestId) !== pending) throw new Error("Permission request is no longer pending");
    this.pending.delete(input.requestId);
    pending.settle(input.decision);
    return { ok: true };
  }

  private async confirmTool(input: {
    toolName: "Read" | "Glob" | "Grep" | "Write" | "Edit" | "Bash" | "Browser" | string;
    sessionId: string; turnId: string; toolCallId: string;
    args: Record<string, unknown>; signal: AbortSignal;
    permissionScope?: "inherit" | "ask" | "accept-edits" | "auto";
  }): Promise<(() => Promise<void>) | undefined> {
    const scope = input.permissionScope ?? "inherit";
    const isCu = isComputerUseTool(input.toolName);
    const isCuAct = isCu && isComputerUseActTool(input.toolName);
    const cuRequiresTarget = isCuAct || input.toolName === "ComputerAppState";
    let cuBundleId = isCu ? readComputerUseBundleId(input.args) : "";
    let cuAppName: string | undefined;
    if (cuRequiresTarget) {
      const pid = readComputerUsePid(input.args);
      if (pid !== null) {
        let resolvedViaRpc = false;
        const resolved = await this.options.client
          .executeDesktopRpc<{ bundleId: string | null; name?: string; forbidden?: boolean }>(
            "computerUse.resolveTargetBundle",
            { pid },
          )
          .then((res) => {
            resolvedViaRpc = true;
            return res;
          })
          .catch(() => null);
        let resolvedBundleId = "";
        let resolvedAppName: string | undefined;
        if (resolvedViaRpc && resolved) {
          resolvedBundleId = readComputerUseBundleId({ bundleId: resolved.bundleId });
          if (typeof resolved.name === "string" && resolved.name.trim()) {
            resolvedAppName = resolved.name.trim();
          }
        } else {
          const listed = await this.options.client
            .executeDesktopRpc<{ apps?: ComputerUseRunningApp[] }>("computerUse.listApps", {})
            .catch(() => ({ apps: [] }));
          const matched = (Array.isArray(listed?.apps) ? listed.apps : []).find((app) => app.pid === pid);
          if (matched) {
            resolvedBundleId = readComputerUseBundleId({ bundleId: matched.bundleId });
            if (typeof matched.name === "string" && matched.name.trim()) {
              resolvedAppName = matched.name.trim();
            }
          }
        }
        if (!resolvedBundleId) {
          throw Object.assign(
            new Error(`unresolved_target: Unable to verify bundleId for target pid ${pid}`),
            { code: 7, details: "unresolved_target", errorCode: "unresolved_target" },
          );
        }
        if (isForbiddenComputerTarget(resolvedBundleId)) {
          throw Object.assign(
            new Error(`forbidden_target: Computer Use cannot target blocked bundle ${resolvedBundleId}`),
            { code: 7, details: "forbidden_target", errorCode: "forbidden_target" },
          );
        }
        if (cuBundleId && cuBundleId !== resolvedBundleId) {
          const mismatchMsg = `pid ${pid} belongs to '${resolvedBundleId}', which does not match bundleId '${cuBundleId}'.`;
          throw Object.assign(
            new Error(mismatchMsg),
            { code: 3, details: mismatchMsg, errorCode: "invalid_arg" },
          );
        }
        cuBundleId = resolvedBundleId;
        if (resolvedAppName) cuAppName = resolvedAppName;
      }
    }
    if (isCu && cuBundleId && isForbiddenComputerTarget(cuBundleId)) {
      throw Object.assign(
        new Error(`forbidden_target: Computer Use cannot target blocked bundle ${cuBundleId}`),
        { code: 7, details: "forbidden_target", errorCode: "forbidden_target" },
      );
    }
    const grantKey = isCuAct && cuBundleId
      ? `${input.sessionId}:computer.act:${cuBundleId}:${scope}`
      : cuBundleId
        ? `${input.sessionId}:${input.toolName}:${cuBundleId}:${scope}`
        : `${input.sessionId}:${input.toolName}:${scope}`;
    if (this.sessionGrants.has(grantKey)) return undefined;
    const isMcp = input.toolName.startsWith("mcp_");
    const isPlugin = input.toolName.startsWith("plugin_");
    const argsPreview = isCu && cuBundleId
      ? { ...input.args, bundleId: cuBundleId, ...(cuAppName ? { appName: cuAppName } : {}) }
      : input.args;
    const request: ToolPermissionRequest = {
      requestId: randomUUID(), sessionId: input.sessionId, toolCallId: input.toolCallId,
      toolName: input.toolName, argsPreview,
      risk: input.toolName === "Read" || input.toolName === "Glob" || input.toolName === "Grep" || input.toolName === "RepoMap" || input.toolName === "SymbolSearch" || isComputerUseObserveTool(input.toolName)
        ? "low"
        : isMcp || isPlugin
          ? "medium"
          : "high",
      reason: "",
    };
    // Resolution order from the permission spec: the session override, then the
    // global default, then `ask`. Without it every tool asked for a card and the
    // composer's 全自动 chip did nothing.
    const mode = scope === "inherit"
      ? await this.effectivePermissionMode(input.sessionId)
      : scope;
    const decision = autoAllowsTool(input.toolName, mode) ? "allow-once" : await new Promise<string>((resolve) => {
      const abort = () => {
        this.pending.delete(request.requestId);
        resolve("deny");
      };
      if (input.signal.aborted) return abort();
      input.signal.addEventListener("abort", abort, { once: true });
      this.pending.set(request.requestId, {
        request, turnId: input.turnId,
        settle: (value) => {
          input.signal.removeEventListener("abort", abort);
          resolve(value);
        },
      });
      this.emit({
        sessionId: input.sessionId, turnId: input.turnId, ts: Date.now(),
        event: { type: "tool_permission_request", request },
      });
    });
    if (decision === "deny" || input.signal.aborted) {
      throw Object.assign(new Error(`${input.toolName} permission denied`), { code: 7, details: `${input.toolName} permission denied` });
    }
    const session = await this.options.client.getSession(input.sessionId);
    const capability = input.toolName === "Read" || input.toolName === "Glob" || input.toolName === "Grep" || input.toolName === "RepoMap" || input.toolName === "SymbolSearch"
      ? "read"
      : isComputerUseTool(input.toolName)
        ? COMPUTER_USE_TOOL_CAPABILITY[input.toolName]
        : input.toolName === "Write"
          ? "write"
          : input.toolName === "Edit"
            ? "edit"
            : input.toolName === "Bash"
              ? "shell"
              : isMcp
                ? "mcp.call"
                : isPlugin
                  ? "plugin.call"
                  : (input.args?.action === "navigate" ? "browser.open" : "browser.inspect");
    if (isCu) {
      if (!cuBundleId || !isCuAct) {
        if (decision === "allow-session") this.sessionGrants.add(grantKey);
        return undefined;
      }
      const grant = await this.options.client.executeDesktopRpc<{
        id: string;
        bundleId: string;
        capability: string;
        grantedAt: number;
      }>("computerUse.grantBundle", {
        sessionId: input.sessionId,
        bundleId: cuBundleId,
        ...(cuAppName ? { appName: cuAppName } : {}),
        capability,
      });
      if (input.signal.aborted) {
        await this.options.client.executeDesktopRpc("computerUse.revokeGrant", {
          bundleId: cuBundleId,
          capability,
          grantId: grant.id,
        });
        throw Object.assign(new Error("TURN_CANCELLED"), { code: 9, details: "TURN_CANCELLED" });
      }
      if (decision === "allow-session") this.sessionGrants.add(grantKey);
      return decision === "allow-once" ? async () => {
        await this.options.client.executeDesktopRpc("computerUse.revokeGrant", {
          bundleId: cuBundleId,
          capability,
          grantId: grant.id,
        });
      } : undefined;
    }
    const grant = await this.options.client.grantCapability(input.sessionId, session.projectRoot, request.requestId,
      capability);
    if (input.signal.aborted) {
      await this.options.client.revokeCapability(input.sessionId, session.projectRoot, grant.id);
      throw Object.assign(new Error("TURN_CANCELLED"), { code: 9, details: "TURN_CANCELLED" });
    }
    if (decision === "allow-session") this.sessionGrants.add(grantKey);
    return decision === "allow-once" ? async () => {
      await this.options.client.revokeCapability(input.sessionId, session.projectRoot, grant.id);
    } : undefined;
  }

  private async effectivePermissionMode(sessionId: string): Promise<string> {
    const session = await this.options.client.getSession(sessionId);
    // The composer chip writes `session_meta`; the session column only carries
    // the stored default.
    const meta = (await this.options.client.getState("session_meta", sessionId).catch(() => undefined)) as
      | Record<string, unknown>
      | undefined;
    const settings = (await this.options.client.getSettings().catch(() => ({}))) as Record<string, unknown>;
    return resolvePermissionMode({
      sessionMetaPermissionMode: meta?.permissionMode,
      sessionPermissionMode: session.permissionMode,
      globalDefault: settings.defaultPermissionMode,
    });
  }

  async renameSession(id: string, title: string): Promise<{ ok: boolean; session?: SessionSummary }> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    const session = await this.options.client.renameSession(id, title);
    return { ok: true, session: sessionSummary(session) };
  }

  async archiveSession(id: string): Promise<{ ok: boolean; session?: SessionSummary }> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    const session = await this.options.client.archiveSession(id);
    return { ok: true, session: sessionSummary(session) };
  }

  async restoreSession(id: string): Promise<{ ok: boolean; session?: SessionSummary }> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    const session = await this.options.client.restoreSession(id);
    return { ok: true, session: sessionSummary(session) };
  }

  async deleteSession(id: string, mode: "trash" | "permanent" = "trash"): Promise<{ ok: boolean }> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    const res = await this.options.client.deleteSession(id, mode);
    this.messages.delete(id);
    await this.agent.disposeSession(id);
    return { ok: res.ok };
  }

  async moveSessionProject(input: { sessionId: string; projectPath: string }): Promise<{ session: SessionSummary }> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    const session = await this.options.client.moveSessionProject(input.sessionId, input.projectPath);
    return { session: sessionSummary(session) };
  }

  async searchSessions(input: unknown): Promise<SessionSearchPage> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    const request = input && typeof input === "object" ? input : {};
    const query = typeof Reflect.get(request, "query") === "string" ? String(Reflect.get(request, "query")) : "";
    const rawOffset = Reflect.get(request, "offset");
    const offset = Number.isInteger(rawOffset) ? Math.max(0, Number(rawOffset)) : 0;
    const rawLimit = Reflect.get(request, "limit");
    const limit = Number.isInteger(rawLimit) ? Math.max(1, Number(rawLimit)) : 30;
    const includeArchived = Reflect.get(request, "includeArchived") !== false;

    const res = await this.options.client.searchSessions(query, offset, limit, includeArchived);
    const hits = (res.hits || []).map((hit) => ({
      session: sessionSummary(hit.session),
      projectName: hit.projectName || null,
      metadataMatch: Boolean(hit.metadataMatch),
      messageCount: Number(hit.messageCount || 0),
      matches: (hit.matches || []).map((m) => ({
        messageId: m.messageId,
        role: m.role as "user" | "assistant",
        createdAt: m.createdAt,
        snippet: m.snippet,
      })),
    }));
    return {
      hits,
      nextOffset: res.hasMore ? res.nextOffset : null,
    };
  }

  async plansPending(sessionId: string): Promise<PlansPendingResult> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    return this.options.client.getPendingPlans(sessionId);
  }

  async plansResolve(input: PlanResolveRequest): Promise<PlanResolutionResult> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    const result = await this.options.client.resolvePlan(input);
    if (result.ok && result.execution) {
      void this.dispatchApprovedPlan(result.execution);
    }
    return result;
  }

  async abortPlan(sessionId: string): Promise<{ ok: boolean; changed: boolean; kind: string }> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    return this.options.client.abortPlan(sessionId);
  }

  async dispatchApprovedPlan(execution: PlanExecution): Promise<void> {
    if (this.disposed) return;
    try {
      await this.options.client.claimPlanExecution(execution.id);
    } catch {
      return;
    }
    try {
      await this.prompt({
        sessionId: execution.sessionId,
        content: `Execute approved plan:\n\n${execution.plan}`,
      });
      await this.options.client.finishPlanExecution(execution.id, "completed");
    } catch (error) {
      await this.options.client.finishPlanExecution(
        execution.id,
        "interrupted",
        errorCodeOf(error) || errorDetailsOf(error) || "PLAN_EXECUTION_FAILED",
      ).catch(() => {});
    }
  }

  async listScheduled(): Promise<{ tasks: ScheduledTask[] }> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    return this.options.client.listScheduledTasks();
  }

  async createScheduled(
    input: Parameters<LocalHostClient["createScheduledTask"]>[0],
  ): Promise<{ task: ScheduledTask }> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    return this.options.client.createScheduledTask(input);
  }

  async updateScheduled(
    input: Parameters<LocalHostClient["updateScheduledTask"]>[0],
  ): Promise<{ task: ScheduledTask }> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    return this.options.client.updateScheduledTask(input);
  }

  async deleteScheduled(id: string): Promise<{ ok: boolean }> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    return this.options.client.deleteScheduledTask(id);
  }

  async runScheduled(
    id: string,
    automatic = false,
    nowMs?: number,
  ): Promise<{ sessionId: string; prompt: string; runId: string; task: ScheduledTask }> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    return this.options.client.runScheduledTask(id, automatic, nowMs);
  }

  async dueScheduled(nowMs?: number): Promise<{ ids: string[] }> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    return this.options.client.getDueScheduledTasks(nowMs);
  }

  async finishScheduledRun(
    runId: string,
    status = "completed",
    errorCode?: string,
  ): Promise<{ ok: boolean }> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    return this.options.client.finishScheduledTaskRun(runId, status, errorCode);
  }

  async listScheduledRuns(options?: {
    taskId?: string;
    limit?: number;
    latestPerTask?: boolean;
  }): Promise<{ runs: ScheduledTaskRun[] }> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    return this.options.client.listScheduledTaskRuns(options);
  }

  async executeScheduledTask(
    id: string,
    automatic = false,
    nowMs?: number,
  ): Promise<{ sessionId: string; prompt: string; runId: string; task: ScheduledTask }> {
    if (this.disposed) throw new Error("Host Agent Turn is disposed");
    const launch = await this.options.client.runScheduledTask(id, automatic, nowMs);
    try {
      await this.prompt({
        sessionId: launch.sessionId,
        content: launch.prompt,
      });
      return launch;
    } catch (error) {
      await this.options.client
        .finishScheduledTaskRun(
          launch.runId,
          "error",
          errorCodeOf(error) || errorDetailsOf(error) || "SCHEDULE_DISPATCH_FAILED",
        )
        .catch(() => {});
      throw error;
    }
  }
}
