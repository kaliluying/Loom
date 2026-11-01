import assert from "node:assert/strict";
import { register, registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "electron") return { url: "test:electron", shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "test:electron") return {
      format: "module", shortCircuit: true,
      source: `import { EventEmitter } from "node:events";
        export const app = new EventEmitter();
        app.quit = () => {};
        export const globalShortcut = { unregister() {} };
        export const shell = { openPath: async () => {}, openExternal: async () => {} };
        export const dialog = { showOpenDialog: async () => ({}) };
        export const BrowserWindow = class { isDestroyed() { return false; } };
        export const ipcMain = { handle() {}, on() {}, removeHandler() {} };`,
    };
    return next(url, context);
  },
});
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { isPythonHostEnabled } = await import("../electron/main/host-selection.ts");
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { registerSessionIpc } = await import("../electron/main/ipc/session-ipc.ts");
const { registerScheduledIpc } = await import("../electron/main/ipc/scheduled-ipc.ts");
const { registerShutdownHandlers } = await import("../electron/main/bootstrap/shutdown.ts");
const { IPC } = await import("@pi-desktop/shared");

test("isPythonHostEnabled defaults to true on macOS, respects opt-out, and keeps non-darwin opt-in", () => {
  // macOS default is true
  assert.equal(isPythonHostEnabled("darwin", {}, []), true, "macOS must default to Python Host");

  // macOS explicit opt-out via env or argv
  assert.equal(isPythonHostEnabled("darwin", { PI_DESKTOP_PYTHON_HOST_OPT_OUT: "1" }, []), false);
  assert.equal(isPythonHostEnabled("darwin", { PI_PYTHON_HOST_OPT_OUT: "1" }, []), false);
  assert.equal(isPythonHostEnabled("darwin", {}, ["--disable-python-host"]), false);

  // Linux default is true (Ticket 36 cutover)
  assert.equal(isPythonHostEnabled("linux", {}, []), true);
  assert.equal(isPythonHostEnabled("linux", { PI_DESKTOP_PYTHON_HOST_OPT_IN: "1" }, []), true);
  assert.equal(isPythonHostEnabled("linux", { PI_DESKTOP_PYTHON_HOST_OPT_OUT: "1" }, []), false);

  // Windows default is false (opt-in until ticket 37 cutover)
  assert.equal(isPythonHostEnabled("win32", {}, []), false);
  assert.equal(isPythonHostEnabled("win32", { PI_DESKTOP_PYTHON_HOST_OPT_IN: "1" }, []), true);
  assert.equal(isPythonHostEnabled("win32", {}, ["--opt-in-python-host"]), true);
});

