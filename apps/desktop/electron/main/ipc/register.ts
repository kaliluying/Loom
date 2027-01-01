import { join } from "node:path";
import { ErrorCodes, err, IPC, type LifecycleDialogChoice, ok, type PluginSummary, type Result } from "@loom/shared";
import { type BrowserWindow, dialog, type IpcMain, type IpcMainInvokeEvent, shell } from "electron";
import { registerAgentExtensionIpc } from "../agent-extensions-ipc";
import type { AgentHostBridge } from "../agent-host-bridge";
import type { AgentSidecar } from "../agent-sidecar";
import { errorCodeOf } from "../coded-error";
import { clearActiveComputerUseHud } from "../computer-use-hud";
import type { HostProcess } from "../host-process";
import { registerComputerUseIpc } from "../ipc-computer-use";
import type { McpOAuthManager } from "../mcp-oauth";
import { searchMcpMarket } from "../mcp-registry-catalog";
import { readNpmPath, writeNpmPath } from "../npm-preferences";
import type { SessionLaunchRuntime } from "../runtime/session-launch";
import type { ComposerSuggestionAnswer } from "../services/composer-suggestion";
import { fetchSkillMarketDocument, searchSkillMarket } from "../skill-market-catalog";
import { registerStorageIpc } from "../storage/ipc";
import type { createTaskbarUnreadBadge } from "../taskbar-unread-badge";
import type { createTraySessions } from "../tray-sessions";
import { type AgentIpcDependencies, registerAgentIpc } from "./agent-ipc";
import { type AppIpcDependencies, registerAppIpc } from "./app-ipc";
import { type BackgroundTasksIpcDependencies, registerBackgroundTasksIpc } from "./background-tasks-ipc";
import { type ComposerIpcDependencies, registerComposerIpc } from "./composer-ipc";
import { type DiagnosticsIpcDependencies, registerDiagnosticsIpc } from "./diagnostics-ipc";
import { type MarketIpcDependencies, registerMarketIpc } from "./market-ipc";
import { type McpIpcDependencies, registerMcpIpc } from "./mcp-ipc";
import { type NotificationIpcDependencies, registerNotificationIpc } from "./notification-ipc";
import { type PluginIpcDependencies, registerPluginIpc } from "./plugin-ipc";
import { type PluginUiIpcDependencies, registerPluginUiIpc } from "./plugin-ui-ipc";
import { type ProviderIpcDependencies, registerProviderIpc } from "./provider-ipc";
import { registerScheduledIpc, type ScheduledIpcDependencies } from "./scheduled-ipc";
import { registerSessionIpc, type SessionIpcDependencies } from "./session-ipc";
import { registerSettingsIpc, type SettingsIpcDependencies } from "./settings-ipc";
import { registerSkillsIpc, type SkillsIpcDependencies } from "./skills-ipc";
import type { IpcRegistrar } from "./types";
import { registerWindowIpc, type WindowIpcDependencies } from "./window-ipc";
import {
  createComposerTemplateLoader,
  registerWorkspaceIpc,
  type WorkspaceIpcDependencies,
} from "./workspace-ipc";
import { registerWorktreeIpc, type WorktreeIpcDependencies } from "./worktree-ipc";

/**
 * Dependencies each `register*Ipc` receives from the caller object, plus the
 * ones this function builds itself (`registrar`, the workspace-root helper, the
 * composer template loader, tool cancellation, and the market catalogues).
 */
type LocalDependency =
  | "registrar"
  | "optionalWorkspaceRoot"
  | "loadComposerTemplatesCached"
  | "cancelSessionTools"
  | "composerCommandService"
  | "searchMcpMarket"
  | "fetchSkillMarketDocument"
  | "searchSkillMarket"
  | "getViewingSessionId"
  | "setViewingSessionId"
  | "invoke"
  | "setTraySessionPreferences"
  | "openPath"
  | "oauth";

