import { app, type BrowserWindow, crashReporter, Menu } from "electron";
import { createScheduledRunner } from "../runtime/scheduled-runner";
import {
  APP_NAME,
  APP_VERSION,
  ErrorCodes,
  IPC,
  type AppMenuCommand,
  type CloseBehavior,
  type KeybindingOverrides,
  type NativeMenuAction,
} from "@loom/shared";
import { installApplicationMenu } from "../application-menu";
import { installGenUiProtocol } from "../gen-ui-protocol";
import { installPluginAssetProtocol } from "../plugin-asset-protocol";
import { installPluginRendererProtocol } from "../plugin-renderer-protocol";
import { registerPluginSchemes } from "../plugin-schemes";
import { applyNetworkProxyFromAppSettings } from "../network-proxy";
import { readCloseBehavior } from "../window-preferences";
import { createAgentHostBridge, type AgentHostBridge } from "../agent-host-bridge";
import {
  createMcpControlController,
  McpControlServer,
  mcpControlRendererEvent,
  type McpControlController,
  type McpControlInvokeInput,
} from "../mcp-control";
import type { ModelsDevCatalog } from "../models-dev-catalog";
import type { HostProcess } from "../host-process";
import type { PythonHostProcess } from "../python-host-process";
import type { Logger } from "../logger";
import type { PluginRuntime } from "../plugin-runtime";
import { runSessionListProbe } from "../session-list-probe";
import {
  ensureCrashDumpsDirectory,
  reportPreviousCrashDumps,
} from "../crash-report";
import { startupProfiler } from "./startup-profiler";

type IpcInvoker = (
  channel: string,
  args?: readonly unknown[],
) => Promise<unknown>;

export type StartupState = {
  applicationBooted: boolean;
  closeBehavior: CloseBehavior;
  agentHostBridge: AgentHostBridge | null;
  desktopControl: McpControlController | null;
  mcpControl: McpControlServer | null;
  scheduledRunner?: { stop(): void } | null;
  bootSettings?: Record<string, unknown> | null;
};

export type StartupDependencies = {
  hasSingleInstanceLock: boolean;
  state: StartupState;
  dataDir: string;
  logger: Logger;
  modelsDevCatalog: ModelsDevCatalog;
  plugins: PluginRuntime;
  /**
   * Shared busy check from `runtime/session-coordination.ts`. The queue must
   * stay held while a turn's announcement is still running, so this cannot be
   * be derived from the startup state alone.
   */
  isSessionBusy: (sessionId: string) => boolean;
  getHost: () => HostProcess | null;
  pythonHost: PythonHostProcess;
  getMainWindow: () => BrowserWindow | null;
  sendToRenderer: (channel: string, payload: unknown) => void;
  applyDevelopmentBranding: () => void;
  createTray: () => void;
  dispatchApplicationMenuCommand: (command: AppMenuCommand) => void;
  dispatchNativeMenuAction: (action: NativeMenuAction) => void;
  prewarmPluginLauncher: () => void;
  registerIpc: () => IpcInvoker;
  bootBackends: () => Promise<void>;
  planUiProbe: { install: () => void };
  applyApplicationMenuSettings: (settings?: {
    language?: unknown;
    theme?: unknown;
    keybindings?: unknown;
    developerMode?: unknown;
    fontScale?: unknown;
  } | null) => void;
  applyDeveloperMode: (settings?: { developerMode?: unknown } | null) => void;
  applyMacosWindowTranslucency: (
    settings?: { macosWindowTranslucency?: unknown } | null,
  ) => void;
  applyPreventScreenSleep: (settings?: { preventScreenSleep?: unknown } | null) => void;
  applyKeepAwakeWhileRunning: (settings?: { keepAwakeWhileRunning?: unknown } | null) => void;
  applyPluginLauncherShortcut: (keybindings?: KeybindingOverrides) => void;
  applyToggleWindowShortcut: (keybindings?: KeybindingOverrides) => void;
  ensureWindow: () => Promise<boolean>;
  waitForMenuRenderer?: (window: BrowserWindow) => Promise<boolean>;
  whenPostBootSettled?: () => Promise<void>;
  isQuitting?: () => boolean;
  bootHostStatus: (bootError: unknown) => unknown;
  flushPendingApplicationMenuCommands: () => void;
  getSidecar?: () => unknown;
  invokeSessionCollaboration?: (input: McpControlInvokeInput) => Promise<unknown>;
  onSessionQueueChange?: () => void;
};

