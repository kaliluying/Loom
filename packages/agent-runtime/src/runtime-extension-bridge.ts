import type {
  Agent,
  AgentEvent,
  AgentMessage,
  AgentTool,
  AfterToolCallContext,
  AfterToolCallResult,
  BeforeToolCallContext,
  BeforeToolCallResult,
} from "@earendil-works/pi-agent-core";
import type { Api, Model, Models, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import type {
  AgentEventEnvelope,
  Mode,
  SessionThinkingLevel,
  ThinkingLevel,
  TrustedExtensionCommand,
  TrustedExtensionDiagnostic,
  TrustedExtensionSpec,
  TrustedExtensionUiResponse,
} from "@loom/shared";
import { isRecord } from "./agent-messages.js";
import type {
  RegisteredTrustedExtensionAgent,
  TrustedExtensionBridge,
  TrustedExtensionRunner,
} from "./extensions/runner.js";
import { requestExtensionUi } from "./extensions/ui-request.js";
import type { ContextBudget } from "./context-budget.js";
import type { RuntimeHost } from "./host-client.js";
import { genericModelConfig } from "./model-capabilities.js";
import { mergeProviderHeaders } from "./provider-headers.js";
import { createExtensionAgentModels, type RuntimeProviderConfig } from "./provider-binding.js";
import { withUpdatedProviderDigest, type RuntimeMatchDigest } from "./runtime-match.js";
import type { RuntimePrompt } from "./runtime-prompt.js";
import { agentThinkingLevel, clampThinkingLevel } from "./thinking-level.js";

/**
 * Host contract for trusted extension loading, lifecycle hooks, model/agent
 * switching, and UI/command bridging.
 */
export interface RuntimeExtensionBridgeHost {
  readonly sessionId: string;
  readonly host: RuntimeHost;
  readonly agent: Agent;
  readonly trustedExtensionSpecs: TrustedExtensionSpec[];
  readonly deferredToolNames: Set<string>;
  readonly activeDeferredToolNames: Set<string>;
  readonly projectPath: string | undefined;
  readonly workspaceRoot: string | undefined;
  readonly scratchDir: string | undefined;
  readonly mode: Mode;
  readonly disposed: boolean;
  readonly runCancelled: boolean;
  provider: RuntimeProviderConfig;
  model: Model<Api>;
  models: Models;
  matchDigest: RuntimeMatchDigest;
  thinkingLevel: SessionThinkingLevel;
  fastMode: boolean;
  extensionRunner: TrustedExtensionRunner | undefined;
  trustedExtensionLoad: Promise<void> | undefined;
  extensionSessionName: string | undefined;
  extensionTurnIndex: number;
  extensionProviderHeaders: Record<string, string> | undefined;
  pendingModelCompaction: boolean;
  toolCatalog: Map<string, AgentTool>;
  isIdle(): boolean;
  abort(): Promise<void>;
  contextBudget(messages: AgentMessage[]): ContextBudget;
  activeTools(): AgentTool[];
  setAgentTools(tools: AgentTool[]): void;
  composeSystemPrompt(): string;
  setAgentSystemPrompt(prompt: string): void;
  rebuildToolCatalog(): void;
  extensionCwd(): string;
  extensionProviderFor(agent: RegisteredTrustedExtensionAgent, model: Model<Api>): RuntimeProviderConfig;
  applyExtensionAgent(agent: RegisteredTrustedExtensionAgent, model: Model<Api>): void;
  setExtensionModel(model: unknown, signal?: AbortSignal): Promise<boolean>;
  extensionModelRegistry(): Record<string, unknown>;
  createExtensionBridge(): TrustedExtensionBridge;
  loadTrustedExtensionsForSession(): Promise<void>;
}

export async function extensionToolCall(
  host: RuntimeExtensionBridgeHost,
  context: BeforeToolCallContext,
): Promise<BeforeToolCallResult | undefined> {
  const runner = host.extensionRunner;
  if (!runner?.hasHandlers("tool_call")) return undefined;
  const result = await runner.emit<BeforeToolCallResult>("tool_call", {
    type: "tool_call",
    toolName: context.toolCall.name,
    toolCallId: context.toolCall.id,
    input: context.args,
  }, (acc, next) => (acc?.block ? acc : next));
  if (!result?.block) return undefined;
  return { block: true, reason: result.reason ?? "blocked by a trusted extension" };
}

/** `tool_result` hook: an extension may replace content, details, or the error flag. */

export async function extensionToolResult(
  host: RuntimeExtensionBridgeHost,
  context: AfterToolCallContext,
  own: AfterToolCallResult | undefined,
): Promise<AfterToolCallResult | undefined> {
  const runner = host.extensionRunner;
  if (!runner?.hasHandlers("tool_result")) return undefined;
  const result = await runner.emit<AfterToolCallResult>("tool_result", {
    type: "tool_result",
    toolName: context.toolCall.name,
    toolCallId: context.toolCall.id,
    input: context.args,
    content: context.result.content,
    details: context.result.details,
    isError: own?.isError ?? context.isError,
  }, (acc, next) => ({ ...(acc ?? {}), ...next }));
  if (!result) return undefined;
  const out: AfterToolCallResult = {};
  if (result.content !== undefined) out.content = result.content;
  if (result.details !== undefined) out.details = result.details;
  if (result.isError !== undefined) out.isError = result.isError;
  return Object.keys(out).length ? out : undefined;
}

/**
 * `context` hook: extensions may rewrite the message list of one provider
 * request. The replacement only shapes that request; the run's working
 * context and the transcript keep the original messages.
 */

export async function extensionContext(
  host: RuntimeExtensionBridgeHost,messages: AgentMessage[]): Promise<AgentMessage[]> {
  const runner = host.extensionRunner;
  if (!runner?.hasHandlers("context")) return messages;
  const result = await runner.emit<{ messages?: AgentMessage[] }>(
    "context",
    { type: "context", messages },
    (_acc, next) => next,
  );
  return Array.isArray(result?.messages) ? result.messages : messages;
}

/** Mirror pi-agent-core events to extension handlers (spec 16 §6). */

export function forwardAgentEventToExtensions(
  host: RuntimeExtensionBridgeHost,event: AgentEvent): void {
  const runner = host.extensionRunner;
  if (!runner) return;
  const payload: Record<string, unknown> | undefined = (() => {
    switch (event.type) {
      case "agent_start":
        return { type: "agent_start" };
      case "agent_end":
        return { type: "agent_end", messages: (event as { messages?: unknown }).messages ?? [] };
      case "turn_start":
        host.extensionTurnIndex += 1;
        return { type: "turn_start", turnIndex: host.extensionTurnIndex, timestamp: Date.now() };
      case "turn_end":
        return {
          type: "turn_end",
          turnIndex: host.extensionTurnIndex,
          message: (event as { message?: unknown }).message,
          toolResults: (event as { toolResults?: unknown }).toolResults ?? [],
        };
      case "message_start":
      case "message_update":
      case "message_end":
        return { type: event.type, message: (event as { message?: unknown }).message };
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end":
        return { ...event };
      default:
        return undefined;
    }
  })();
  if (!payload || !runner.hasHandlers(payload.type as string)) return;
  void runner.emit(payload.type as Parameters<typeof runner.emit>[0], payload);
}


export async function loadTrustedExtensions(host: RuntimeExtensionBridgeHost): Promise<void> {
  if (host.disposed || host.extensionRunner || host.trustedExtensionSpecs.length === 0) return;
  if (host.trustedExtensionLoad) return host.trustedExtensionLoad;
  const loading = host.loadTrustedExtensionsForSession();
  host.trustedExtensionLoad = loading;
  try {
    await loading;
  } finally {
    if (host.trustedExtensionLoad === loading) host.trustedExtensionLoad = undefined;
  }
}

export async function loadTrustedExtensionsForSession(host: RuntimeExtensionBridgeHost): Promise<void> {
  const { TrustedExtensionRunner } = await import("./extensions/runner.js");
  if (host.disposed || host.extensionRunner || host.trustedExtensionSpecs.length === 0) return;
  const runner = new TrustedExtensionRunner({
    specs: host.trustedExtensionSpecs,
    bridge: host.createExtensionBridge(),
    reservedToolNames: () => host.toolCatalog.keys(),
  });
  host.extensionRunner = runner;
  await runner.load();
  if (host.disposed) return;
  host.rebuildToolCatalog();
  host.setAgentTools(host.activeTools());
}

export async function runTrustedExtensionCommand(
  host: RuntimeExtensionBridgeHost,name: string, args: string): Promise<{ handled: boolean }> {
  if (!host.extensionRunner) return { handled: false };
  return { handled: await host.extensionRunner.runCommand(name, args) };
}

export function extensionProviderFor(
  host: RuntimeExtensionBridgeHost,agent: RegisteredTrustedExtensionAgent, model: Model<Api>): RuntimeProviderConfig {
  const supportedThinkingLevels: ThinkingLevel[] = model.reasoning
    ? ["off", "low", "medium", "high"]
    : ["off"];
  return {
    id: agent.providerId,
    name: agent.name,
    modelId: model.id,
    apiKey: "",
    authKind: "none",
    extensionAgentKey: agent.key,
    supportsReasoning: model.reasoning,
    supportedThinkingLevels,
    modelConfig: genericModelConfig(model.id, ""),
  };
}

export function applyExtensionAgent(
  host: RuntimeExtensionBridgeHost,agent: RegisteredTrustedExtensionAgent, model: Model<Api>): void {
  // `/fast` was authorized for the model the session launched with: Main only
  // sends it when that binding has `fastModeAllowed` (ADR 0334). An extension
  // model has no such opt-in, so switching to it must not carry the priority
  // tier along. The next launch re-applies the switch from the session's
  // stored model through `setFastMode`.
  host.fastMode = false;
  host.provider = host.extensionProviderFor(agent, model);
  host.matchDigest = withUpdatedProviderDigest(host.matchDigest, host.provider);
  host.model = model;
  host.models = createExtensionAgentModels({
    providerId: agent.providerId,
    providerName: agent.name,
    model,
    stream: { stream: agent.stream, streamSimple: agent.stream },
  });
  host.thinkingLevel = clampThinkingLevel(host.provider, host.thinkingLevel);
  host.agent.state.model = model;
  host.agent.state.thinkingLevel = agentThinkingLevel(host.thinkingLevel);
}

export async function activateTrustedExtensionAgent(
  host: RuntimeExtensionBridgeHost,agentKey: string, modelId: string): Promise<boolean> {
  const found = host.extensionRunner?.findAgent(agentKey, modelId);
  if (!found) return false;
  host.applyExtensionAgent(found.agent, found.model);
  return true;
}

export async function setExtensionModel(
  host: RuntimeExtensionBridgeHost,model: unknown, signal?: AbortSignal): Promise<boolean> {
  if (!host.extensionRunner || !host.isIdle()) return false;
  const agent = host.extensionRunner.findAgentModel(model);
  if (!agent) return false;
  const modelId = model && typeof model === "object" && typeof (model as { id?: unknown }).id === "string"
    ? (model as { id: string }).id
    : "";
  const candidate = agent.models.find((item) => item.id === modelId);
  if (!candidate) return false;
  try {
    const result = await host.host.call<{ ok?: boolean }>("extensions.model.configure", {
      sessionId: host.sessionId,
      mode: host.mode,
      providerId: agent.providerId,
      modelId: candidate.id,
      thinkingLevel: host.thinkingLevel,
    });
    if (signal?.aborted || host.disposed || result?.ok === false) return false;
    host.applyExtensionAgent(agent, candidate);
    return true;
  } catch {
    return false;
  }
}

export function extensionModelRegistry(host: RuntimeExtensionBridgeHost): Record<string, unknown> {
  const getRunner = () => host.extensionRunner;
  const models = () => [host.model, ...(getRunner()?.getAgentModels() ?? [])];
  const hasConfiguredProvider = (providerId: string) =>
    providerId === host.provider.id ||
    providerId === host.model.provider ||
    (getRunner()?.getAgents().some((agent) => agent.providerId === providerId) ?? false);
  return {
    getAll: () => [...new Map(models().map((model) => [`${model.provider}/${model.id}`, model])).values()],
    getAvailable: () => [...new Map(models().map((model) => [`${model.provider}/${model.id}`, model])).values()],
    find: (providerId: string, modelId: string) =>
      models().find((model) => model.provider === providerId && model.id === modelId),
    getProviderDisplayName: (providerId: string) =>
      getRunner()?.getAgents().find((agent) => agent.providerId === providerId)?.name ??
      (providerId === host.provider.id ? host.provider.name : providerId),
    getProviderAuthStatus: (providerId: string) => ({
      configured: hasConfiguredProvider(providerId),
      source: "plugin",
    }),
    hasConfiguredAuth: (model: { provider?: string }) =>
      typeof model.provider === "string" && hasConfiguredProvider(model.provider),
  };
}


export function getTrustedExtensionReports(host: RuntimeExtensionBridgeHost) {
  return host.extensionRunner?.getLoadReports() ?? [];
}
/**
 * The working directory extensions see: the project root, or the session
 * scratch for a temporary session. Scratch is otherwise created lazily by the
 * first host tool call (D114), so it is created here; a failure leaves the
 * path in place, because loading extensions must not fail the session. */

export function extensionCwd(host: RuntimeExtensionBridgeHost): string {
  const root = host.workspaceRoot ?? host.projectPath;
  if (root) return root;
  if (!host.scratchDir) return process.cwd();
  try {
    mkdirSync(host.scratchDir, { recursive: true });
  } catch {
    // pi.exec reports the missing directory itself.
  }
  return host.scratchDir;
}


export function createExtensionBridge(host: RuntimeExtensionBridgeHost): TrustedExtensionBridge {
  const runtime = host;
  return {
    sessionId: host.sessionId,
    cwd: host.extensionCwd(),
    getModel: () => runtime.model,
    setModel: (model, signal) => runtime.setExtensionModel(model, signal),
    modelRegistry: runtime.extensionModelRegistry(),
    getThinkingLevel: () => agentThinkingLevel(runtime.thinkingLevel),
    setThinkingLevel: (level) => {
      runtime.thinkingLevel = clampThinkingLevel(runtime.provider, level as ThinkingLevel);
    },
    isIdle: () => !runtime.agent.state.isStreaming,
    abort: () => {
      void runtime.abort();
    },
    hasPendingMessages: () => false,
    getContextUsage: () => {
      const budget = runtime.contextBudget(runtime.agent.state.messages);
      return {
        tokens: budget.tokens,
        contextWindow: budget.hardLimit,
        percent: budget.hardLimit > 0 ? Math.round((budget.tokens / budget.hardLimit) * 100) : null,
      };
    },
    compact: () => {
      runtime.pendingModelCompaction = true;
    },
    getSystemPrompt: () => runtime.agent.state.systemPrompt,
    getActiveTools: () => runtime.activeTools().map((tool) => tool.name),
    getAllTools: () => {
      const active = new Set(runtime.activeTools().map((tool) => tool.name));
      return [...runtime.toolCatalog.values()].map((tool) => ({
        name: tool.name,
        description: tool.description,
        active: active.has(tool.name),
      }));
    },
    setActiveTools: (names) => {
      const wanted = new Set(names);
      for (const name of runtime.deferredToolNames) {
        if (wanted.has(name)) runtime.activeDeferredToolNames.add(name);
        else runtime.activeDeferredToolNames.delete(name);
      }
      runtime.setAgentTools(runtime.activeTools());
    },
    getSessionName: () => runtime.extensionSessionName,
    setSessionName: async (name, signal) => {
      await runtime.host.call("session.rename", { id: runtime.sessionId, title: name });
      if (signal?.aborted || runtime.disposed) return;
      runtime.extensionSessionName = name;
      void runtime.extensionRunner?.emit("session_info_changed", {
        type: "session_info_changed",
        name,
      });
    },
    sendUserMessage: async (content, options, signal) => {
      const text = Array.isArray(content)
        ? content
            .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
            .join("")
        : String(content);
      // Host-owned queue (D386): Electron main routes this to the Agent
      // Host module, which drains it at the next turn boundary, or right
      // away when the session is idle. `steer` moves it to the head.
      const pushed = await runtime.host.call<{ id?: string }>("session.queuePush", {
        sessionId: runtime.sessionId,
        idempotencyKey: randomUUID(),
        content: text,
      });
      if (!signal?.aborted && !runtime.disposed && options?.deliverAs === "steer" && pushed?.id) {
        await runtime.host
          .call("session.queuePrioritize", { sessionId: runtime.sessionId, id: pushed.id })
          .catch(() => undefined);
      }
    },
    waitForIdle: () => runtime.agent.waitForIdle(),
    newSession: async () => {
      try {
        await runtime.host.call("session.create", {
          projectPath: runtime.projectPath,
          mode: runtime.mode,
        });
        return { cancelled: false };
      } catch {
        return { cancelled: true };
      }
    },
    fork: async (entryId) => {
      try {
        await runtime.host.call("session.fork", {
          sessionId: runtime.sessionId,
          throughMessageId: entryId || undefined,
        });
        return { cancelled: false };
      } catch {
        return { cancelled: true };
      }
    },
    requestUi: (extension, request, signal) => requestExtensionUi(
      (envelope) => runtime.host.call<TrustedExtensionUiResponse>("extensions.ui.request", envelope), {
        sessionId: runtime.sessionId,
        extensionId: extension.id,
        extensionLabel: extension.label,
        request,
      }, signal),
    publishCommands: (commands: TrustedExtensionCommand[]) => {
      void runtime.host
        .call("extensions.commands.publish", { sessionId: runtime.sessionId, commands })
        .catch(() => undefined);
    },
    publishDiagnostics: (diagnostics: TrustedExtensionDiagnostic[]) => {
      void runtime.host
        .call("extensions.diagnostics.publish", {
          sessionId: runtime.sessionId,
          diagnostics,
          reports: runtime.extensionRunner?.getLoadReports() ?? [],
        })
        .catch(() => undefined);
    },
  };
}

export async function extensionBeforeAgentStart(
  host: RuntimeExtensionBridgeHost,input: string | RuntimePrompt): Promise<void> {
  const runner = host.extensionRunner;
  if (!runner) return;
  host.extensionProviderHeaders = undefined;
  if (runner.hasHandlers("before_provider_headers")) {
    // Handlers edit the headers object in place, as they do in the pi CLI.
    const headers: Record<string, string> = { ...(host.provider.headers ?? {}) };
    await runner.emit("before_provider_headers", { type: "before_provider_headers", headers });
    if (host.runCancelled || host.disposed) return;
    host.extensionProviderHeaders = { ...headers };
  }
  if (!runner.hasHandlers("before_agent_start")) return;
  const base = host.composeSystemPrompt();
  const prompt = await runner.emitBeforeAgentStart(
    typeof input === "string" ? input : input.text,
    base,
  );
  host.setAgentSystemPrompt(prompt ?? base);
}
/**
 * `before_provider_request` rides pi-ai's `onPayload`, `after_provider_response`
 * its `onResponse`, and the per-turn `before_provider_headers` result merges
 * into the request headers (spec 16 §6).
 */

export function withExtensionProviderHooks(
  host: RuntimeExtensionBridgeHost,
  options: SimpleStreamOptions,
  model: Model<Api>,
): SimpleStreamOptions {
  const runner = host.extensionRunner;
  if (!runner) return options;
  const next: SimpleStreamOptions = { ...options };
  if (host.extensionProviderHeaders) {
    next.headers = mergeProviderHeaders(options.headers, host.extensionProviderHeaders);
  }
  if (runner.hasHandlers("before_provider_request")) {
    next.onPayload = async (payload, payloadModel) => {
      const base = await options.onPayload?.(payload, payloadModel);
      const current = base ?? payload;
      const replaced = await runner.emit<unknown>(
        "before_provider_request",
        { type: "before_provider_request", payload: current },
        (_acc, value) => value,
      );
      return replaced ?? base;
    };
  }
  if (runner.hasHandlers("after_provider_response")) {
    next.onResponse = async (response, responseModel) => {
      await options.onResponse?.(response, responseModel);
      void runner.emit("after_provider_response", {
        type: "after_provider_response",
        response,
        model: model as unknown,
      });
    };
  }
  return next;
}

/**
 * Same rejection the sidecar gives a second `agent.prompt` while a turn is
 * active, raised before any turn state is touched. pi's own busy check
 * would throw later, after `turnId`/`turnEpoch` had already moved on, and
 * that throw finalized the running assistant message as an error.
 */
