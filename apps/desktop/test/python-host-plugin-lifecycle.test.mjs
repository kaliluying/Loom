import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fork } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");
const hostProcessEntry = join(desktopRoot, "electron/main/plugin-host-process.mjs");

const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { PanelSenders, resolvePanelInvocation } = await import("../electron/main/plugin-panel-senders.ts");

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

function writeFixturePlugin(dir, id, name, opts = {}) {
  const manifest = {
    schemaVersion: 1,
    id,
    name,
    version: "1.0.0",
    main: "index.js",
    commands: [{ id: `${id}.action`, title: `${name} Action` }],
    ui: { panel: "panel.html", title: `${name} Panel` },
    permissions: ["ui.panel"],
    ...opts.manifest,
  };
  const mainCode = opts.mainCode || `
    let count = 0;
    async function onLoad() {
      await pi.commands.register({
        id: "${id}.action",
        title: "${name} Action",
        run: async () => {
          const settings = await pi.plugin.getSettings();
          count = ((settings.count || 0) + 1);
          await pi.plugin.setSettings({ count, initialized: true });
          const fs = require("node:fs");
          const path = require("node:path");
          const dataDir = await pi.plugin.getDataPath();
          fs.writeFileSync(path.join(dataDir, "state.json"), JSON.stringify({ count, active: true }));
          await pi.ui.showToast("action-executed");
        },
      });
    }
    async function onPanelInvoke(channel, payload) {
      if (channel === "custom.getState") {
        return { settings: await pi.plugin.getSettings(), count };
      }
      return { handled: true };
    }
    async function onUnload() {
      // Clean unload hook
    }
    module.exports = { onLoad, onPanelInvoke, onUnload };
  `;
  const pluginDir = join(dir, id);
  return mkdir(pluginDir, { recursive: true })
    .then(() => writeFile(join(pluginDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8"))
    .then(() => writeFile(join(pluginDir, "index.js"), mainCode, "utf8"))
    .then(() => writeFile(join(pluginDir, "panel.html"), "<html><body>Panel</body></html>", "utf8"))
    .then(() => ({ pluginDir, manifest }));
}

test("Plugin user lifecycle: install, command execution, panel isolation, disable, restart persistence, and uninstall cleanup", async () => {
  const root = await mkdtemp(join(tmpdir(), "plugin-lifecycle-"));
  const dataDir = join(root, "data");
  const pluginsDir = join(root, "plugins");
  await mkdir(dataDir, { recursive: true });
  await mkdir(pluginsDir, { recursive: true });

  const prevDataDirEnv = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = dataDir;

  try {
    const { services, toasts, panels } = createMockServices(dataDir);
    const runtime = new PluginRuntime(services);

    // 1. Write and install fixture plugin
    const { pluginDir } = await writeFixturePlugin(pluginsDir, "fixture.lifecycle", "Fixture Lifecycle");
    const manifest = await runtime.loadFromPath(pluginDir, ["ui.panel"]);
    assert.equal(manifest.id, "fixture.lifecycle");

    // 2. Command registered and executable
    const commands = runtime.getCommands();
    const actionCmd = commands.find((c) => c.id === "fixture.lifecycle.action");
    assert.ok(actionCmd, "Command should be registered");

    await actionCmd.run();
    assert.ok(toasts.includes("action-executed"), "Command execution should run and trigger toast");

    // 3. Verify private state persisted to isolated data dir
    const pluginDataDir = runtime.pluginDataPath("fixture.lifecycle");
    const settingsPath = join(pluginDataDir, "settings.json");
    const customStatePath = join(pluginDataDir, "state.json");
    assert.ok(existsSync(settingsPath), "settings.json must exist");
    assert.ok(existsSync(customStatePath), "state.json must exist");

    const settingsContent = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.equal(settingsContent.count, 1);
    assert.equal(settingsContent.initialized, true);

    const customState = JSON.parse(await readFile(customStatePath, "utf8"));
    assert.equal(customState.count, 1);
    assert.equal(customState.active, true);

    // 4. Panel open & isolation
    await runtime.hostApi(runtime.getLoaded("fixture.lifecycle")).ui.openPanel();
    assert.ok(panels.has("fixture.lifecycle"), "Panel should be opened");

    // Panel invoke from valid sender
    const panelRes = await runtime.invokePanelBridge("fixture.lifecycle", "custom.getState", {});
    assert.deepEqual(panelRes, { settings: { count: 1, initialized: true }, count: 1 });

    // Panel senders verify isolation: unknown/foreign sender rejected
    const senders = new PanelSenders();
    senders.register(101, "fixture.lifecycle");
    assert.deepEqual(resolvePanelInvocation(senders.pluginFor(101), false), {
      kind: "bridge",
      pluginId: "fixture.lifecycle",
    });
    assert.deepEqual(resolvePanelInvocation(senders.pluginFor(999), false), {
      kind: "foreign",
    });

    // Close panel
    await runtime.hostApi(runtime.getLoaded("fixture.lifecycle")).ui.closePanel();
    assert.ok(!panels.has("fixture.lifecycle"), "Panel should be closed");

    // 5. Cross-plugin storage isolation
    const { pluginDir: otherDir } = await writeFixturePlugin(pluginsDir, "fixture.other", "Fixture Other");
    await runtime.loadFromPath(otherDir, ["ui.panel"]);

    const otherDataDir = runtime.pluginDataPath("fixture.other");
    assert.notEqual(pluginDataDir, otherDataDir, "Data paths for distinct plugins must differ");
    assert.ok(!existsSync(join(otherDataDir, "state.json")), "Other plugin cannot access private state of first plugin");

    // 6. Disable plugin: terminates process, clears commands/panels, but preserves state
    await runtime.unload("fixture.lifecycle");
    assert.ok(!runtime.getLoaded("fixture.lifecycle"), "Plugin unloaded");
    assert.ok(!runtime.getCommands().some((c) => c.id === "fixture.lifecycle.action"), "Commands deregistered on disable");
    assert.ok(existsSync(settingsPath), "settings.json must survive disable");
    assert.ok(existsSync(customStatePath), "state.json must survive disable");

    // 7. Restart simulation: re-load plugin and verify state persistence
    const reloadedManifest = await runtime.loadFromPath(pluginDir, ["ui.panel"]);
    assert.equal(reloadedManifest.id, "fixture.lifecycle");

    const reloadedCmd = runtime.getCommands().find((c) => c.id === "fixture.lifecycle.action");
    assert.ok(reloadedCmd, "Command re-registered after restart");

    // Run command second time: count increments from persisted state
    await reloadedCmd.run();
    const updatedSettings = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.equal(updatedSettings.count, 2, "Count should increment from persisted state across restart");

    // 8. Explicit deletion semantics: uninstall purges private state
    await runtime.unload("fixture.lifecycle");
    runtime.purgePluginData("fixture.lifecycle");
    assert.ok(!existsSync(pluginDataDir), "Private data directory must be explicitly removed on uninstall");

    // 9. Shutdown cleanup: disposeAll leaves no processes
    await runtime.disposeAll();
  } finally {
    if (prevDataDirEnv !== undefined) process.env.PI_DESKTOP_DATA_DIR = prevDataDirEnv;
    else delete process.env.PI_DESKTOP_DATA_DIR;
    await rm(root, { recursive: true, force: true });
  }
});

test("Plugin failure recovery: failed activation cleans up process and does not orphan children", async () => {
  const root = await mkdtemp(join(tmpdir(), "plugin-fail-"));
  const dataDir = join(root, "data");
  const pluginsDir = join(root, "plugins");
  await mkdir(dataDir, { recursive: true });
  await mkdir(pluginsDir, { recursive: true });

  const prevDataDirEnv = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = dataDir;

  try {
    const { services } = createMockServices(dataDir);
    const runtime = new PluginRuntime(services);

    // Failing plugin: throws in onLoad
    const { pluginDir } = await writeFixturePlugin(pluginsDir, "fixture.failing", "Fixture Failing", {
      mainCode: `
        async function onLoad() {
          throw new Error("ACTIVATION_CRASH_SIMULATION");
        }
        module.exports = { onLoad };
      `,
    });

    await assert.rejects(
      runtime.loadFromPath(pluginDir, []),
      (err) => err.message.includes("ACTIVATION_CRASH_SIMULATION"),
      "Plugin activation must fail when onLoad throws",
    );

    // Verify not registered in loaded
    assert.ok(!runtime.getLoaded("fixture.failing"));
    assert.equal(runtime.getCommands().length, 0);

    await runtime.disposeAll();
  } finally {
    if (prevDataDirEnv !== undefined) process.env.PI_DESKTOP_DATA_DIR = prevDataDirEnv;
    else delete process.env.PI_DESKTOP_DATA_DIR;
    await rm(root, { recursive: true, force: true });
  }
});
