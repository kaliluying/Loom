import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
        export const ipcMain = { handle() {}, on() {}, removeHandler() {} };
        export const screen = { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } }) };`,
    };
    return next(url, context);
  },
});
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { LocalHostBridge } = await import("../electron/main/local-host-bridge.ts");
const { createHostRuntime } = await import("../electron/main/runtime/host.ts");

test("LocalHostBridge handles settings, commandShells, workspace, and providers without Rust host", async () => {
  const dir = mkdtempSync(join(tmpdir(), "local-host-bridge-test-"));
  try {
    const clientCalls = [];
    let storedSettings = {};
    const storedState = new Map();
    const mockClient = {
      isAvailable: () => true,
      getSettings: async () => {
        clientCalls.push({ method: "getSettings" });
        return structuredClone(storedSettings);
      },
      setSettings: async (settings) => {
        clientCalls.push({ method: "setSettings", settings });
        storedSettings = { ...storedSettings, ...structuredClone(settings) };
        return structuredClone(storedSettings);
      },
      getState: async (namespace, key) => structuredClone(storedState.get(`${namespace}:${key}`)),
      updateState: async (namespace, key, value, mergeObject) => {
        const stateKey = `${namespace}:${key}`;
        const next = mergeObject ? { ...(storedState.get(stateKey) ?? {}), ...value } : value;
        storedState.set(stateKey, structuredClone(next));
        return structuredClone(next);
      },
      deleteState: async (namespace, key) => ({ deleted: storedState.delete(`${namespace}:${key}`) }),
      listProviders: async (includeDisabled) => {
        clientCalls.push({ method: "listProviders", includeDisabled });
        return { providers: [{
          id: "mock-p1",
          name: "Mock Provider",
          enabled: true,
          modelsJson: JSON.stringify([{ id: " gpt-4 " }, ["not-a-model"], { name: "missing id" }]),
        }] };
      },
      listSessions: async () => {
        return { sessions: [{ id: "s1", projectRoot: "/test/project" }] };
      },
      resolveProviderSecret: async (params) => {
        clientCalls.push({ method: "resolveProviderSecret", params });
        return { secretValue: "secret-key-123" };
      },
      health: async () => ({ status: "ok" }),
      executeDesktopRpc: async (method, params) => {
        clientCalls.push({ method: "executeDesktopRpc", rpc: method, params });
        if (method === "plugins.list") return { plugins: [] };
        if (method === "mcp.transfer") return { server: { id: "moved-server" } };
        if (method === "review.rollback") return { status: "alreadyRolledBack" };
        if (method === "session.fork") return { session: { id: "forked-session" } };
        if (method === "scheduled.import") return { imported: 1 };
        if (method === "session.beginTurn") return { turnId: "compat-turn" };
        if (method === "session.endTurn") return { ok: true };
        throw new Error(`unexpected desktop RPC: ${method}`);
      },
    };
    const mockPythonProcess = {
      onExit: () => () => {},
    };

    const bridge = new LocalHostBridge(dir, mockClient, mockPythonProcess);
    assert.equal(bridge.isAvailable(), true);
    const handshake = await bridge.handshake();
    assert.equal(typeof handshake.generation, "string");

    // settings.get defaults
    const settings = await bridge.call("settings.get");
    assert.equal(settings.defaultMode, "agent");
    assert.equal(settings.defaultCommandShell, "bash");

    // settings.set persists and updates
    const settingsReadsBeforeWrite = clientCalls.filter((call) => call.method === "getSettings").length;
    const updated = await bridge.call("settings.set", { theme: "light", customField: 42 });
    assert.equal(updated.defaultMode, "agent");
    assert.equal(updated.theme, "light");
    assert.equal(updated.customField, 42);
    assert.equal(
      clientCalls.filter((call) => call.method === "getSettings").length,
      settingsReadsBeforeWrite,
    );

    const retrieved = await bridge.call("settings.get");
    assert.equal(retrieved.theme, "light");
    assert.equal(retrieved.customField, 42);
    assert.ok(clientCalls.some((call) => call.method === "getSettings"));
    assert.ok(clientCalls.some((call) => call.method === "setSettings"));

    assert.deepEqual(await bridge.call("plugins.list"), { plugins: [] });
    assert.deepEqual(
      await bridge.call("mcp.transfer", {
        id: "server", from: { level: "global" }, to: { level: "project", projectPath: "/test/project" },
      }),
      { server: { id: "moved-server" } },
    );
    assert.deepEqual(
      await bridge.call("review.rollback", { sessionId: "s1", snapshotId: "snap-1" }),
      { status: "alreadyRolledBack" },
    );
    assert.deepEqual(
      clientCalls.filter((call) => call.method === "executeDesktopRpc").map((call) => call.rpc),
      ["plugins.list", "mcp.transfer", "review.rollback"],
    );

    // commandShells.list includes effective catalog
    const shells = await bridge.call("commandShells.list");
    assert.equal(shells.effective?.id, "bash");
    assert.equal(shells.shells[0]?.id, "bash");

    // workspace.get / set / clear
    const wsSet = await bridge.call("workspace.set", { path: "/my/repo" });
    assert.equal(wsSet.workspace?.path, "/my/repo");
    const wsGet = await bridge.call("workspace.get");
    assert.equal(wsGet.workspace?.path, "/my/repo");

    const projects = await bridge.call("projects.list");
    assert.ok(projects.projects.some((p) => p.path === "/my/repo" || p.path === "/test/project"));

    assert.deepEqual(
      await bridge.call("session.fork", { sessionId: "s1" }),
      { session: { id: "forked-session" } },
    );
    assert.deepEqual(
      await bridge.call("scheduled.import", { tasks: [{ id: "legacy" }] }),
      { imported: 1 },
    );
    assert.deepEqual(
      await bridge.call("session.beginTurn", { sessionId: "s1" }),
      { turnId: "compat-turn" },
    );
    assert.deepEqual(
      await bridge.call("session.endTurn", { turnId: "compat-turn", status: "completed" }),
      { ok: true },
    );
    assert.deepEqual(
      clientCalls.filter((call) => call.method === "executeDesktopRpc").map((call) => call.rpc),
      ["plugins.list", "mcp.transfer", "review.rollback", "session.fork", "scheduled.import", "session.beginTurn", "session.endTurn"],
    );

    // providers.list delegates to pythonClient
    const provList = await bridge.call("providers.list", { includeDisabled: false });
    assert.equal(provList.providers[0]?.id, "mock-p1");
    assert.deepEqual(provList.providers[0]?.models.map((model) => model.id), ["gpt-4"]);

    // providers.getSecret delegates to resolveProviderSecret
    const secret = await bridge.call("providers.getSecret", { id: "mock-p1" });
    assert.equal(secret.value, "secret-key-123");

    // app.getVersion returns host version and protocol
    const ver = await bridge.call("app.getVersion");
    assert.equal(ver.name, "loom-local-host");
    assert.equal(ver.protocolVersion, 11);
    assert.equal(typeof ver.version, "string");

    await bridge.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalHostBridge covers the remaining macOS session, provider, and skill RPCs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "local-host-bridge-gap-test-"));
  try {
    const calls = [];
    const session = {
      id: "session-1",
      title: "Moved",
      projectRoot: "/tmp/project",
      createdAtMs: 1,
      updatedAtMs: 2,
      messageCount: 0,
      status: "active",
      permissionMode: "inherit",
    };
    const client = {
      isAvailable: () => true,
      getProvider: async () => ({
        found: true,
        provider: {
          id: "provider-1",
          name: "Provider",
          authKind: "api_key_and_base_url",
          hasSecret: false,
          enabled: true,
          modelsJson: "[]",
          configJson: "{}",
        },
      }),
      moveSessionProject: async (...args) => {
        calls.push({ method: "moveSessionProject", args });
        return session;
      },
      executeDesktopRpc: async (method, params) => {
        calls.push({ method, params });
        return method === "skills.import" ? { skill: { id: "imported" } } : { ok: true };
      },
    };
    const bridge = new LocalHostBridge(dir, client, { onExit: () => () => {} });

    assert.equal((await bridge.call("providers.testConnection", { id: "provider-1" })).ok, false);
    assert.equal((await bridge.call("session.moveProject", {
      sessionId: "session-1",
      projectPath: "/tmp/project",
    })).session.projectPath, "/tmp/project");
    assert.deepEqual(
      await bridge.call("skills.import", { path: "/tmp/skill.md" }),
      { skill: { id: "imported" } },
    );
    await bridge.call("session.truncateFrom", { sessionId: "session-1", truncateBefore: 1 });

    assert.deepEqual(calls, [
      { method: "moveSessionProject", args: ["session-1", "/tmp/project"] },
      { method: "skills.import", params: { path: "/tmp/skill.md" } },
      { method: "session.truncateFrom", params: { sessionId: "session-1", truncateBefore: 1 } },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("configuring a worker keeps its Host-projected parent session", async () => {
  const bridge = new LocalHostBridge("/tmp", {
    isAvailable: () => true,
    getSession: async (id) => ({
      id, createdAtMs: 0, updatedAtMs: 0,
      configurationJson: JSON.stringify({ createdBySessionId: "parent", thinkingLevel: "high" }),
    }),
    executeDesktopRpc: async () => ({ thinkingLevel: "low" }),
  }, { onExit: () => () => {} });
  const { session } = await bridge.call("session.configure", { id: "worker", thinkingLevel: "low" });
  assert.equal(session.createdBySessionId, "parent");
  assert.equal(session.thinkingLevel, "low");
});

test("LocalHostBridge preserves scratch path validation and rename result contracts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "local-host-bridge-session-contract-test-"));
  try {
    const calls = [];
    const bridge = new LocalHostBridge(dir, {
      isAvailable: () => true,
      renameSession: async (...args) => calls.push(args),
    }, { onExit: () => () => {} });

    assert.deepEqual(await bridge.call("session.getScratchPath", { sessionId: "s1_2-ok" }), {
      path: join(dir, "scratch", "s1_2-ok"),
    });
    await assert.rejects(
      bridge.call("session.getScratchPath", { sessionId: "../outside" }),
      (error) => error.errorCode === "INVALID_PARAMS",
    );
    assert.deepEqual(await bridge.call("session.rename", { id: "s1", title: "Renamed" }), { ok: true });
    assert.deepEqual(calls, [["s1", "Renamed"]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createHostRuntime boots completely on the Local Host", async () => {
  const dir = mkdtempSync(join(tmpdir(), "local-host-boot-test-"));
  try {
    const runtimeState = {
      host: null,
      hostAgentTurn: null,
      projectGroupHost: null,
    };

    const mockClient = {
      isAvailable: () => true,
      getSettings: async () => ({}),
      setSettings: async (settings) => settings,
      listSessions: async () => ({ sessions: [] }),
      listProviders: async () => ({ providers: [] }),
      health: async () => ({ status: "ok" }),
      listProjectGroups: async () => ({ groups: [] }),
      subscribeNotifications: () => {
        const stream = new EventEmitter();
        stream.cancel = () => stream.emit("close");
        return stream;
      },
    };

    let localHostStarted = false;
    const mockLocalHost = {
      start: async () => {
        localHostStarted = true;
        return mockClient;
      },
      dispose: async () => {},
      onExit: () => () => {},
    };

    const { startHost } = createHostRuntime({
      runtimeState,
      dataDir: dir,
      logger: { app: () => {}, child: () => ({ app: () => {} }), flushChild: () => {} },
      persistenceOutbox: { flush: async () => {} },
      activeToolCalls: new Map(),
      activeToolCallKey: () => "",
      sessionProjects: new Map(),
      plugins: { getTools: () => [], drainToasts: () => [] },
      userMcp: {},
      pluginActiveInProject: () => true,
      sendToRenderer: () => {},
      emitAgentEvent: () => {},
      togglePluginLauncher: async () => {},
      finishTurn: async () => {},
      isTurnDispatchable: () => true,
      finishApprovedExecution: async () => {},
      activeTurns: new Map(),
      approvedExecutionIdsBySession: new Map(),
      claimedExecutionSessions: new Map(),
      importLegacyScheduled: async () => {},
      superviseRestart: async () => {},
      isQuitting: () => false,
      ensureSystemProxyRelay: async () => "http://127.0.0.1:0",
      localHost: mockLocalHost,
    });

    await startHost();

    assert.equal(localHostStarted, true, "Local Host must start");
    assert.ok(runtimeState.host, "runtimeState.host must be initialized");
    assert.equal(runtimeState.host.binaryPath, "node-host", "host must be NodeHostBridge");
    // Can call settings without Rust Host
    const s = await runtimeState.host.call("settings.get");
    assert.equal(s.defaultMode, "agent");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
