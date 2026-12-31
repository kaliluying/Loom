import { type AgentEventEnvelope, type AppSettings, type ComputerUseActivityEvent, ErrorCodes, IPC, type PlanExecutionFinishStatus, type Risk } from "@loom/shared";
import { app } from "electron";
import type { AgentExtensionBridge } from "../agent-extensions";
import { startupProfiler } from "../bootstrap/startup-profiler";
import type { BrowserHost } from "../browser-host";
import { ComputerUseHudController, setActiveComputerUseHud } from "../computer-use-hud";
import { HostAgentTurn } from "../host-agent-turn";
import type { HostProcess } from "../host-process";
import { LocalHostBridge } from "../local-host-bridge";
import type { LocalHostProcess } from "../local-host-process";
import type { Logger } from "../logger";
import type { VendorOAuth } from "../oauth";
import type { PersistenceOutbox } from "../persistence-outbox";
import type { PluginRuntime } from "../plugin-runtime";
import { initializeProjectGroups } from "../project-group-host";
import type { UserMcpRuntime } from "../user-mcp";
import type { RuntimeState } from "./context";
import { createTrustedExtensionBridge } from "./extension-bridge";
import type { ActiveToolCall, FinishTurn } from "./plans";
import type { SessionLaunchRuntime } from "./session-launch";

export type HostRuntimeDependencies = {
  runtimeState: RuntimeState;
  dataDir: string;
  logger: Logger;
  persistenceOutbox: PersistenceOutbox;
  activeToolCalls: Map<string, ActiveToolCall>;
  activeToolCallKey: (sessionId: string, toolCallId: string) => string;
  sessionProjects: Map<string, string | null>;
  plugins: PluginRuntime;
  userMcp: UserMcpRuntime;
  pluginActiveInProject: (pluginId: string, projectPath: string | null | undefined) => boolean;
  agentExtensions: AgentExtensionBridge;
  vendorOAuth: VendorOAuth;
  sendToRenderer: (channel: string, payload: unknown) => void;
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
  recordTurnStart: (sessionId: string, turnId: string) => void;
  togglePluginLauncher: () => Promise<void>;
  finishTurn: FinishTurn;
  finishApprovedExecution: (
    executionId: string,
    status: PlanExecutionFinishStatus,
    errorCode?: string,
  ) => Promise<void>;
  /**
   * Last synchronous gate before a plugin side effect. A turn that was cancelled
   * or started finalizing while this handler awaited the session read must not
   * dispatch.
   */
  isTurnDispatchable: (sessionId: string, turnId: string | null | undefined) => boolean;
  /** Identity of the turn a host crash interrupted, captured before teardown. */
  activeTurns: Map<string, string>;
  approvedExecutionIdsBySession: Map<string, string>;
  claimedExecutionSessions: Map<string, string>;
  superviseRestart: (kind: "host" | "sidecar") => Promise<void>;
  isQuitting: () => boolean;
  ensureSystemProxyRelay: () => Promise<string>;
  localHost: LocalHostProcess;
  browserHost?: BrowserHost;
  resolveAgentRuntimeLaunch?: SessionLaunchRuntime["resolveAgentRuntimeLaunch"];
};

