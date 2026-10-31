import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fork } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");
const hostProcessEntry = join(desktopRoot, "electron/main/plugin-host-process.mjs");

const { PythonHostClient } = await import("../electron/main/python-host-client.ts");
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { PanelSenders, resolvePanelInvocation } = await import("../electron/main/plugin-panel-senders.ts");

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const pythonBin = join(repoRoot, "apps/python-host/.venv/bin/python");
const protoPath = join(repoRoot, "packages/host-protocol/proto/agent_host/v1/host.proto");
const pythonCwd = join(repoRoot, "apps/python-host");

function forkPluginProcess({ entry }) {
  const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  return {
    postMessage: (message) => {
      if (child.connected) child.send(message);
    },
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    kill: () => child.kill(),
  };
}

function createMockServices(dataDir, opts = {}) {
  const toasts = [];
  const panels = new Map();
  return {
    dataDir,
    toasts,
    panels,
    services: {
      hostEntry: hostProcessEntry,
      spawnProcess: forkPluginProcess,
      getLocale: () => "en-US",
      getAppVersion: () => "0.2.1",
      showToast: (msg) => toasts.push(msg),
      audit: () => {},
      openPanel: async (req) => {
        panels.set(req.pluginId, { open: true, title: req.title });
      },
      closePanel: async (pluginId) => {
        panels.delete(pluginId);
      },
      protectedPaths: () => [dataDir],
      ...opts,
    },
  };
}

function initRustV27Database(dbPath, projectPath) {
  const setupScript = `
import sqlite3, sys
from pathlib import Path
from pi_host.secrets import SecretStore, secret_ref_for_credential

db_path = sys.argv[1]
proj_path = sys.argv[2]

data_dir = Path(db_path).parent
secrets = SecretStore(data_dir)

ref_mcp = secret_ref_for_credential("mcp", "test-mcp", "default")
secrets.set(ref_mcp, "mcp-secret-fixture-val")

conn = sqlite3.connect(db_path)
conn.executescript("""
PRAGMA user_version = 27;

CREATE TABLE projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_opened_at TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    project_id INTEGER REFERENCES projects(id),
    title TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    mode TEXT NOT NULL DEFAULT 'agent',
    permission_mode TEXT NOT NULL DEFAULT 'inherit'
);

CREATE TABLE turns (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    error_code TEXT,
    usage_json TEXT
);

CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    turn_id TEXT,
    role TEXT NOT NULL,
    text TEXT,
    tool_name TEXT,
    is_error INTEGER NOT NULL DEFAULT 0,
    seq INTEGER NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE kv (
    ns TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (ns, key)
);

CREATE TABLE secrets_meta (
    secret_ref TEXT PRIMARY KEY,
    owner_kind TEXT NOT NULL DEFAULT 'provider',
    owner_id TEXT,
    kind TEXT NOT NULL DEFAULT 'api_key',
    backend TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
""")

conn.execute(
    "INSERT INTO projects (id, path, name, created_at, last_opened_at, pinned) VALUES (1, ?, 'Ext Project', '2026-10-20T10:00:00Z', '2026-10-25T12:00:00Z', 1)",
    (proj_path,)
)
conn.execute(
    "INSERT INTO sessions (id, project_id, title, created_at, updated_at, deleted_at, mode, permission_mode) VALUES ('sess-ext-1', 1, 'Ext Session', '2026-10-20T10:05:00Z', '2026-10-25T12:30:00Z', NULL, 'agent', 'inherit')"
)

conn.execute(
    "INSERT INTO kv (ns, key, value_json, updated_at) VALUES ('plugin:fixture.plugin', 'cfg', '{\\"theme\\": \\"dark\\", \\"active\\": true}', 1700000000)"
)
conn.execute(
    "INSERT INTO secrets_meta (secret_ref, owner_kind, owner_id, kind, backend, updated_at) VALUES (?, 'mcp', 'test-mcp', 'api_key', 'keychain', 1700000000)",
    (ref_mcp,)
)

conn.commit()
conn.close()
`;
  execFileSync(pythonBin, ["-c", setupScript, dbPath, projectPath], {
    cwd: pythonCwd,
    env: { ...process.env, PYTHONPATH: pythonCwd },
  });
}

