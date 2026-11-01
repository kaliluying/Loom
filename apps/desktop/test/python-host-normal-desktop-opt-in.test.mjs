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

const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { registerSessionIpc } = await import("../electron/main/ipc/session-ipc.ts");
const { registerScheduledIpc } = await import("../electron/main/ipc/scheduled-ipc.ts");
const { registerShutdownHandlers } = await import("../electron/main/bootstrap/shutdown.ts");
const { PythonReadTurn } = await import("../electron/main/python-read-turn.ts");
const { IPC } = await import("@pi-desktop/shared");

test("default mode without opt-in delegates agent, session and scheduled IPC to Rust host", async () => {
  const handlers = new Map();
  const registrar = {
    handle: (channel, handler) => handlers.set(channel, handler),
  };

  const rustCalls = [];
  const mockHost = {
    isAvailable: () => true,
    call: async (method, args) => {
      rustCalls.push({ method, args });
      if (method === "plans.pending") return { proposals: [{ id: "p1" }] };
      if (method === "session.list") return { sessions: [{ id: "s1" }] };
      if (method === "scheduled.list") return { tasks: [{ id: "t1" }] };
      return {};
    },
  };

  registerAgentIpc({
    registrar,
    getHost: () => mockHost,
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
    getHost: () => mockHost,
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

  registerScheduledIpc({
    registrar,
    getHost: () => mockHost,
    scheduledRunsBySession: new Map(),
    invoke: async () => {},
    isQuitting: () => false,
  });

  // Verify plans pending routed to Rust host
  const pendingResult = await handlers.get(IPC.invoke.plansPending)({}, { sessionId: "sess-1" });
  assert.deepEqual(pendingResult, { proposals: [{ id: "p1" }] });
  assert.equal(rustCalls.some((c) => c.method === "plans.pending"), true);

  // Verify session list routed to Rust host
  const sessionListResult = await handlers.get(IPC.invoke.sessionList)({}, {});
  assert.equal(sessionListResult.sessions[0].id, "s1");
  assert.equal(rustCalls.some((c) => c.method === "session.list"), true);

  // Verify scheduled list routed to Rust host
  const scheduledListResult = await handlers.get(IPC.invoke.scheduledList)({}, {});
  assert.deepEqual(scheduledListResult, { tasks: [{ id: "t1" }] });
  assert.equal(rustCalls.some((c) => c.method === "scheduled.list"), true);
});

test("opt-in mode routes agent, session and scheduled IPC directly to PythonReadTurn", async () => {
  const handlers = new Map();
  const registrar = {
    handle: (channel, handler) => handlers.set(channel, handler),
  };

  const pythonCalls = [];
  const mockPythonReadTurn = {
    plansPending: async (sessionId) => {
      pythonCalls.push({ method: "plansPending", sessionId });
      return { proposals: [{ id: "py-plan-1", sessionId }] };
    },
    plansResolve: async (resolution) => {
      pythonCalls.push({ method: "plansResolve", resolution });
      return { ok: true, planId: resolution.proposalId };
    },
    listSessions: async () => {
      pythonCalls.push({ method: "listSessions" });
      return { sessions: [{ id: "py-session-1" }] };
    },
    createSession: async (input) => {
      pythonCalls.push({ method: "createSession", input });
      return { session: { id: "py-new-session", projectPath: input.projectPath } };
    },
    listScheduled: async () => {
      pythonCalls.push({ method: "listScheduled" });
      return { tasks: [{ id: "py-task-1" }] };
    },
    createScheduled: async (input) => {
      pythonCalls.push({ method: "createScheduled", input });
      return { task: { id: "py-created-task", prompt: input.prompt } };
    },
    runScheduled: async (id) => {
      pythonCalls.push({ method: "runScheduled", id });
      return { sessionId: "py-sess-sched", runId: "py-run-1" };
    },
  };

  registerAgentIpc({
    registrar,
    pythonReadTurn: mockPythonReadTurn,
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
    pythonReadTurn: mockPythonReadTurn,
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
    pythonReadTurn: mockPythonReadTurn,
    getHost: () => null,
    scheduledRunsBySession,
    invoke: async () => {},
    isQuitting: () => false,
  });

  // Verify plans pending
  const plansResult = await handlers.get(IPC.invoke.plansPending)({}, { sessionId: "sess-opt" });
  assert.equal(plansResult.proposals[0].id, "py-plan-1");

  // Verify plans resolve
  const resolveResult = await handlers.get(IPC.invoke.plansResolve)({}, { proposalId: "prop-1", action: "approve" });
  assert.equal(resolveResult.ok, true);

  // Verify session list & create
  const listResult = await handlers.get(IPC.invoke.sessionList)({}, {});
  assert.equal(listResult.sessions[0].id, "py-session-1");
  const createResult = await handlers.get(IPC.invoke.sessionCreate)({}, { projectPath: "/repo" });
  assert.equal(createResult.session.id, "py-new-session");

  // Verify scheduled list, create, run
  const schedListResult = await handlers.get(IPC.invoke.scheduledList)({}, {});
  assert.equal(schedListResult.tasks[0].id, "py-task-1");
  const schedCreateResult = await handlers.get(IPC.invoke.scheduledCreate)({}, { prompt: "check health" });
  assert.equal(schedCreateResult.task.id, "py-created-task");
  const schedRunResult = await handlers.get(IPC.invoke.scheduledRun)({}, "py-task-1");
  assert.equal(schedRunResult.runId, "py-run-1");
  assert.equal(scheduledRunsBySession.get("py-sess-sched"), "py-run-1");

  assert.equal(pythonCalls.length, 7);
});

test("shutdown teardown disposes pythonReadTurn and pythonHost without leaving orphan processes", async () => {
  let pythonReadTurnDisposed = false;
  let pythonHostDisposed = false;
  let rustHostDisposed = false;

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
    getHost: () => ({
      dispose: async () => { rustHostDisposed = true; },
    }),
    getPythonHost: () => ({
      dispose: async () => { pythonHostDisposed = true; },
    }),
    getPythonReadTurn: () => ({
      dispose: async () => { pythonReadTurnDisposed = true; },
    }),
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

  assert.ok(state.shutdownPromise, "shutdownPromise should be created on before-quit");
  await state.shutdownPromise;

  assert.equal(pythonReadTurnDisposed, true, "pythonReadTurn must be disposed on shutdown");
  assert.equal(pythonHostDisposed, true, "pythonHost must be disposed on shutdown");
  assert.equal(rustHostDisposed, true, "rustHost must be disposed on shutdown");
  app.removeAllListeners();
});

test("proxy correctly reflects lazily initialized pythonReadTurn", () => {
  let currentInstance = null;
  const getPythonReadTurn = () => currentInstance;

  const proxy = new Proxy({}, {
    get(_target, prop) {
      const target = getPythonReadTurn();
      if (!target) throw new Error("Python Host is unavailable");
      const val = Reflect.get(target, prop);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });

  // Throws when not yet initialized
  assert.throws(() => proxy.plansPending("sess"), /Python Host is unavailable/);

  // Succeeds once initialized
  currentInstance = {
    plansPending: (id) => `plans-for-${id}`,
  };
  assert.equal(proxy.plansPending("abc"), "plans-for-abc");
});

test("PythonReadTurn delegates provider resolution and forwards resolved provider to agent", async () => {
  let resolvedSessionId = null;
  let receivedProvider = null;
  const emittedEvents = [];
  const mockAgent = {
    runTurn: async (input) => {
      receivedProvider = input.provider;
      input.onAccepted?.({ turnId: "turn-1" });
      return {
        admission: { turnId: "turn-1" },
        result: {
          status: "completed",
          messagesJson: [
            JSON.stringify({ id: "msg-user", role: "user", content: "hi" }),
            JSON.stringify({ id: "msg-asst", role: "assistant", content: "hello" }),
          ],
        },
      };
    },
  };
  const mockClient = {
    getSession: async () => ({ id: "s1", projectRoot: "/test" }),
  };
  const readTurn = new PythonReadTurn({
    client: mockClient,
    agent: mockAgent,
    emit: (event) => { emittedEvents.push(event); },
    resolveSessionSettings: async (sessionId) => {
      resolvedSessionId = sessionId;
      return {
        id: "resolved-provider",
        modelId: "default-model",
        apiKey: "test-secret",
      };
    },
  });

  const promptResult = await readTurn.prompt({
    sessionId: "s1",
    messageId: "msg-user",
    content: "hi",
  });
  assert.equal(promptResult.accepted, true);
  assert.equal(resolvedSessionId, "s1");
  assert.equal(receivedProvider?.id, "resolved-provider");
  assert.equal(receivedProvider?.apiKey, "test-secret");
  assert.deepEqual(
    emittedEvents.map((e) => e.event.type),
    ["message_start", "message_end", "message_end", "agent_end"],
  );
  assert.equal(emittedEvents[0].event.message.id, "msg-user");
  assert.equal(emittedEvents[0].event.message.role, "user");
  assert.equal(emittedEvents[1].event.message.id, "msg-user");
  assert.equal(emittedEvents[2].event.message.id, "msg-asst");
  assert.equal(emittedEvents[2].event.message.role, "assistant");
  assert.deepEqual(emittedEvents[3].event.messageIds, ["msg-user", "msg-asst"]);
});
