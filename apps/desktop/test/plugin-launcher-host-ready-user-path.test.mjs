import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { PluginLauncher } from "../../apps/desktop/src/components/PluginLauncher";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });

const listeners = new Map();
let settingsCalls = 0;
let pluginCalls = 0;
window.piDesktop = {
  platform: "darwin",
  on(channel, listener) {
    const channelListeners = listeners.get(channel) ?? new Set();
    channelListeners.add(listener);
    listeners.set(channel, channelListeners);
    return () => channelListeners.delete(listener);
  },
  invoke(channel) {
    if (channel === "pi-desktop/settings/get") {
      settingsCalls += 1;
      return Promise.resolve({ ok: true, data: { theme: "dark" } });
    }
    if (channel === "pi-desktop/plugin/list") {
      pluginCalls += 1;
      return Promise.resolve({ ok: true, data: { plugins: [{
        id: "example", name: "Example Plugin", description: "Ready for launch",
        enabled: true, status: "ready", ui: { panel: "index.html" },
      }] } });
    }
    throw new Error("unexpected invoke: " + channel);
  },
};

const rootNode = createRoot(document.getElementById("root"));
flushSync(() => rootNode.render(React.createElement(PluginLauncher)));
const frame = () => new Promise(requestAnimationFrame);
async function settle() { await frame(); await frame(); }
function check(condition, message) { if (!condition) throw new Error(message); }
async function until(predicate, message) {
  for (let n = 0; n < 120; n += 1) {
    if (predicate()) return;
    await frame();
  }
  throw new Error(message + " body=" + document.body.textContent);
}
function emit(channel) {
  for (const listener of listeners.get(channel) ?? []) listener();
}

window.pluginLauncherHiddenProbe = async () => {
  await settle();
  check(settingsCalls === 0, "hidden warm-up read settings");
  check(pluginCalls === 0, "hidden warm-up read plugins");
  return { passed: true };
};

window.pluginLauncherShownProbe = async () => {
  emit("pi-desktop/pluginLauncher/event/shown");
  await settle();
  await until(() => document.body.textContent.includes("Example Plugin"),
    "launcher did not render plugins after the shown event");
  check(settingsCalls === 1, "shown launcher did not read settings exactly once");
  check(pluginCalls === 1, "shown launcher did not read plugins exactly once");
  check(document.documentElement.dataset.theme === "dark", "shown launcher did not apply theme");
  check(document.activeElement?.matches("input[role=combobox]"), "shown launcher did not focus search");
  return { passed: true, settingsCalls, pluginCalls };
};
`;

test("plugin launcher avoids Host reads while hidden and loads when shown", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-plugin-launcher-host-ready-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(join(temp, "index.html"),
      '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 620, height: 440,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    const hidden = await win.webContents.executeJavaScript("window.pluginLauncherHiddenProbe()");
    win.show();
    const shown = await win.webContents.executeJavaScript("window.pluginLauncherShownProbe()");
    console.log("PLUGIN_LAUNCHER_PROBE " + JSON.stringify({ hidden, shown }));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally {
      clearTimeout(timer);
    }
    assert.equal(code, 0, output.slice(-6000));
    const line = output.split(/\r?\n/).find((item) => item.startsWith("PLUGIN_LAUNCHER_PROBE "));
    assert.ok(line, output.slice(-6000));
    const result = JSON.parse(line.slice("PLUGIN_LAUNCHER_PROBE ".length));
    assert.equal(result.hidden.passed, true);
    assert.equal(result.shown.passed, true);
    assert.equal(result.shown.settingsCalls, 1);
    assert.equal(result.shown.pluginCalls, 1);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