/**
 * Register the Electron-ready boot sequence. The sequence remains deliberately
 * ordered here, while its mutable process resources are supplied by the main
 * composition root through `StartupState` and dependency callbacks.
 */
export function registerApplicationStartup(deps: StartupDependencies): void {
  // Electron only accepts scheme privileges before the app is ready, and this
  // runs from the composition root, before the `whenReady` promise can settle.
  registerPluginSchemes();
  // Crashpad ships with Electron, so the reporter needs no native dependency.
  // Dumps stay local (`uploadToServer: false`) under the installation data
  // directory so a `LOOM_DATA_DIR` profile does not share them. Started
  // before `ready`, so no crash can happen ahead of the handler. A failure
  // here is a warning: it never blocks boot.
  try {
    app.setPath("crashDumps", ensureCrashDumpsDirectory(deps.dataDir));
    crashReporter.start({ uploadToServer: false, productName: APP_NAME });
  } catch (error) {
    deps.logger.app("diagnostics", "warn", "crash reporter failed to start", {
      event: "crashReporterStartFailed",
      data: String(error),
    });
  }


  void app.whenReady().then(async () => {
    const {
      hasSingleInstanceLock,
      state,
      dataDir,
      logger,
      modelsDevCatalog,
      plugins,
      isSessionBusy,
      getHost,
      pythonHost,
      getMainWindow,
      sendToRenderer,
      applyDevelopmentBranding,
      createTray,
      dispatchApplicationMenuCommand,
      dispatchNativeMenuAction,
      prewarmPluginLauncher,
      registerIpc,
      bootBackends,
      planUiProbe,
      applyApplicationMenuSettings,
      applyDeveloperMode,
      applyMacosWindowTranslucency,
      applyPreventScreenSleep,
      applyKeepAwakeWhileRunning,
      applyPluginLauncherShortcut,
      applyToggleWindowShortcut,
      ensureWindow,
      waitForMenuRenderer,
      whenPostBootSettled,
      isQuitting,
      bootHostStatus,
      flushPendingApplicationMenuCommands,
    } = deps;

    // A launch that lost the single-instance lock is already quitting. Never
    // create a window, a tray, or a child process on top of the running app.
    if (!hasSingleInstanceLock) return;
    applyDevelopmentBranding();
    startupProfiler.setIsPackaged(app.isPackaged);
    startupProfiler.mark("main.appWhenReady");
    const emitProfileReport = (report: ReturnType<typeof startupProfiler.snapshot>) => {
      logger.app("lifecycle", "info", "startup timing summary", {
        event: "startup.timing",
        data: report,
      });
      if (process.env.LOOM_STARTUP_PROFILE === "1") {
        console.log("STARTUP_PROFILE", JSON.stringify(report));
      }
      if (process.env.LOOM_STARTUP_PROFILE_QUIT === "1") {
        setTimeout(() => app.quit(), 50);
      }
    };
    startupProfiler.onFinalize(emitProfileReport);
    const endPreBootSetup = startupProfiler.startSpan("main.preBootSetup");

    // A Chromium-process crash from a previous run left a minidump, and nothing
    // else would ever mention it. Report one durable line per new dump set,
    // classified by process type, then advance the marker. Reporting is
    // diagnostics: a failure warns and is dropped rather than holding up the
    // first window.
    reportPreviousCrashDumps({
      dataDir,
      crashDumpsDirectory: app.getPath("crashDumps"),
      logger,
    });

    // Serve declared theme assets before the renderer can ask for one; the
    // scheme itself was reserved in `registerApplicationStartup`.
    installPluginAssetProtocol((pluginId, assetPath) =>
      plugins.resolveThemeAsset(pluginId, assetPath),
    );
    // Serve renderer entry modules the same way — the current load of a
    // plugin that declared `manifest.renderer` and holds `renderer.extension`.
    installPluginRendererProtocol((pluginId, generation, requestPath) =>
      plugins.resolveRendererSource(pluginId, generation, requestPath),
    );
    installGenUiProtocol({ getHost });
    // Load the close-behavior preference before the first window exists: the
    // close handler reads `closeBehavior` synchronously, and a window created
    // while it still held the "ask" default would prompt a user who already
    // chose.
    const storedBehavior = readCloseBehavior(dataDir);
    if (storedBehavior) state.closeBehavior = storedBehavior;
    createTray();
    app.setAboutPanelOptions({
      applicationName: APP_NAME,
      applicationVersion: APP_VERSION,
      version: APP_VERSION,
    });
    installApplicationMenu({
      locale: app.getLocale(),
      dispatch: dispatchApplicationMenuCommand,
      dispatchNative: dispatchNativeMenuAction,
    });
    const invokeIpc = registerIpc();
    state.agentHostBridge = createAgentHostBridge({
      invoke: invokeIpc,
      channels: IPC.invoke,
      getHost,
      isSessionBusy,
      onQueueChange: (event) => {
        sendToRenderer(IPC.event.agentQueueChanged, event);
        deps.onSessionQueueChange?.();
      },
      log: (level, message, data) => logger.app("runtime", level, message, { data }),
    });
    const control = createMcpControlController({
      invoke: invokeIpc,
      channels: IPC.invoke,
      invokeSessionCollaboration: deps.invokeSessionCollaboration,
      onOperationComplete: async (operation, result, args, source) => {
        const event = mcpControlRendererEvent(operation, result, args, source);
        if (event) sendToRenderer(IPC.event.sessionsChanged, event);
      },
    });
    state.desktopControl = control;
    plugins.setServices({ desktopControl: control });
    endPreBootSetup();
    let bootError: unknown = null;
    try {
      await startupProfiler.span("main.bootBackends", () => bootBackends());
    } catch (error) {
      bootError = error;
      logger.app("runtime", "error", "backend boot failed", {
        code: ErrorCodes.HOST_UNAVAILABLE,
        data: String(error),
      });
    }
    if (!bootError) planUiProbe.install();
    const scheduledRunner = createScheduledRunner({
      getHost,
      execute: (id) => invokeIpc(IPC.invoke.scheduledExecute, [id, true]),
      report: (error) => logger.app("runtime", "warn", "scheduled task dispatch failed", { data: String(error) }),
    });
    state.scheduledRunner = scheduledRunner;
    scheduledRunner.start();
    if (!bootError && state.agentHostBridge) {
      // Restore the persisted turn queue now that the Python Host answers. Restored
      // entries stay held until a controller attaches (D375).
      state.agentHostBridge.agentHost.start().catch((error) => {
        logger.app("runtime", "warn", "agent host queue restore failed", {
          data: String(error),
        });
      });
    }
    const endApplyBootSettings = startupProfiler.startSpan("main.applyBootSettings");
    const host = getHost();
    if (host) {
      try {
        const preloaded = state.bootSettings;
        state.bootSettings = null;
        const stored = (preloaded ?? (await host.call("settings.get"))) as {
          language?: unknown;
          theme?: unknown;
          keybindings?: unknown;
          developerMode?: unknown;
          fontScale?: unknown;
          macosWindowTranslucency?: unknown;
          preventScreenSleep?: unknown;
          keepAwakeWhileRunning?: unknown;
        } | null;
        applyApplicationMenuSettings(stored);
        applyDeveloperMode(stored);
        applyMacosWindowTranslucency(stored);
        applyPreventScreenSleep(stored);
        applyKeepAwakeWhileRunning(stored);
        if (!preloaded) {
          await applyNetworkProxyFromAppSettings(stored);
        }
      } catch {
        // Keep the OS-locale menu until settings can be read again, while
        // retaining the historical default launcher fallback for this failure.
        applyPluginLauncherShortcut();
        applyToggleWindowShortcut();
      }
    } else {
      // If the backend never started, retain the default focused/global path.
      applyPluginLauncherShortcut();
      applyToggleWindowShortcut();
    }
    endApplyBootSettings();
    const endEnsureWindow = startupProfiler.startSpan("main.ensureWindow");
    await ensureWindow();
    endEnsureWindow();
    if (process.env.LOOM_MCP_CONTROL === "1") {
      try {
        state.mcpControl = new McpControlServer({
          dataDir,
          invoke: invokeIpc,
          channels: IPC.invoke,
          version: APP_VERSION,
          port: process.env.LOOM_MCP_PORT
            ? Number(process.env.LOOM_MCP_PORT)
            : undefined,
          controller: state.desktopControl ?? undefined,
          log: (level, message, data) => logger.app("runtime", level, message, { data }),
        });
        await state.mcpControl.start();
      } catch (error) {
        logger.app("runtime", "warn", "MCP control server failed to start", {
          data: String(error),
        });
        state.mcpControl = null;
      }
    }
    // createWindow awaits the initial load (loadFile resolves on
    // did-finish-load), so push the boot outcome as soon as the renderer
    // signals readiness — with a 300ms backstop so a failed bootstrap still
    // receives the status banner promptly.
    const mainWin = getMainWindow();
    const hostStatusFallback = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 300);
      timer.unref?.();
    });
    const hostStatusGate =
      mainWin && !mainWin.isDestroyed() && waitForMenuRenderer
        ? Promise.race([waitForMenuRenderer(mainWin).then(() => undefined), hostStatusFallback])
        : hostStatusFallback;
    void hostStatusGate.then(() => {
      startupProfiler.mark("main.hostStatusPush");
      sendToRenderer(IPC.event.hostStatus, bootHostStatus(bootError));
      state.applicationBooted = true;
      flushPendingApplicationMenuCommands();
      if (isQuitting?.()) return;
      // Defer background warm-ups (5.6MB model catalog parse + hidden launcher
      // BrowserWindow) until the main shell is up so they never contend with
      // first paint or host boot.
      const deferWarmupTimer = setTimeout(() => {
        if (isQuitting?.()) return;
        const endModelsDevCatalog = startupProfiler.startSpan("main.modelsDevCatalog");
        void modelsDevCatalog.ensureLoaded().then(
          (loaded) => {
            endModelsDevCatalog({ loaded });
          },
          () => {
            endModelsDevCatalog({ failed: true });
          },
        );
        prewarmPluginLauncher();
      }, 250);
      deferWarmupTimer.unref?.();
    });

    // Fallback finalization in case the renderer splash never completes
    // (e.g., headless boot error or early exit).
    const profileFallbackTimer = setTimeout(() => {
      if (!startupProfiler.isFinalized()) {
        startupProfiler.finalize();
      }
    }, 15_000);
    profileFallbackTimer.unref?.();

    // Headless boot probe for automated e2e (scripts/e2e-electron-boot.mjs):
    // verifies the preload bridge, IPC round-trips, and Ctrl+R guard, then quits.
    if (process.env.LOOM_BOOT_PROBE === "1") {
      setTimeout(() => {
        void (async () => {
          try {
            await whenPostBootSettled?.();
            const window = getMainWindow();
            const probe = await window!.webContents.executeJavaScript(
              `(async () => {
               const api = window.loom;
               if (!api || typeof api.invoke !== "function") {
                 return { ok: false, reason: "preload api missing" };
               }
               const version = await api.invoke(api.channels.invoke.appGetVersion);
               const windowState =
                 api.platform === "darwin"
                   ? null
                   : await api.invoke(api.channels.invoke.windowControl, {
                       action: "getState",
                     });
               // Project removal channel: a path that cannot have a durable row
               // still has to survive preload -> main -> Python Host and come back
               // as the documented idempotent no-op.
               const projectRemove = await api.invoke(
                 api.channels.invoke.projectRemove,
                 { path: "loom-boot-probe-unknown-project" },
               );
               return {
                 ok: version?.ok === true,
                 version: version?.data?.version,
                 hostProtocol: version?.data?.hostProtocolVersion,
                 platform: api.platform,
                 maximized: windowState?.data?.maximized ?? null,
                 projectRemove: {
                   ok: projectRemove?.ok === true,
                   removed: projectRemove?.data?.removed ?? null,
                   sessionsRemoved: projectRemove?.data?.sessionsRemoved ?? null,
                 },
               };
             })()`,
            );
            let ctrlRPrevented = false;
            const observeCtrlR = (
              event: Electron.Event,
              input: Electron.Input,
            ) => {
              if (
                input.type === "keyDown" &&
                input.code === "KeyR" &&
                input.control &&
                !input.meta &&
                !input.alt &&
                !input.shift
              ) {
                ctrlRPrevented = event.defaultPrevented;
              }
            };
            window!.webContents.on("before-input-event", observeCtrlR);
            try {
              window!.webContents.sendInputEvent({
                type: "keyDown",
                keyCode: "R",
                modifiers: ["control"],
              });
              window!.webContents.sendInputEvent({
                type: "keyUp",
                keyCode: "R",
                modifiers: ["control"],
              });
              await new Promise((resolve) => setTimeout(resolve, 100));
            } finally {
              window!.webContents.removeListener(
                "before-input-event",
                observeCtrlR,
              );
            }
            probe.ctrlRBlocked = ctrlRPrevented;
            probe.appName = app.getName();
            probe.menuCount = Menu.getApplicationMenu()?.items.length ?? 0;
            if (!host || !window) throw new Error("session-list probe requires a healthy desktop");
            probe.sessionList = await runSessionListProbe({
              dataDir,
              host,
              window,
              catalog: modelsDevCatalog,
            });
            console.log("BOOT_PROBE", JSON.stringify(probe));
          } catch (error) {
            console.log(
              "BOOT_PROBE",
              JSON.stringify({ ok: false, reason: String(error) }),
            );
          } finally {
            app.quit();
          }
        })();
      }, 800);
    }
    // Supervision probe (scripts/e2e-supervision.mjs): kill our Python Host,
    // then assert the supervisor brings a fresh one back that answers RPCs.
    if (process.env.LOOM_SUPERVISION_PROBE === "1") {
      setTimeout(() => {
        logger.app("runtime", "info", "supervision probe: killing Python Host");
        pythonHost.killForSupervisionProbe();
      }, 1500);
      const startedAt = Date.now();
      const poll = setInterval(() => {
        void (async () => {
          if (Date.now() - startedAt > 30_000) {
            clearInterval(poll);
            console.log(
              "SUPERVISION_PROBE",
              JSON.stringify({ ok: false, reason: "timeout" }),
            );
            app.quit();
            return;
          }
          const currentHost = getHost();
          if (!currentHost || currentHost === host) return;
          try {
            const health = await currentHost.call<{ ok: boolean }>("app.health");
            clearInterval(poll);
            console.log(
              "SUPERVISION_PROBE",
              JSON.stringify({ ok: health.ok === true, restarted: true }),
            );
            app.quit();
          } catch {
            // restart still settling; keep polling
          }
        })();
      }, 500);
    }
  });
}