async function startHost(root) {
  const authToken = randomBytes(32).toString("hex");
  const child = spawn(
    pythonBin,
    ["-m", "pi_host.server", "--socket", join(root, "host.sock"), "--db", join(root, "host.sqlite")],
    {
      cwd: pythonCwd,
      stdio: ["pipe", "ignore", "pipe"],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "en_US.UTF-8" },
    },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8_000); });
  child.stdin.on("error", (error) => {
    if (error.code !== "EPIPE") stderr += error.message;
  });
  const closed = new Promise((resolveExit) => {
    child.once("error", (error) => resolveExit({ code: null, error }));
    child.once("close", (code) => resolveExit({ code }));
  });
  child.stdin.end(`${authToken}\n`);
  const options = {
    socketPath: join(root, "host.sock"),
    authToken,
    protoPath,
  };
  const client = new PythonHostClient(options);
  const stop = async () => {
    client.close();
    const force = setTimeout(() => child.kill("SIGKILL"), 3_000);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    try {
      return await closed;
    } finally {
      clearTimeout(force);
    }
  };
  try {
    await Promise.race([
      client.connect(),
      closed.then(({ error }) => {
        throw new Error(`Python Host exited during startup: ${error?.message ?? stderr}`);
      }),
    ]);
    await client.handshake("electron-main");
    return { client, options, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

test("upgrade Rust database extension state, MCP config, plugin private storage, and principal governance", async () => {
  const root = await mkdtemp(join(tmpdir(), "ph-upgrade-ext-"));
  const dbPath = join(root, "host.sqlite");
  const projectPath = join(root, "project");
  const dataDir = root;
  const pluginsDir = join(root, "plugins");
  const pluginDataDir = join(dataDir, "plugins", "data", "fixture.plugin");
  const serversDir = join(root, ".agents", "servers");

  await mkdir(projectPath, { recursive: true });
  await mkdir(pluginsDir, { recursive: true });
  await mkdir(pluginDataDir, { recursive: true });
  await mkdir(serversDir, { recursive: true });

  const prevDataDirEnv = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = dataDir;

  // 1. Prepare legacy Rust database
  initRustV27Database(dbPath, projectPath);

  // 2. Write existing MCP server config in .agents/servers/test-mcp.json
  await writeFile(
    join(serversDir, "test-mcp.json"),
    JSON.stringify({
      id: "test-mcp",
      label: "Migrated Test MCP",
      transport: "stdio",
      command: "node",
      args: ["mcp-worker.js"],
      env: { WORKER_ENV: "production" },
      timeoutSeconds: 30,
    }),
    "utf8"
  );

  // 3. Write existing plugin files and private storage in plugins/data/fixture.plugin
  const pluginDir = join(pluginsDir, "fixture.plugin");
  await mkdir(pluginDir, { recursive: true });
  const manifest = {
    schemaVersion: 1,
    id: "fixture.plugin",
    name: "Fixture Plugin",
    version: "1.0.0",
    main: "index.js",
    commands: [{ id: "fixture.plugin.action", title: "Migrated Action" }],
    ui: { panel: "panel.html", title: "Migrated Panel" },
    permissions: ["ui.panel"],
    tools: [{ name: "calc", description: "Performs calculation" }],
  };
  await writeFile(join(pluginDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  await writeFile(
    join(pluginDir, "index.js"),
    `
    async function onLoad() {
      await pi.commands.register({
        id: "fixture.plugin.action",
        title: "Migrated Action",
        run: async () => {
          const settings = await pi.plugin.getSettings();
          await pi.plugin.setSettings({ ...settings, invoked: true });
          await pi.ui.showToast("migrated-action-ran");
        },
      });
    }
    async function onPanelInvoke(channel, payload) {
      if (channel === "custom.getData") {
        return { settings: await pi.plugin.getSettings() };
      }
      return { ok: true };
    }
    async function onUnload() {}
    module.exports = { onLoad, onPanelInvoke, onUnload };
    `,
    "utf8"
  );
  await writeFile(join(pluginDir, "panel.html"), "<html><body>Panel</body></html>", "utf8");

  // Pre-upgrade private storage
  await writeFile(
    join(pluginDataDir, "settings.json"),
    JSON.stringify({ theme: "custom-legacy", counter: 99 }),
    "utf8"
  );
  await writeFile(
    join(pluginDataDir, "state.json"),
    JSON.stringify({ preUpgradeData: "preserved-cleanly" }),
    "utf8"
  );

  let host = await startHost(root);

  try {
    const { client } = host;

    // 4. Verify MCP server migrated
    const mcpList = await client.listMcpServers();
    const migratedMcp = mcpList.servers.find((s) => s.id === "test-mcp");
    assert.ok(migratedMcp, "test-mcp server migrated");
    assert.equal(migratedMcp.label, "Migrated Test MCP");
    assert.equal(migratedMcp.command, "node");
    assert.equal(migratedMcp.enabled, true);

    // 5. Verify Plugin runtime loads and private storage preserved
    const { services, toasts, panels } = createMockServices(dataDir);
    const runtime = new PluginRuntime(services);
    const loadedManifest = await runtime.loadFromPath(pluginDir, ["ui.panel"]);
    assert.equal(loadedManifest.id, "fixture.plugin");

    // Plugin storage check
    const settingsRaw = JSON.parse(await readFile(join(pluginDataDir, "settings.json"), "utf8"));
    assert.equal(settingsRaw.theme, "custom-legacy");
    assert.equal(settingsRaw.counter, 99);

    const stateRaw = JSON.parse(await readFile(join(pluginDataDir, "state.json"), "utf8"));
    assert.equal(stateRaw.preUpgradeData, "preserved-cleanly");

    // Command run
    const actionCmd = runtime.getCommands().find((c) => c.id === "fixture.plugin.action");
    assert.ok(actionCmd, "Action command available");
    await actionCmd.run();
    assert.ok(toasts.includes("migrated-action-ran"));

    // Panel open & bridge
    await runtime.hostApi(runtime.getLoaded("fixture.plugin")).ui.openPanel();
    assert.ok(panels.has("fixture.plugin"));

    const panelState = await runtime.invokePanelBridge("fixture.plugin", "custom.getData", {});
    assert.equal(panelState.settings.theme, "custom-legacy");
    assert.equal(panelState.settings.invoked, true);

    // Senders isolation check: unknown sender rejected
    const senders = new PanelSenders();
    senders.register(202, "fixture.plugin");
    assert.deepEqual(resolvePanelInvocation(senders.pluginFor(202), false), {
      kind: "bridge",
      pluginId: "fixture.plugin",
    });
    assert.deepEqual(resolvePanelInvocation(senders.pluginFor(888), false), {
      kind: "foreign",
    });

    // 6. Host Admission & Principal Boundaries
    const admission = await client.beginTurn("sess-ext-1", 1, "electron-main", "", "turn-ext");

    // Undeclared tool request is rejected
    await assert.rejects(
      client.admitPluginTool({
        sessionId: "sess-ext-1",
        pluginId: "fixture.plugin",
        toolName: "undeclared_system_hack",
        argumentsJson: "{}",
        turnId: admission.turnId,
        runtimeGeneration: admission.runtimeGeneration,
        owner: admission.owner,
        leaseToken: admission.leaseToken,
      }),
      (err) => err.code === 7 || String(err).includes("PERMISSION_DENIED"),
      "Undeclared tool must be denied by Host admission"
    );

    // Permitted tool admitted after explicit capability grant
    await client.grantCapability("sess-ext-1", projectPath, "grant-fixture-plugin", "plugin.call");
    const admittedPlugin = await client.admitPluginTool({
      sessionId: "sess-ext-1",
      pluginId: "fixture.plugin",
      toolName: "calc",
      argumentsJson: "{}",
      turnId: admission.turnId,
      runtimeGeneration: admission.runtimeGeneration,
      owner: admission.owner,
      leaseToken: admission.leaseToken,
    });
    assert.equal(admittedPlugin.admitted, true);
    assert.equal(admittedPlugin.pluginPrincipal, "plugin:fixture.plugin");

    // MCP tool admitted after explicit capability grant
    await client.grantCapability("sess-ext-1", projectPath, "grant-mcp-tool", "mcp.call");
    const admittedMcp = await client.admitMcpTool({
      sessionId: "sess-ext-1",
      serverId: "test-mcp",
      toolName: "worker_task",
      argumentsJson: "{}",
      turnId: admission.turnId,
      runtimeGeneration: admission.runtimeGeneration,
      owner: admission.owner,
      leaseToken: admission.leaseToken,
    });
    assert.equal(admittedMcp.admitted, true);
    assert.equal(admittedMcp.serverPrincipal, "mcp:test-mcp");

    // 7. Disable MCP server and Plugin
    await client.setMcpServer({
      ...migratedMcp,
      enabled: false,
    });
    const afterDisable = await client.getMcpServer("test-mcp");
    assert.equal(afterDisable.server?.enabled, false);

    await runtime.unload("fixture.plugin");
    assert.equal(runtime.getLoaded("fixture.plugin"), undefined);

    // 8. Restart Python Host and verify state persistence
    await host.stop();
    host = await startHost(root);

    const restartedMcp = await host.client.getMcpServer("test-mcp");
    assert.equal(restartedMcp.found, true);
    assert.equal(restartedMcp.server?.enabled, false);
    assert.equal(restartedMcp.server?.label, "Migrated Test MCP");
  } finally {
    if (prevDataDirEnv !== undefined) {
      process.env.PI_DESKTOP_DATA_DIR = prevDataDirEnv;
    } else {
      delete process.env.PI_DESKTOP_DATA_DIR;
    }
    try {
      await host.stop();
    } catch {}
    await rm(root, { recursive: true, force: true });
  }
});