export type RegisterIpcDependencies = {
  isQuitting: () => boolean;
  ipcMain: IpcMain;
  getMainWindow: () => BrowserWindow | null;
  getHost: () => HostProcess | null;
  getProjectGroupHost: () => import("../project-group-host").ProjectGroupHost | null;
  getHostAgentTurn: () => import("../host-agent-turn").HostAgentTurn | null;
  traySessions: ReturnType<typeof createTraySessions>;
  taskbarUnreadBadge: ReturnType<typeof createTaskbarUnreadBadge>;
  getSidecar: () => AgentSidecar | null;
  getAgentHostBridge: () => AgentHostBridge | null;
  getNotificationViewingSessionId: () => string | null;
  setNotificationViewingSessionId: (sessionId: string | null) => void;
  /** The session on screen, as the shell reported it (plugin `session:activated`). */
  setActivePluginSession: (
    next: { sessionId: string; projectPath: string | null } | null,
  ) => void;
  /** The shell's answer to a composer suggestion it was offered (ADR 0333). */
  settleComposerSuggestion: (answer: ComposerSuggestionAnswer) => boolean;
  activeUserSubagentDocuments: SessionLaunchRuntime["activeUserSubagentDocuments"];
  disabledBuiltinSubagents: () => Promise<string[]>;
  disabledBuiltinSkills: () => Promise<string[]>;
  /** Host activation plus the inline-visualization switch, for runtime consumers. */
  runtimeDisabledBuiltinSkills: () => Promise<string[]>;
  completionNoticeTurns: Set<string>;
  restartForStorage: () => void;
  mcpOAuth?: McpOAuthManager;
  markLifecycleDialogRendererReady: (window: BrowserWindow) => boolean;
  respondLifecycleDialog: (senderWindowId: number, requestId: unknown, choice: LifecycleDialogChoice) => boolean;
} & (  Omit<AgentIpcDependencies, LocalDependency> &
  Omit<AppIpcDependencies, LocalDependency> &
  Omit<BackgroundTasksIpcDependencies, LocalDependency> &
  Omit<ComposerIpcDependencies, LocalDependency> &
  Omit<DiagnosticsIpcDependencies, LocalDependency> &
  Omit<MarketIpcDependencies, LocalDependency> &
  Omit<McpIpcDependencies, LocalDependency> &
  Omit<NotificationIpcDependencies, LocalDependency> &
  Omit<PluginIpcDependencies, LocalDependency> &
  Omit<PluginUiIpcDependencies, LocalDependency> &
  Omit<ProviderIpcDependencies, LocalDependency> &
  Omit<ScheduledIpcDependencies, LocalDependency> &
  Omit<SessionIpcDependencies, LocalDependency> &
  Omit<SettingsIpcDependencies, LocalDependency> &
  Omit<SkillsIpcDependencies, LocalDependency> &
  Omit<WindowIpcDependencies, LocalDependency> &
  Omit<WorkspaceIpcDependencies, LocalDependency> &
  Omit<WorktreeIpcDependencies, LocalDependency>
);

function wrap<T>(fn: () => Promise<T>): Promise<Result<T>> {
  return fn()
    .then((data) => ok(data))
    .catch((e) => {
      console.error("[IPC handler error]", e);
      const data = typeof e === "object" && e !== null ? (e as { data?: { retriable?: unknown } }).data : undefined;
      return err(
        errorCodeOf(e) || ErrorCodes.INTERNAL,
        e instanceof Error ? e.message : String(e),
        { retriable: data?.retriable === true, details: data },
      );
    });
}

