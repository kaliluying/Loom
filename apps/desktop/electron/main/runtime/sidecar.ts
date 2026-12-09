import {
  DEFAULT_CACHE_WARMING_MODE,
  DEFAULT_PROMPT_CACHE_RETENTION,
  IPC,
  normalizeCacheWarmingMode,
  normalizePromptCacheRetention,
  type AgentEventEnvelope,
  type AppSettings,
  type UiMessage,
} from "@loom/shared";
import {
  findSubagentProviderSource,
  type modelConfigWithBinding,
  loadInstructionChain,
  subagentProviderLookupError,
  classifySidecarCrash,
  sidecarCrashErrorCode,
} from "@loom/agent-runtime";
import {
  assertBuiltinSkillEnabled,
  loadBuiltinSkillBody,
} from "../builtin-skills";
import { createImageGenerationTool } from "../services/image-generation-service";
import { registerPluginDevTools } from "../plugin-dev-tools";
import { resolveLocalFile } from "../browser-view";
import { catalogModelConfigFor } from "../models-dev-catalog";
import { AgentSidecar } from "../agent-sidecar";
import { relaxedNetworkPolicyEnabled } from "../endpoint-policy";
import { OAUTH_AUTH_KIND, type VendorOAuth } from "../oauth";
import type { AgentExtensionBridge } from "../agent-extensions";
import { createTrustedExtensionBridge } from "./extension-bridge";
import type { BrowserHost } from "../browser-host";
import type { InflightCheckpointer } from "@loom/host-runtime";
import { summarizeToolResult, type Logger } from "../logger";
import type { ModelsDevCatalog } from "../models-dev-catalog";
import type { PluginRuntime } from "../plugin-runtime";
import type { RuntimeState } from "./context";
import type { FinishTurn, PlanRuntime } from "./plans";
import type { ProviderCatalogRuntime } from "./provider-catalog";
import type { SessionLaunchRuntime } from "./session-launch";
import { formatSkillToolContent, type LoadedSkillDocument } from "../skill-document";
import { currentSystemProxyRelayUrl } from "../network-proxy";
import { startupProfiler } from "../bootstrap/startup-profiler";

export type SidecarRuntimeDependencies = {
  runtimeState: RuntimeState;
  steeringReplies: Set<string>;
  logger: Logger;
  sendToRenderer: (channel: string, payload: unknown) => void;
  persistAgentEvent: (envelope: AgentEventEnvelope) => UiMessage | undefined;
  activeTurns: Map<string, string>;
  approvedExecutionIdsBySession: Map<string, string>;
  claimedExecutionSessions: Map<string, string>;
  inflightCheckpointer: InflightCheckpointer;
  finishTurn: FinishTurn;
  finishApprovedExecution: PlanRuntime["finishApprovedExecution"];
  superviseRestart: (kind: "host" | "sidecar") => Promise<void>;
  /**
   * Terminal identity, shared with the persistence pass. A terminal event for a
   * turn that no longer owns its session must not clear the current turn's state
   * in Agent Host or the renderer.
   */
  isStaleTerminalEvent: (envelope: AgentEventEnvelope) => boolean;
  isQuitting: () => boolean;
  dataDir: string;
  agentExtensions: AgentExtensionBridge;
  vendorOAuth: VendorOAuth;
  listRuntimeProviders: ProviderCatalogRuntime["listRuntimeProviders"];
  modelsDevCatalog: ModelsDevCatalog;
  effectiveSubagentModelConfig: ProviderCatalogRuntime["effectiveSubagentModelConfig"];
  browserHost: BrowserHost;
  plugins: PluginRuntime;
  sessionProjects: Map<string, string | null>;
  loadUserSkillBody: (
    id: string,
    projectPath: string | null,
  ) => Promise<LoadedSkillDocument | null>;
  activeUserSkills: SessionLaunchRuntime["activeUserSkills"];
  disabledBuiltinSkills: () => Promise<string[]>;
  pluginActiveInProject: (pluginId: string, projectPath: string | null | undefined) => boolean;
  currentNetworkProxy: () => import("@loom/shared").NetworkProxySettings;
};