export function createHostRuntime({
  runtimeState,
  dataDir,
  logger,
  persistenceOutbox,
  activeToolCalls,
  activeToolCallKey,
  sessionProjects,
  plugins,
  userMcp,
  pluginActiveInProject,
  agentExtensions,
  vendorOAuth,
  sendToRenderer,
  emitAgentEvent,
  recordTurnStart,
  togglePluginLauncher,
  finishTurn,
  isTurnDispatchable,
  finishApprovedExecution,
  activeTurns,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  superviseRestart,
  isQuitting,
  ensureSystemProxyRelay,
  localHost,
  browserHost,
  resolveAgentRuntimeLaunch,
}: HostRuntimeDependencies): {
  wireHost: (host: HostProcess) => void;
  startHost: () => Promise<void>;
} {
  const extensionBridge = createTrustedExtensionBridge({ runtimeState, agentExtensions, plugins });
  const computerUseHud = new ComputerUseHudController({
    onAbort: async (sessionId) => {
      const turn = runtimeState.hostAgentTurn;
      const client = turn?.getClient();
      if (client) {
        await client.executeDesktopRpc("computerUse.abortActive", { sessionId }).catch(() => {});
      }
      if (turn) {
        await turn.abort({ sessionId }).catch(() => {});
      }
      sendToRenderer(IPC.event.computerUseActivity, {
        active: false,
        sessionId,
        aborted: true,
      } satisfies ComputerUseActivityEvent);
    },
    logger: (level, message, data) => logger.app("runtime", level, message, { data }),
  });
  runtimeState.computerUseHud = computerUseHud;
  setActiveComputerUseHud(computerUseHud);
  app.once("will-quit", () => computerUseHud.dispose());
  const wireHost = (h: HostProcess) => {
  h.onNotification((method, params) => {
    // Notifications from a previous host generation must never reach the
    // current plugin/renderer bridge after a restart.
    if (runtimeState.host !== h) return;
    // An install reports itself, so the dialog that shows it can follow the
    // phases, the mirror being tried and the bytes that have arrived. Nothing
    // here decides anything: the request's own answer is still the outcome.
    if (method === "plugin.installProgress") {
      sendToRenderer(IPC.event.pluginInstallProgress, params);
      return;
    }
    if (method === "backgroundTasks.changed") {
      // Fan-out only: the renderer re-lists on the event and renders the
      // running-tasks bar above the composer. No main-process decisions.
      sendToRenderer(IPC.event.backgroundTasksChanged, params);
      return;
    }
    if (method === IPC.event.computerUseActivity || method === "computerUse.activity") {
      if (params && typeof params === "object") {
        const event = params as ComputerUseActivityEvent;
        const hudActive = computerUseHud.handleActivity(event);
        sendToRenderer(IPC.event.computerUseActivity, hudActive ? { ...event, hudActive: true } : event);
      }
      return;
    }
    if (method === "permissions.request") {
      const permission = params as {
        requestId: string;
        sessionId: string;
        toolCallId: string;
        toolName: string;
        argsPreview: string;
        risk: Risk;
        reason: string;
      };
      // A delegate's call is already in `activeToolCalls` by the time the host
      // asks: the sidecar forwards `tool_start` before it executes the tool.
      // Without this the dialog would attribute a delegate's write to the main
      // agent, which is the one thing the user must not be confused about.
      const asking = activeToolCalls.get(
        activeToolCallKey(
          permission.sessionId,
          permission.toolCallId,
        ),
      );
      logger.app("permission", "info", "permission requested", {
        requestId: permission.requestId,
        sessionId: permission.sessionId,
        turnId: asking?.turnId,
        toolCallId: permission.toolCallId,
        parentToolCallId: asking?.parentToolCallId,
        agentName: asking?.agentName,
        data: {
          toolName: permission.toolName,
          risk: permission.risk,
          reason: permission.reason,
        },
      });
      const envelope: AgentEventEnvelope = {
        sessionId: permission.sessionId,
        ts: Date.now(),
        event: {
          type: "tool_permission_request",
          request: {
            requestId: permission.requestId,
            sessionId: permission.sessionId,
            toolCallId: permission.toolCallId,
            toolName: permission.toolName,
            argsPreview: permission.argsPreview,
            risk: permission.risk,
            reason: permission.reason,
            ...(asking?.agentName ? { agentName: asking.agentName } : {}),
            ...(asking?.parentToolCallId
              ? { parentToolCallId: asking.parentToolCallId }
              : {}),
            ...(asking?.nestedParentToolCallId
              ? { nestedParentToolCallId: asking.nestedParentToolCallId }
              : {}),
          },
        },
      };
      emitAgentEvent(envelope);
    } else if (method === "plugins.execute") {
      void (async () => {
        const q = params as {
          executionId: string;
          sessionId?: string;
          /**
           * Runtime turn identity of the tool call, forwarded unchanged from the
           * host so a plugin receives the same identity `session:turnEnded`
           * carries. Absent for callers that predate turn tracking.
           */
          turnId?: string;
          toolCallId?: string;
          toolName: string;
          args: unknown;
          mode?: string;
        };
        const projectPath = q.sessionId
          ? (sessionProjects.get(q.sessionId) ?? null)
          : null;
        const tool = plugins.getTools().find((t) => t.fullName === q.toolName);
        let payload: Record<string, unknown>;
        if (q.toolName.startsWith("mcp_")) {
          try {
            const result = await userMcp.callTool(q.toolName, q.args, projectPath, q.sessionId);
            payload = { executionId: q.executionId, ok: true, content: result ?? null };
          } catch (e) {
            payload = {
              executionId: q.executionId,
              ok: false,
              errorCode:
                (e as { code?: string; errorCode?: string })?.code === "TOOL_ABORTED"
                  ? "TOOL_ABORTED"
                  : (e as { errorCode?: string })?.errorCode ?? "TOOL_FAILED",
              content: { error: e instanceof Error ? e.message : String(e) },
            };
          }
        } else if (!tool) {
          payload = {
            executionId: q.executionId,
            ok: false,
            errorCode: "TOOL_NOT_FOUND",
            content: { error: `plugin tool not loaded: ${q.toolName}` },
          };
        } else if (!pluginActiveInProject(tool.pluginId, projectPath)) {
          // The catalog already hid it, but a session assembled before the
          // scope changed can still ask.
          payload = {
            executionId: q.executionId,
            ok: false,
            errorCode: "TOOL_NOT_FOUND",
            content: {
              error: `plugin tool ${q.toolName} is not enabled for this project`,
            },
          };
        } else {
          try {
            let modelKey: string | undefined;
            let thinkingLevel: string | undefined;
            // The Host sends the session mode; fall back to a session.get
            // call when it is missing (legacy callers). The plugin-runtime
            // uses the mode to enforce plan-safe action restrictions
            // (ADR 0211).
            let sessionMode: "agent" | "plan" | "goal" | undefined;
            const normalizedMode = typeof q.mode === "string" ? q.mode : undefined;
            if (normalizedMode === "agent" || normalizedMode === "plan" || normalizedMode === "goal") {
              sessionMode = normalizedMode;
            } else if (q.sessionId && runtimeState.host) {
              try {
                const detail = await runtimeState.host.call<{
                  session?: {
                    mode?: string;
                    providerId?: string;
                    modelId?: string;
                    thinkingLevel?: string;
                  };
                }>("session.get", { id: q.sessionId });
                const session = detail?.session;
                if (session?.mode === "agent" || session?.mode === "plan" || session?.mode === "goal") {
                  sessionMode = session.mode;
                }
                if (session?.providerId && session?.modelId) {
                  modelKey = `${session.providerId}/${session.modelId}`;
                }
                thinkingLevel = session?.thinkingLevel;
              } catch {
                // Executor identity is best-effort; the tool can still run.
              }
            }
            // Last synchronous gate before dispatch: a turn that was cancelled or
            // began finalizing while the session read above was awaited must not
            // start a plugin side effect. No await may sit between this check and
            // the dispatch, and the rejection is answered on the original
            // execution id rather than dropped.
            //
            // The gate is closed rather than best-effort: a payload that names no
            // turn cannot be attributed to one this process knows about, so it is
            // indistinguishable from a call belonging to a turn that already ended
            // (its cancel lock may be gone, its `session:turnEnded` already sent)
            // and any resource it started could never be related to that event.
            // The runtime always stamps both halves of the identity on
            // `tools.execute`, so a call without one is not a supported shape; a
            // standalone caller that ever needs the channel must be distinguished
            // by an explicit origin instead of by an absent identity.
            if (!isTurnDispatchable(q.sessionId ?? "", q.turnId)) {
              payload = {
                executionId: q.executionId,
                ok: false,
                errorCode: "TOOL_TURN_CANCELLED",
                content: {
                  error: `turn ${q.turnId ?? "(none)"} is no longer dispatchable`,
                },
              };
            } else {
              const result = await tool.execute(q.args, {
                sessionId: q.sessionId,
                turnId: q.turnId,
                mode: sessionMode,
                modelKey,
                thinkingLevel,
              });
              payload = {
                executionId: q.executionId,
                ok: true,
                content: result ?? null,
              };
            }
          } catch (e) {
            const code =
              e && typeof e === "object" && "code" in e && typeof e.code === "string"
                ? e.code
                : "TOOL_FAILED";
            payload = {
              executionId: q.executionId,
              ok: false,
              errorCode: code === "PERMISSION_DENIED" || code === "TOOL_ABORTED" ? code : "TOOL_FAILED",
              content: { error: e instanceof Error ? e.message : String(e) },
            };
          }
        }
        logger.app("plugin", "info", "plugin tool executed", {
          toolCallId: q.toolCallId,
          pluginId: tool?.pluginId,
          data: { toolName: q.toolName, ok: payload.ok === true },
        });
        try {
          await h.call("plugins.resolveExecution", payload);
        } catch (e) {
          logger.app("plugin", "warn", "plugin execution resolve failed", {
            data: String(e),
          });
        }
        for (const toast of plugins.drainToasts()) {
          sendToRenderer(IPC.event.toast, { message: toast });
        }
      })();
    } else if (
      method === "keyboard.shortcut" &&
      process.platform === "win32" &&
      (params as { binding?: unknown })?.binding === "Alt+Space"
    ) {
      void togglePluginLauncher().catch((error) =>
        logger.app("diagnostics", "error", "Windows global shortcut failed", {
          data: String(error),
        }),
      );
    } else if (method === "plans.changed") {
      sendToRenderer(IPC.event.plansChanged, params);
    } else if (method === "todos.changed") {
      sendToRenderer(IPC.event.todosChanged, params);
    }
  });
  h.onExit(({ code, signal, intentional }) => {
    if (runtimeState.host !== h) return;
    logger.flushChild("host");
    runtimeState.host = null;
    if (intentional || isQuitting()) return;
    for (const [executionId, sessionId] of claimedExecutionSessions) {
      if (approvedExecutionIdsBySession.get(sessionId) === executionId) {
        // Captured before the teardown awaits: the turn this interrupted is the
        // one running now, and it must not be inferred later.
        const interruptedTurnId = activeTurns.get(sessionId);
        if (interruptedTurnId) {
          void finishTurn(sessionId, "aborted", "PLAN_EXECUTION_INTERRUPTED", {
            turnId: interruptedTurnId,
          }).catch((error: unknown) => {
            // Nothing above can await this: the host is already gone. Log it
            // rather than let the rejection surface as an unhandled one.
            logger.app("runtime", "warn", "turn finalization failed after host exit", {
              sessionId,
              data: String(error),
            });
          });
        }
      }
      void finishApprovedExecution(
        executionId,
        "interrupted",
        "PLAN_EXECUTION_INTERRUPTED",
      );
    }
    logger.app("runtime", "error", "Local Host exited unexpectedly", {
      code: ErrorCodes.HOST_UNAVAILABLE,
      data: { exitCode: code, signal },
    });
    sendToRenderer(IPC.event.hostStatus, {
      ok: false,
      component: "host",
      restarting: true,
    });
    void superviseRestart("host");
  });
  };
  // The durable turn identity the Local Host turn owns, kept in the one map
  // the rest of the main process reads.
  const onLocalTurnStarted = (sessionId: string, turnId: string): void => {
    activeTurns.set(sessionId, turnId);
    recordTurnStart(sessionId, turnId);
  };
  const onLocalTurnEnded = (sessionId: string, turnId: string): void => {
    if (activeTurns.get(sessionId) === turnId) activeTurns.delete(sessionId);
  };
  const startHost = async (): Promise<void> => {
    try {
      const hostClient = await localHost.start();
      const bridge = new LocalHostBridge(dataDir, hostClient, localHost, (message, providerId) =>
        logger.app("runtime", "warn", message, { data: providerId }),
      );
      // Launch parameters describe a session's runtime. A turn builds them at
      // prompt time; an out-of-turn command runtime reuses the same source.
      const launchFor = async (sessionId: string) => {
        if (!resolveAgentRuntimeLaunch) return null;
        const sessionRes = await bridge
          .call<{ session?: Parameters<SessionLaunchRuntime["resolveAgentRuntimeLaunch"]>[1] }>("session.get", { id: sessionId })
          .catch(() => null);
        const settings = await bridge
          .call<Partial<AppSettings>>("settings.get")
          .catch((): Partial<AppSettings> => ({}));
        return await resolveAgentRuntimeLaunch(sessionId, sessionRes?.session ?? {}, settings);
      };
      wireHost(bridge as unknown as HostProcess);
      runtimeState.host = bridge as unknown as HostProcess;
      try {
        await startupProfiler.span("host.projectGroups", () =>
          initializeProjectGroups(localHost, runtimeState),
        );
        logger.app("runtime", "info", "project groups initialized on Local Host");
      } catch (error) {
        logger.app("runtime", "error", "Local Host project group initialization failed", { data: String(error) });
      }
      // A restarted host must not leave the previous turn route listening.
      await runtimeState.hostAgentTurn?.dispose().catch(() => {});
      // Agent prompts run this turn route: it admits the turn in the Local
      // Host and executes tools through the host-linked permission gate. The
      // generic sidecar host link has no `tools.execute`, so leaving this unset
      // fails every built-in tool with CAPABILITY_UNAVAILABLE.
      runtimeState.hostAgentTurn = new HostAgentTurn({
        client: hostClient,
        provider: {},
        browserHost,
        userMcp,
        pluginRuntime: plugins,
        pluginActiveInProject,
        extensionBridge,
        vendorOAuth,
        emit: emitAgentEvent,
        onTurnStarted: onLocalTurnStarted,
        onTurnEnded: onLocalTurnEnded,
        onStderr: (text) => logger.child("host", `[local-host] ${text}`),
        resolveSessionSettings: async (sessionId) => {
          if (!resolveAgentRuntimeLaunch) return {};
          const launch = await launchFor(sessionId);
          return (launch?.sidecarParams?.provider as Record<string, unknown>) ?? {};
        },
        sessionLaunchParams: async (sessionId) => {
          if (!resolveAgentRuntimeLaunch) return null;
          const launch = await launchFor(sessionId);
          return (launch?.sidecarParams as Record<string, unknown>) ?? null;
        },
      });
      logger.app("runtime", "info", "Local Host initialized as the only local host", { data: { generation: bridge.generation } });
      await startupProfiler.span("host.outboxFlush", () =>
        persistenceOutbox.flush(() => runtimeState.host),
      );
    } catch (error) {
      runtimeState.host = null;
      logger.flushChild("host");
      await localHost.dispose().catch(() => {});
      throw error;
    }
  };
  return { wireHost, startHost };
}