export function registerIpcHandlers(dependencies: RegisterIpcDependencies) {
  const {
    ipcMain,
    getMainWindow,
    getHost,
    getHostAgentTurn,
    getSidecar,
    dataDir,
    logger,
    plugins,
    agentExtensions,
    traySessions,
    taskbarUnreadBadge,
    userMcp,
    mcpOAuth,
    getAppLocale,
    sendToRenderer,
  } = dependencies;

  const ipcHandlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const handle = <TArgs extends unknown[], TResult>(
    channel: string,
    fn: (...args: TArgs) => Promise<TResult>,
  ) => {
    const handler = async (...args: TArgs): Promise<TResult> => {
      const result = await fn(...args);
      traySessions.observeInvoke(channel);
      taskbarUnreadBadge.observeInvoke(channel);
      return result;
    };
    ipcHandlers.set(channel, (...args: unknown[]) => handler(...(args as TArgs)));
    ipcMain.handle(channel, async (_event, ...args) =>
      wrap(() => handler(...(args as TArgs))),
    );
  };
  const handleWithEvent = <TArgs extends unknown[], TResult>(
    channel: string,
    fn: (event: IpcMainInvokeEvent, ...args: TArgs) => Promise<TResult>,
  ) => {
    ipcMain.handle(channel, async (event, ...args) =>
      wrap(() => fn(event, ...(args as TArgs))),
    );
  };
  const assertMainWindowSender = (event: IpcMainInvokeEvent): void => {
    if (event.sender.id !== getMainWindow()?.webContents.id) {
      throw Object.assign(new Error("renderer is not the main window"), {
        errorCode: "PERMISSION_DENIED",
      });
    }
  };

  const optionalWorkspaceRoot = async (): Promise<string | null> => {
    const currentHost = getHost();
    if (!currentHost) return null;
    try {
      const result = (await currentHost.call("workspace.get")) as {
        workspace: { path?: string } | null;
      };
      return result.workspace?.path ?? null;
    } catch {
      return null;
    }
  };

  const registrar: IpcRegistrar = {
    ipcMain,
    handle,
    handleWithEvent,
    assertMainWindowSender,
  };

  const hostAgentTurn = getHostAgentTurn
    ? new Proxy({} as import("../host-agent-turn").HostAgentTurn, {
        get(_target, prop) {
          const target = getHostAgentTurn();
          if (!target) throw new Error("Local Host is unavailable");
          const val = Reflect.get(target, prop);
          return typeof val === "function" ? val.bind(target) : val;
        },
      })
    : undefined;

  const loadComposerTemplatesCached = createComposerTemplateLoader(logger);
  const shared = {
    ...dependencies,
    registrar,
    hostAgentTurn,
    optionalWorkspaceRoot,
    loadComposerTemplatesCached,
    getViewingSessionId: dependencies.getNotificationViewingSessionId,
    setViewingSessionId: dependencies.setNotificationViewingSessionId,
    openPath: (path: string) => shell.openPath(path),
    setTraySessionPreferences: traySessions.setPreferences,
    oauth: mcpOAuth,
    searchMcpMarket,
    searchSkillMarket,
    fetchSkillMarketDocument,
    cancelSessionTools: (sessionId: string, reason?: string) => {
      plugins.cancelSessionTools(sessionId, reason);
      userMcp.cancelSessionCalls(sessionId);
    },
    invoke: async (channel: string, args: readonly unknown[]) => {
      const handler = ipcHandlers.get(channel);
      if (!handler) throw new Error("scheduled prompt handler unavailable");
      return handler(...args);
    },
  };

  registerAppIpc(shared);
  registerStorageIpc({ registrar, getMainWindow, restart: dependencies.restartForStorage });
  registerNotificationIpc(shared);
  registerSessionIpc(shared);
  registerSettingsIpc(shared);
  registerBackgroundTasksIpc(shared);
  registerComputerUseIpc({
    registrar,
    getClient: () => getHostAgentTurn()?.getClient() ?? null,
    onAbort: (sessionId) => clearActiveComputerUseHud(sessionId),
    abortSessionTurn: async (sessionId) => {
      const turn = getHostAgentTurn();
      if (!turn) return { ok: false, aborted: false };
      return turn.abort({ sessionId });
    },
  });
  registerProviderIpc(shared);
  registerWorktreeIpc(shared);
  const composerCommandService = registerComposerIpc({
    ...shared,
    disabledBuiltinSkills: dependencies.runtimeDisabledBuiltinSkills,
  });
  registerWindowIpc(shared);
  registerScheduledIpc(shared);
  registerWorkspaceIpc(shared);
  registerAgentExtensionIpc({
    handle,
    bridge: agentExtensions,
    window: getMainWindow,
    dialogs: dialog,
    getLocale: getAppLocale,
    getNpmPath: () => readNpmPath(dataDir),
    setNpmPath: (path) => writeNpmPath(dataDir, path),
    importRoot: join(dataDir, "plugins", "imported"),
    loadDevPlugin: async (path) => {
      const currentHost = getHost();
      if (!currentHost) throw new Error("host unavailable");
      const loaded = await currentHost.call<{ plugin?: PluginSummary }>("plugins.loadDev", { path });
      await plugins.loadFromPath(path, loaded.plugin?.permissions ?? [], { development: true });
      if (loaded.plugin?.id) plugins.watchDevPlugin(loaded.plugin.id);
      sendToRenderer(IPC.event.pluginChanged, { reason: "importExtension", pluginId: loaded.plugin?.id });
      return loaded;
    },
    runCommand: async (input) => {
      if (hostAgentTurn) return hostAgentTurn.runExtensionCommand(input);
      const currentSidecar = getSidecar();
      if (!currentSidecar) throw new Error("agent sidecar unavailable");
      return currentSidecar.call<{ handled: boolean }>("extensions.command.run", input);
    },
  });
  registerAgentIpc({
    registrar,
    hostAgentTurn,
    getHost,
    getSidecar,
    getAgentHostBridge: dependencies.getAgentHostBridge,
    cancelSessionTools: shared.cancelSessionTools,
    logger,
    agentExtensions,
    persistenceOutbox: dependencies.persistenceOutbox,
    dataDir,
    activeTurns: dependencies.activeTurns,
    completionNoticeTurns: dependencies.completionNoticeTurns,
    recordTurnStart: dependencies.recordTurnStart,
    isTurnDispatchable: dependencies.isTurnDispatchable,
    activeTurnUsages: dependencies.activeTurnUsages,
    approvedExecutionIdsBySession: dependencies.approvedExecutionIdsBySession,
    claimedExecutionSessions: dependencies.claimedExecutionSessions,
    resolveAgentRuntimeLaunch: dependencies.resolveAgentRuntimeLaunch,
    acquireSessionOperation: dependencies.acquireSessionOperation,
    finishTurn: dependencies.finishTurn,
    lockAbortReason: dependencies.lockAbortReason,
    finishApprovedExecution: dependencies.finishApprovedExecution,
    dispatchApprovedPlan: dependencies.dispatchApprovedPlan,
    dispatchExecutionForProposal: dependencies.dispatchExecutionForProposal,
    emitAgentEvent: dependencies.emitAgentEvent,
    setNotificationViewingSessionId: dependencies.setNotificationViewingSessionId,
    optionalWorkspaceRoot,
    composerCommandService,
    loadComposerTemplatesCached,
  });
  registerPluginIpc(shared);
  registerMcpIpc(shared);
  registerSkillsIpc({
    ...shared,
    logger,
  });
  registerPluginUiIpc(shared);
  registerMarketIpc(shared);
  registerDiagnosticsIpc(shared);

  return async (channel: string, args: readonly unknown[] = []) => {
    const handler = ipcHandlers.get(channel);
    if (!handler) {
      throw Object.assign(new Error(`IPC channel is not available to external agents: ${channel}`), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    return handler(...args);
  };
}