export function createSidecarRuntime({
  runtimeState,
  steeringReplies,
  logger,
  sendToRenderer,
  persistAgentEvent,
  activeTurns,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  inflightCheckpointer,
  finishTurn,
  isStaleTerminalEvent,
  finishApprovedExecution,
  superviseRestart,
  isQuitting,
  dataDir,
  agentExtensions,
  vendorOAuth,
  listRuntimeProviders,
  modelsDevCatalog,
  effectiveSubagentModelConfig,
  browserHost,
  plugins,
  sessionProjects,
  loadUserSkillBody,
  activeUserSkills,
  disabledBuiltinSkills,
  pluginActiveInProject,
  currentNetworkProxy,
}: SidecarRuntimeDependencies): {
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
  wireSidecar: (sidecar: AgentSidecar) => void;
  prewarmSidecar: () => void;
  disposePrewarmedSidecar: () => Promise<void>;
  startSidecar: (bootSettings?: Partial<AppSettings> | null) => Promise<void>;
} {
  const extensionBridge = createTrustedExtensionBridge({ runtimeState, agentExtensions, plugins });
  const emitAgentEvent = (envelope: AgentEventEnvelope) => {
    // A terminal event for a turn that no longer owns its session must not clear
    // the current turn's state in Agent Host or the renderer. Persistence is a
    // separate call, so dropping it here still archives it as history.
    if (isStaleTerminalEvent(envelope)) return;
    runtimeState.agentHostBridge?.ingest(envelope);
    sendToRenderer(IPC.event.agentMessage, envelope);
  };
  const activeToolCalls = new Map<
    string,
    {
      sessionId: string;
      toolCallId: string;
      toolName: string;
      startedAt: number;
      turnId?: string;
      parentToolCallId?: string;
      nestedParentToolCallId?: string;
      agentName?: string;
    }
  >();
  const toolKey = (sessionId: string, toolCallId: string) => `${sessionId}:${toolCallId}`;
  /**
   * A crashed turn whose session moved on can never finalize: the newer turn's
   * teardown is not this cleanup's to run, and the crashed turn's records must
   * not be left behind. The finalizer refuses the settlement for a turn that no
   * longer owns the session and drops exactly those records.
   */
  // The sidecar is dead, so this release path can never be reached while the
  // crashed sidecar's tail is unknown: callers pass the classified code down.
  const releaseCrashedTurn = (sessionId: string, crashedTurnId: string, errorCode: string) =>
    finishTurn(sessionId, "aborted", errorCode, {
      turnId: crashedTurnId,
    });

  /**
   * Unwind one session after the agent sidecar exited unexpectedly. Its own
   * function so the ownership re-check after each await is explicit: the session
   * can start a newer turn while this cleanup is suspended.
   */
  const settleCrashedSession = async (
    sessionId: string,
    crashedTurnId: string,
    // Classified by the caller from the dead sidecar's stderr tail: the
    // durable turn row names the real failure instead of an unrelated
    // plan-approval code (issue #1077).
    errorCode: string,
  ): Promise<void> => {
    const executionId = approvedExecutionIdsBySession.get(sessionId);
    if (runtimeState.host) {
      await runtimeState.host.call("plans.abort", { sessionId }).catch(() => undefined);
    }
    // A newer turn may own the session by now; this cleanup is the old one's.
    // It must still not leave the crashed turn's records behind.
    if (activeTurns.get(sessionId) !== crashedTurnId) {
      await releaseCrashedTurn(sessionId, crashedTurnId, errorCode);
      return;
    }
    // No final row is coming from a dead sidecar: keep whatever the reply had
    // streamed so far as an aborted transcript row (D299).
    await inflightCheckpointer.flush(sessionId);
    // The flush awaits too, so a newer turn can have started and checkpointed
    // while it ran. `settle` discards the session's pending checkpoint outright,
    // so it is reached only for the turn that still owns the session, and it is
    // called synchronously right after this check: no await in between.
    if (activeTurns.get(sessionId) !== crashedTurnId) {
      await releaseCrashedTurn(sessionId, crashedTurnId, errorCode);
      return;
    }
    inflightCheckpointer.settle(sessionId);
    await finishTurn(sessionId, "aborted", errorCode, {
      recoverInflight: true,
      turnId: crashedTurnId,
    });
    if (executionId) {
      await finishApprovedExecution(
        executionId,
        "interrupted",
        "PLAN_EXECUTION_INTERRUPTED",
      );
    }
  };
  const wireSidecar = (s: AgentSidecar) => {

  s.onNotification((method, params) => {
    if (method === "native.agent.event") {
      // Native AgentSession already persisted the event to its canonical Pi
      // JSONL. It owns neither the Desktop outbox nor Host queue/turn state.
      sendToRenderer(IPC.event.agentMessage, params as AgentEventEnvelope);
      return;
    }
    if (method === "agent.event") {
      const envelope = params as AgentEventEnvelope;
      const event = envelope.event;
      if (event.type === "tool_start") {
        activeToolCalls.set(toolKey(envelope.sessionId, event.toolCallId), {
          sessionId: envelope.sessionId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          startedAt: envelope.ts,
          turnId: envelope.turnId,
          parentToolCallId: envelope.parentToolCallId,
          nestedParentToolCallId: envelope.nestedParentToolCallId,
          agentName: envelope.agentName,
        });
      } else if (event.type === "tool_end") {
        const key = toolKey(envelope.sessionId, event.toolCallId);
        const started = activeToolCalls.get(key);
        activeToolCalls.delete(key);
        const result = summarizeToolResult(event.result);
        const resultCode =
          typeof result.errorCode === "string"
            ? result.errorCode
            : typeof result.code === "string"
              ? result.code
              : undefined;
        logger.app(
          "tool",
          event.isError ? "error" : "info",
          event.isError ? "tool execution failed" : "tool execution completed",
          {
            sessionId: envelope.sessionId,
            turnId: envelope.turnId ?? started?.turnId,
            toolCallId: event.toolCallId,
            parentToolCallId: started?.parentToolCallId,
            nestedParentToolCallId: started?.nestedParentToolCallId,
            agentName: started?.agentName,
            ...(resultCode ? { code: resultCode } : {}),
            data: {
              toolName: started?.toolName ?? "unknown",
              outcome: event.isError ? "error" : "success",
              durationMs: started
                ? Math.max(0, envelope.ts - started.startedAt)
                : undefined,
              result,
            },
          },
        );
      }
      emitAgentEvent(envelope);
      const persistedMessage = persistAgentEvent(envelope);
      if (persistedMessage) {
        // The renderer may have reloaded while a long-running tool was open.
        // Replay the completed row through the existing message_end contract so
        // it can append the row when the original tool_start is no longer in
        // the in-memory transcript.
        emitAgentEvent({
          ...envelope,
          event: { type: "message_end", message: persistedMessage },
        } satisfies AgentEventEnvelope);
      }
    }
    if (method === "agent.diagnostic") {
      const diagnostic = params as {
        kind?: unknown;
        sessionId?: unknown;
        turnId?: unknown;
        requestId?: unknown;
        data?: unknown;
      };
      if (
        (diagnostic.kind === "compaction_failure" || diagnostic.kind === "compaction_shape") &&
        typeof diagnostic.sessionId === "string" &&
        typeof diagnostic.requestId === "string" &&
        diagnostic.data && typeof diagnostic.data === "object"
      ) {
        const isFailure = diagnostic.kind === "compaction_failure";
        logger.app(
          "session",
          isFailure ? "warn" : "info",
          isFailure ? "context compaction failed" : "context compaction request shape",
          {
            sessionId: diagnostic.sessionId,
            ...(typeof diagnostic.turnId === "string" ? { turnId: diagnostic.turnId } : {}),
            requestId: diagnostic.requestId,
            event: isFailure ? "session.compaction.failed" : "session.compaction.request_shape",
            data: diagnostic.data,
          },
        );
      } else if (
        (diagnostic.kind === "cache_warming" || diagnostic.kind === "turn_diagnostics") &&
        typeof diagnostic.sessionId === "string" &&
        typeof diagnostic.requestId === "string" &&
        diagnostic.data && typeof diagnostic.data === "object"
      ) {
        const isTurnDiag = diagnostic.kind === "turn_diagnostics";
        const level = isTurnDiag
          ? "warn"
          : (diagnostic.data as { outcome?: unknown }).outcome === "error"
            ? "warn"
            : "info";
        logger.app(
          "session",
          level,
          isTurnDiag ? "turn cache/reasoning diagnostics" : "prompt cache warming update",
          {
            sessionId: diagnostic.sessionId,
            ...(typeof diagnostic.turnId === "string" ? { turnId: diagnostic.turnId } : {}),
            requestId: diagnostic.requestId,
            event: isTurnDiag ? "session.turn.diagnostics" : "session.cache_warming",
            data: diagnostic.data,
          },
        );
      }
      return;
    }
    // permissions.request reaches the renderer once, via wireHost; the
    // sidecar no longer relays it (agent-sidecar.setHost filters it out).
  });
  s.onExit(({ code, signal, intentional, stderrTail }) => {
    if (runtimeState.sidecar !== s) return;
    logger.flushChild("agent");
    const interruptedToolCalls = [...activeToolCalls.values()];
    activeToolCalls.clear();
    runtimeState.sidecar = null;
    steeringReplies.clear();
    if (intentional || isQuitting()) return;
    for (const tool of interruptedToolCalls) {
      logger.app("tool", "error", "tool execution interrupted", {
        sessionId: tool.sessionId,
        turnId: tool.turnId,
        toolCallId: tool.toolCallId,
        parentToolCallId: tool.parentToolCallId,
        nestedParentToolCallId: tool.nestedParentToolCallId,
        agentName: tool.agentName,
        data: {
          toolName: tool.toolName,
          outcome: "interrupted",
          durationMs: Math.max(0, Date.now() - tool.startedAt),
          reason: "agent_sidecar_exit",
          exitCode: code,
          signal,
        },
      });
    }
    // Classify the exit once, from the child's own stderr tail, and carry the
    // verdict into every settlement and log line below: a heap-exhaustion death
    // must not read as an unrelated plan-approval interruption (issue #1077).
    const crash = classifySidecarCrash(stderrTail);
    const crashErrorCode = sidecarCrashErrorCode(crash.kind);
    // A sidecar crash closes live approval waiters before the replacement
    // sidecar starts. This prevents an old renderer response from waking a
    // dead runtime and records the durable turn as interrupted.
    for (const sessionId of [...activeTurns.keys()]) {
      // Snapshot the turn this cleanup belongs to before the awaits below: the
      // session can start a new turn while this one is still unwinding, and a
      // late cleanup must not settle or abort that newer turn.
      const crashedTurnId = activeTurns.get(sessionId);
      if (!crashedTurnId) continue;
      void settleCrashedSession(sessionId, crashedTurnId, crashErrorCode).catch((error: unknown) => {
        // The crash handler cannot await this and the sidecar is already gone:
        // log the failure instead of leaving the rejection unhandled.
        logger.app("runtime", "warn", "crashed-turn settlement failed", {
          sessionId,
          data: String(error),
        });
      });
    }
    for (const [executionId] of claimedExecutionSessions) {
      void finishApprovedExecution(
        executionId,
        "interrupted",
        "PLAN_EXECUTION_INTERRUPTED",
      );
    }
    logger.app("runtime", "error", "agent sidecar exited unexpectedly", {
      data: {
        exitCode: code,
        signal,
        stderrTail,
        crashKind: crash.kind,
        ...(crash.marker ? { crashMarker: crash.marker } : {}),
      },
    });
    sendToRenderer(IPC.event.hostStatus, {
      ok: false,
      component: "sidecar",
      restarting: true,
    });
    void superviseRestart("sidecar");
  });
  };
  let prewarmedSidecar: {
    instance: AgentSidecar;
    exited: boolean;
    unsubscribeExit: () => void;
  } | null = null;

  const prewarmSidecar = (): void => {
    if (prewarmedSidecar || runtimeState.sidecar || isQuitting()) return;
    const instance = new AgentSidecar((text) => logger.child("agent", text));
    const entry = {
      instance,
      exited: false,
      unsubscribeExit: () => {},
    };
    entry.unsubscribeExit = instance.onExit(() => {
      entry.exited = true;
      if (prewarmedSidecar === entry) prewarmedSidecar = null;
    });
    prewarmedSidecar = entry;
  };

  const disposePrewarmedSidecar = async (): Promise<void> => {
    const entry = prewarmedSidecar;
    prewarmedSidecar = null;
    if (!entry) return;
    entry.unsubscribeExit();
    if (!entry.exited) {
      await entry.instance.dispose().catch(() => undefined);
    }
  };

  const startSidecar = async (bootSettings?: Partial<AppSettings> | null): Promise<void> => {
  const endSidecarSpawnAndConfigure = startupProfiler.startSpan("sidecar.spawnAndConfigure");
  const prewarmed = prewarmedSidecar;
  prewarmedSidecar = null;
  let s: AgentSidecar;
  if (prewarmed && !prewarmed.exited) {
    prewarmed.unsubscribeExit();
    s = prewarmed.instance;
  } else {
    prewarmed?.unsubscribeExit();
    s = new AgentSidecar((text) => logger.child("agent", text));
  }
  wireSidecar(s);
  // The directory a session's file tools work in: its isolated worktree
  // (ADR 0329), resolved by the Python Host from its own registry, or its project.
  const sessionFileRoot = async (sessionId: string): Promise<string | null> => {
    const host = runtimeState.host;
    if (!host) return null;
    const res = await host.call<{
      session: { projectPath?: string; worktree?: unknown } | null;
    }>("session.get", { id: sessionId });
    if (res?.session?.worktree) {
      const location = await host.call<{ path?: string }>("worktree.location", { sessionId });
      return location.path?.trim() || null;
    }
    return res?.session?.projectPath?.trim() || null;
  };
  s.setProjectInstructionResolver(async ({ sessionId, projectPath, path }) => {
    // The root is registered by Electron main from the host-owned session
    // record. The sidecar can provide a target path, never an arbitrary root.
    const instructions = await loadInstructionChain(projectPath, path);
    const projectGroupHost = runtimeState.projectGroupHost ?? runtimeState.host;
    if (!projectPath || !projectGroupHost) return instructions;
    // An isolated session registers its worktree as the root (ADR 0329); the
    // group context stays keyed by the session's project, and the group's
    // other roots are not advertised inside the worktree.
    const project = sessionProjects.get(sessionId) ?? projectPath;
    const isolated = project !== projectPath;
    try {
      const result = await projectGroupHost.call<{
        context?: {
          roots?: Array<{ path?: string }>;
          instructions?: string;
        } | null;
      }>("project.group.context", { path: project });
      const roots = result.context?.roots ?? [];
      const rootGuide = !isolated && roots.length > 1
        ? [
            `Primary root: ${roots[0]?.path ?? projectPath}`,
            ...roots.slice(1).map((root) => `Additional root: ${root.path ?? ""}`),
            "Use an absolute path when reading or editing an additional root.",
          ].join("\n")
        : "";
      const groupInstructions = result.context?.instructions?.trim();
      if (!rootGuide && !groupInstructions) return instructions;
      return {
        entries: [
          ...(instructions?.entries ?? []),
          ...(rootGuide
            ? [{ source: "ChatGPT Project folders", content: rootGuide }]
            : []),
          ...(groupInstructions
            ? [{ source: "ChatGPT Project instructions", content: groupInstructions }]
            : []),
        ],
      };
    } catch (error) {
      if (runtimeState.projectGroupHost) throw error;
      return instructions;
    }
  });
  s.setTrustedExtensionBridge(extensionBridge);
  // Request auth for a vendor account (ADR 0098). The sidecar names a provider
  // row it was launched with; main resolves that row's account and returns a
  // short-lived `ModelAuth`. The refresh token never crosses this boundary.
  s.setVendorAuthResolver(async ({ providerId }) =>
    vendorOAuth.resolveAuth(providerId),
  );
  s.setSubagentModelResolver(async (key: string) => {
    const slash = key.indexOf("/");
    if (slash < 1) throw new Error("invalid model key");
    const providerPart = key.slice(0, slash);
    const modelId = key.slice(slash + 1);
    if (!modelId) throw new Error("empty model id");

    const allProviders = await listRuntimeProviders(false);
    const provider = findSubagentProviderSource(providerPart, allProviders);
    if (!provider) {
      throw new Error(subagentProviderLookupError(providerPart, allProviders));
    }

    // Check if the model has availableForSubagents enabled
    const binding = provider.models?.find(
      (m) => m.id === modelId || m.id.toLowerCase() === modelId.toLowerCase(),
    );
    if (!binding?.availableForSubagents) {
      throw new Error(
        `model "${modelId}" on provider "${provider.name}" is not enabled for delegation`,
      );
    }

    const isVendorAccount = provider.authKind === OAUTH_AUTH_KIND;
    let apiKey = "";
    if (!isVendorAccount && provider.authKind !== "none") {
      const secret = await runtimeState.host!.call<{ value?: string }>(
        "providers.getSecret",
        { id: provider.id },
      );
      apiKey = secret?.value ?? "";
      if (!apiKey) throw new Error(`provider "${provider.name}" has no API key`);
    }

    await modelsDevCatalog.ensureLoaded();
    modelsDevCatalog.configureAccount(provider);
    let catalogModelConfig: Parameters<typeof modelConfigWithBinding>[0];
    if (isVendorAccount) {
      const vendorBinding = await vendorOAuth.bindingFor(provider.id, modelId);
      if (!vendorBinding) throw new Error(`vendor "${provider.name}" does not offer "${modelId}"`);
      catalogModelConfig =
        vendorBinding.modelConfig ?? catalogModelConfigFor(modelsDevCatalog, {
          providerId: provider.id,
          vendorKey: provider.vendorKey,
          baseUrl: vendorBinding.baseUrl ?? provider.baseUrl,
          apiStyle: vendorBinding.apiStyle ?? provider.apiStyle,
          modelId,
        });
    } else {
      catalogModelConfig = catalogModelConfigFor(modelsDevCatalog, {
        providerId: provider.id,
        vendorKey: provider.vendorKey,
        baseUrl: provider.baseUrl,
        apiStyle: provider.apiStyle,
        modelId,
      });
    }
    const { modelConfig, capabilities } = effectiveSubagentModelConfig(
      provider,
      modelId,
      catalogModelConfig,
    );

    return {
      id: provider.id,
      name: provider.name,
      ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
      modelId,
      apiKey,
      ...(provider.authKind ? { authKind: provider.authKind } : {}),
      ...(provider.apiStyle ? { apiStyle: provider.apiStyle } : {}),
      supportsReasoning: capabilities.supportsReasoning,
      supportedThinkingLevels: [...capabilities.supportedThinkingLevels],
      ...(modelConfig ? { modelConfig } : {}),
    };
  });
  // Agent-driven work panel preview (D100): open a workspace HTML file in
  // the embedded browser; live reload keeps it current through later edits.
  s.setLocalTool("GenerateImages", createImageGenerationTool({
    dataDir,
    getHost: () => runtimeState.host,
    resolveAuth: providerId => vendorOAuth.resolveAuth(providerId),
    resolveImageModel: async (provider, modelId) => {
      await modelsDevCatalog.ensureLoaded();
      return modelsDevCatalog.findModelOfType("image", {
        providerId: provider.id, vendorKey: provider.vendorKey, baseUrl: provider.baseUrl, modelId,
      });
    },
    // Fake-IP tolerance belongs to the network policy, not to the proxy switch.
    allowFakeIp: () => relaxedNetworkPolicyEnabled(),
  }));
  s.setLocalTool("BrowserPreview", async ({ args, sessionId }) => {
    const raw = String((args as { path?: unknown })?.path ?? "").trim();
    if (!raw) {
      return {
        ok: false,
        isError: true,
        content: "BrowserPreview: `path` is required.",
      };
    }
    let roots: readonly string[];
    try {
      roots = await browserHost.getFileRoots(sessionId);
    } catch (error) {
      return {
        ok: false,
        isError: true,
        content: `BrowserPreview: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const file = roots.map((root) => resolveLocalFile(raw, root)).find((path) => path !== null);
    if (!file) {
      return {
        ok: false,
        isError: true,
        content: `BrowserPreview: "${raw}" does not resolve to an existing file inside this session's project or scratch directory.`,
      };
    }
    const preview = await browserHost.previewFile();
    if (!preview.ok) {
      return {
        ok: false,
        isError: true,
        content: preview.content,
      };
    }
    await browserHost.openTab({ path: file }, sessionId);
    return {
      ok: true,
      content: `Opened a new Browser tab for ${raw}. Its page stays available in the background, and live reload updates it when the file or sibling assets change.`,
    };
  });
  // Plugin skills (D174): the model loads a declared skill document by id.
  // Served in main because the plugin runtime — and the plugin directories —
  // live here, not in the Python Host.
  s.setLocalTool("Skill", async ({ args, sessionId }) => {
    const id = String((args as { id?: unknown })?.id ?? "").trim();
    if (!id) {
      return {
        ok: false,
        isError: true,
        content: "Skill: `id` is required. Use an id from the Skills section.",
      };
    }
    const projectPath = sessionProjects.get(sessionId) ?? null;
    try {
      await assertBuiltinSkillEnabled(id, disabledBuiltinSkills);
      // Bundled skills answer first; they are not owned by any plugin. A user
      // skill is looked up next, and only then a plugin's — the ids cannot
      // collide, since a plugin skill id always carries a `<pluginId>/` prefix.
      const skill: LoadedSkillDocument =
        loadBuiltinSkillBody(id) ??
        (await loadUserSkillBody(id, projectPath)) ??
        plugins.loadSkillBody(id);
      return {
        ok: true,
        content: formatSkillToolContent(skill),
      };
    } catch (error) {
      const userIds = (await activeUserSkills(projectPath ?? undefined)).map(
        (skill) => skill.id,
      );
      const pluginIds = plugins
        .getSkills()
        .filter((skill) => pluginActiveInProject(skill.pluginId, projectPath))
        .map((skill) => skill.id);
      const available = [...userIds, ...pluginIds].join(", ");
      return {
        ok: false,
        isError: true,
        content: `Skill: ${error instanceof Error ? error.message : String(error)}.${
          available ? ` Available skills: ${available}.` : ""
        }`,
      };
    }
  });
  // Plugin authoring (D171): scaffold, validate and package a plugin without
  // leaving the session. Paths stay inside the open workspace.
  registerPluginDevTools(s, {
    resolveWorkspace: async (sessionId) => {
      try {
        return await sessionFileRoot(sessionId);
      } catch {
        return null;
      }
    },
    registerDevPlugin: async (path) => {
      if (!runtimeState.host) throw new Error("host unavailable");
      const loaded = await runtimeState.host.call<{ plugin?: { permissions?: string[] } }>(
        "plugins.loadDev",
        { path },
      );
      return loaded.plugin?.permissions ?? [];
    },
    loadPlugin: async (path, permissions) => {
      const manifest = await plugins.loadFromPath(path, permissions ?? [], {
        development: true,
      });
      plugins.watchDevPlugin(manifest.id);
      for (const toast of plugins.drainToasts()) {
        sendToRenderer(IPC.event.toast, { message: toast });
      }
      sendToRenderer(IPC.event.pluginChanged,{ reason: "scaffold" });
    },
  });
  runtimeState.sidecar = s;
  if (runtimeState.host) s.setHost(runtimeState.host);
  let cacheWarmingMode = DEFAULT_CACHE_WARMING_MODE;
  let cacheRetention = DEFAULT_PROMPT_CACHE_RETENTION;
  if (bootSettings && typeof bootSettings === "object") {
    cacheWarmingMode = normalizeCacheWarmingMode(bootSettings.cacheWarmingMode);
    cacheRetention = normalizePromptCacheRetention(bootSettings.cacheRetention);
  } else if (runtimeState.host) {
    await startupProfiler.span("sidecar.settingsGet", async () => {
      try {
        const settings = await runtimeState.host!.call<AppSettings>("settings.get");
        cacheWarmingMode = normalizeCacheWarmingMode(settings?.cacheWarmingMode);
        cacheRetention = normalizePromptCacheRetention(settings?.cacheRetention);
      } catch {
        // Fall back to defaults if settings are not ready yet.
      }
    });
  }
  try {
    await s.call("sidecar.configure", {
      hostBinary: runtimeState.host?.binaryPath,
      dataDir,
      networkProxy: currentNetworkProxy(),
      systemProxyRelayUrl: currentSystemProxyRelayUrl(),
      cacheWarmingMode,
      cacheRetention,
    });
    endSidecarSpawnAndConfigure({ prewarmed: Boolean(prewarmed && !prewarmed.exited) });
  } catch (error) {
    endSidecarSpawnAndConfigure({ failed: true });
    throw error;
  }
  logger.app("runtime", "info", "agent sidecar configured");
  };
  return { emitAgentEvent, wireSidecar, prewarmSidecar, disposePrewarmedSidecar, startSidecar };
}
