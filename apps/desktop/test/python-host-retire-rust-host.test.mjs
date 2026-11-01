import assert from "node:assert/strict";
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
        export const ipcMain = { handle() {}, on() {}, removeHandler() {} };`,
    };
    return next(url, context);
  },
});
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { PythonHostBridge } = await import("../electron/main/python-host-bridge.ts");
const { createHostRuntime } = await import("../electron/main/runtime/host.ts");

test("PythonHostBridge handles settings, commandShells, workspace, and providers without Rust host", async () => {
  const dir = mkdtempSync(join(tmpdir(), "python-host-bridge-test-"));
  try {
    const clientCalls = [];
    const mockClient = {
      isAvailable: () => true,
      listProviders: async (includeDisabled) => {
        clientCalls.push({ method: "listProviders", includeDisabled });
        return { providers: [{ id: "mock-p1", name: "Mock Provider", enabled: true }] };
      },
      listSessions: async () => {
        return { sessions: [{ id: "s1", projectRoot: "/test/project" }] };
      },
      resolveProviderSecret: async (params) => {
        clientCalls.push({ method: "resolveProviderSecret", params });
        return { secretValue: "secret-key-123" };
      },
      health: async () => ({ status: "ok" }),
    };
    const mockPythonProcess = {
      onExit: () => () => {},
    };

    const bridge = new PythonHostBridge(dir, mockClient, mockPythonProcess);
    assert.equal(bridge.isAvailable(), true);
    const handshake = await bridge.handshake();
    assert.equal(typeof handshake.generation, "string");

    // settings.get defaults
    const settings = await bridge.call("settings.get");
    assert.equal(settings.defaultMode, "agent");
    assert.equal(settings.defaultCommandShell, "bash");

    // settings.set persists and updates
    const updated = await bridge.call("settings.set", { theme: "light", customField: 42 });
    assert.equal(updated.theme, "light");
    assert.equal(updated.customField, 42);

    const retrieved = await bridge.call("settings.get");
    assert.equal(retrieved.theme, "light");
    assert.equal(retrieved.customField, 42);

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

    await assert.rejects(
      bridge.call("session.fork", { sessionId: "s1" }),
      (error) => error?.errorCode === "CAPABILITY_UNAVAILABLE",
    );

    // providers.list delegates to pythonClient
    const provList = await bridge.call("providers.list", { includeDisabled: false });
    assert.equal(provList.providers[0]?.id, "mock-p1");

    // providers.getSecret delegates to resolveProviderSecret
    const secret = await bridge.call("providers.getSecret", { id: "mock-p1" });
    assert.equal(secret.value, "secret-key-123");

    // app.getVersion returns host version and protocol
    const ver = await bridge.call("app.getVersion");
    assert.equal(ver.name, "pi-desktop-host-core");
    assert.equal(ver.protocolVersion, 11);
    assert.equal(typeof ver.version, "string");

    await bridge.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createHostRuntime boots completely on Python Host when isPythonHostOptIn is true", async () => {
  const dir = mkdtempSync(join(tmpdir(), "python-host-boot-test-"));
  try {
    const runtimeState = {
      host: null,
      pythonReadTurn: null,
      projectGroupHost: null,
    };

    const mockClient = {
      isAvailable: () => true,
      listSessions: async () => ({ sessions: [] }),
      listProviders: async () => ({ providers: [] }),
      health: async () => ({ status: "ok" }),
      importProjectGroups: async () => ({ imported: 0, alreadyComplete: true }),
      listProjectGroups: async () => ({ groups: [] }),
    };

    let pythonHostStarted = false;
    const mockPythonHost = {
      start: async () => {
        pythonHostStarted = true;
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
      recordTurnStart: () => {},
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
      pythonHost: mockPythonHost,
      isPythonHostOptIn: true,
    });

    await startHost();

    assert.equal(pythonHostStarted, true, "Python Host must start");
    assert.ok(runtimeState.host, "runtimeState.host must be initialized");
    assert.equal(runtimeState.host.binaryPath, "python-host", "host must be PythonHostBridge");
    assert.ok(runtimeState.pythonReadTurn, "runtimeState.pythonReadTurn must be initialized");

    // Can call settings without Rust Host
    const s = await runtimeState.host.call("settings.get");
    assert.equal(s.defaultMode, "agent");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