test("macOS default desktop routes agent, session, and scheduled IPC to PythonReadTurn", async () => {
  const handlers = new Map();
  const registrar = {
    handle: (channel, handler) => handlers.set(channel, handler),
  };

  const pythonCalls = [];
  const mockPythonReadTurn = {
    plansPending: async (sessionId) => {
      pythonCalls.push({ method: "plansPending", sessionId });
      return { proposals: [{ id: "mac-plan-1", sessionId }] };
    },
    plansResolve: async (resolution) => {
      pythonCalls.push({ method: "plansResolve", resolution });
      return { ok: true, planId: resolution.proposalId };
    },
    listSessions: async () => {
      pythonCalls.push({ method: "listSessions" });
      return { sessions: [{ id: "mac-session-default" }] };
    },
    createSession: async (input) => {
      pythonCalls.push({ method: "createSession", input });
      return { session: { id: "mac-created-session", projectPath: input.projectPath } };
    },
    listScheduled: async () => {
      pythonCalls.push({ method: "listScheduled" });
      return { tasks: [{ id: "mac-sched-task" }] };
    },
    createScheduled: async (input) => {
      pythonCalls.push({ method: "createScheduled", input });
      return { task: { id: "mac-created-task", prompt: input.prompt } };
    },
    runScheduled: async (id) => {
      pythonCalls.push({ method: "runScheduled", id });
      return { sessionId: "mac-sess-sched", runId: "mac-run-1" };
    },
  };

  const isDefaultMac = isPythonHostEnabled("darwin", {}, []);
  assert.equal(isDefaultMac, true);

  registerAgentIpc({
    registrar,
    pythonReadTurn: isDefaultMac ? mockPythonReadTurn : undefined,
    getHost: () => null,
    getSidecar: () => null,
    getAgentHostBridge: () => null,
    getBackendRouter: () => null,
    activeTurns: new Map(),
    dataDir: "/tmp",
    mcpOAuth: {},
    desktopServices: {},
    agentService: {},
    userMcp: {},
    systemProxy: {},
    plugins: {},
    providerRegistry: {},
    sessionProjects: { get: () => null },
    logger: { app: () => {}, child: () => ({ app: () => {} }) },
    sendToRenderer: () => {},
  });

  registerSessionIpc({
    registrar,
    pythonReadTurn: isDefaultMac ? mockPythonReadTurn : undefined,
    getHost: () => null,
    getSidecar: () => null,
    dataDir: "/tmp",
    activeTurns: new Map(),
    sessionProjects: { get: () => null, set: () => {}, delete: () => {} },
    persistenceOutbox: {},
    logger: { app: () => {} },
    plugins: {},
    sessionCapabilityContext: () => ({}),
    enrichSession: (s) => s,
    acquireSessionOperation: async () => ({ release: () => {} }),
    beginTranscriptRewrite: () => ({ commit: () => {}, rollback: () => [] }),
    forgetTranscriptRewriteHistory: () => {},
    stripWinLongPrefix: (p) => p,
  });

  const scheduledRunsBySession = new Map();
  registerScheduledIpc({
    registrar,
    pythonReadTurn: isDefaultMac ? mockPythonReadTurn : undefined,
    getHost: () => null,
    scheduledRunsBySession,
    invoke: async () => {},
    isQuitting: () => false,
  });

  // Verify plans pending
  const plans = await handlers.get(IPC.invoke.plansPending)({}, { sessionId: "sess-mac" });
  assert.equal(plans.proposals[0].id, "mac-plan-1");

  // Verify session list & create
  const sessions = await handlers.get(IPC.invoke.sessionList)({}, {});
  assert.equal(sessions.sessions[0].id, "mac-session-default");
  const created = await handlers.get(IPC.invoke.sessionCreate)({}, { projectPath: "/repo" });
  assert.equal(created.session.id, "mac-created-session");

  // Verify scheduled list & run
  const schedList = await handlers.get(IPC.invoke.scheduledList)({}, {});
  assert.equal(schedList.tasks[0].id, "mac-sched-task");
  const schedRun = await handlers.get(IPC.invoke.scheduledRun)({}, "mac-sched-task");
  assert.equal(schedRun.runId, "mac-run-1");

  assert.equal(pythonCalls.length, 5);
});

test("macOS shutdown cleans up PythonReadTurn and PythonHost safely", async () => {
  let pythonReadTurnDisposed = false;
  let pythonHostDisposed = false;

  const state = {
    shutdownComplete: false,
    shutdownPromise: null,
    quitting: false,
    quitConfirmed: true,
    closeBehavior: "quit",
    tray: null,
    pluginLauncherAccelerator: null,
    toggleWindowAccelerator: null,
  };

  const dispose = () => undefined;
  registerShutdownHandlers({
    hasSingleInstanceLock: true,
    state,
    getHost: () => ({ dispose: async () => {} }),
    getPythonHost: () => ({ dispose: async () => { pythonHostDisposed = true; } }),
    getPythonReadTurn: () => ({ dispose: async () => { pythonReadTurnDisposed = true; } }),
    getSidecar: () => null,
    getMcpControl: () => null,
    activeTurns: new Map(),
    persistenceOutbox: { flush: async () => {} },
    inflightCheckpointer: { flushAll: async () => {}, dispose },
    flushEventPersistence: async () => {},
    pluginPanels: { closeAll: async () => {} },
    plugins: { disposeAll: async () => {} },
    userMcp: { disposeAll: dispose },
    browserHost: { dispose },
    pluginViews: { dispose: async () => {} },
    updater: { dispose, isInstallingUpdate: () => false },
    logger: { app: () => {}, child: () => ({ app: () => {} }) },
    confirmQuitDialog: async () => true,
    disposePowerSaveBlockers: dispose,
  });

  const { app } = await import("electron");
  app.emit("before-quit", { preventDefault() {} });

  await state.shutdownPromise;
  assert.equal(pythonReadTurnDisposed, true);
  assert.equal(pythonHostDisposed, true);
  app.removeAllListeners();
});
