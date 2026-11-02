import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

import { readNdjsonLines } from "../../packages/shared/dist/ndjson.js";
import { assert, shortJson } from "./assert.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

let pythonClientModule;
let pythonClientBundle;

function loadPythonClient() {
  if (pythonClientModule) return pythonClientModule;
  const require = createRequire(join(root, "package.json"));
  const { buildSync } = require("esbuild");
  const dir = mkdtempSync(join(tmpdir(), "pi-config-sync-client-"));
  pythonClientBundle = join(dir, "client.cjs");
  buildSync({
    entryPoints: [join(root, "apps/desktop/electron/main/python-host-client.ts")],
    outfile: pythonClientBundle,
    bundle: true,
    platform: "node",
    format: "cjs",
    nodePaths: [join(root, "apps/desktop/node_modules")],
  });
  pythonClientModule = require(pythonClientBundle);
  return pythonClientModule;
}

export class PythonHost {
  constructor(_binary, dataDir, { env = {}, quiet = false } = {}) {
    this.dataDir = dataDir;
    this.env = { ...env };
    this.quiet = quiet;
    this.child = null;
    this.client = null;
    this.authToken = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
  }

  async start() {
    if (this.child) throw new Error("host is already running");
    const python = process.env.PI_PYTHON_HOST_PYTHON || join(root, "apps/python-host/.venv/bin/python");
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const socketPath = join(this.dataDir, "host.sock");
    const dbPath = join(this.dataDir, "host.sqlite");
    const child = spawn(python, ["-m", "pi_host.server", "--socket", socketPath, "--db", dbPath], {
      cwd: join(root, "apps/python-host"),
      stdio: ["pipe", "ignore", "pipe"],
      env: { ...process.env, ...this.env, PI_DESKTOP_DATA_DIR: this.dataDir },
    });
    this.child = child;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text) => { if (!this.quiet && process.env.DEBUG_HOST) process.stderr.write(text); });
    child.stdin.end(this.authToken + "\n");
    const { PythonHostClient } = loadPythonClient();
    const client = new PythonHostClient({
      socketPath,
      authToken: this.authToken,
      protoPath: join(root, "packages/host-protocol/proto/agent_host/v1/host.proto"),
      connectTimeoutMs: 45_000,
    });
    await client.connect();
    await client.handshake("electron-main", "pi-desktop-config-sync");
    this.client = client;
    child.once("exit", () => { this.client = null; });
    return { protocolVersion: 11 };
  }

  async call(method, params = {}) {
    if (!this.client) throw new Error("Python Host is not running for " + method);
    const c = this.client;
    switch (method) {
      case "settings.get": return c.getSettings();
      case "settings.set": return c.setSettings(params);
      case "providers.list": return c.listProviders(Boolean(params.includeDisabled));
      case "providers.get": return c.getProvider(String(params.id || ""));
      case "providers.create": return c.createProvider({ ...params, modelsJson: JSON.stringify(params.models || []), configJson: JSON.stringify(params.config || {}) });
      case "providers.update": return c.updateProvider({ ...params, modelsJson: params.models ? JSON.stringify(params.models) : params.modelsJson, configJson: params.config ? JSON.stringify(params.config) : params.configJson });
      case "providers.delete": return c.deleteProvider(String(params.id || ""));
      case "mcp.list": return c.listMcpServers({ projectPath: params.projectPath, includeDisabled: params.includeDisabled });
      case "mcp.upsert": return c.setMcpServer(params.server || params);
      case "mcp.remove": return c.deleteMcpServer(String(params.id || ""));
      case "project.groups.list": {
        const result = await c.listProjectGroups();
        return { groups: result.groups.map((group) => ({
          id: group.id, name: group.name, primaryPath: group.primaryPath, roots: group.roots,
          createdAt: group.createdAtMs, updatedAt: group.updatedAtMs, pinned: group.pinned,
          lastOpenedAt: group.lastOpenedAtMs, legacy: group.legacy, detachedPaths: group.detachedPaths,
        })) };
      }
      case "project.group.create": return c.createProjectGroup(params.name, params.folders);
      case "project.group.rename": return c.renameProjectGroup(params.groupId, params.name);
      case "projects.list": {
        const result = await c.listSessions();
        const paths = [...new Set(result.sessions.map((session) => session.projectRoot).filter(Boolean))];
        return { projects: paths.map((path) => ({ path, name: path.split(/[\\/]/).filter(Boolean).at(-1) || path })) };
      }
      case "configSync.getState": return c.configSyncGetState();
      case "configSync.test": return c.configSyncTest(params);
      case "configSync.configure": return c.configSyncConfigure(params);
      case "configSync.syncNow": return c.configSyncSyncNow();
      case "configSync.pause": return c.configSyncPause(params);
      case "configSync.unlock": return c.configSyncUnlock(params);
      case "configSync.approve": return c.configSyncApprove(params);
      case "configSync.reject": return c.configSyncReject(params);
      case "configSync.mapProject": return c.configSyncMapProject(params);
      case "configSync.listHistory": return c.configSyncListHistory();
      case "configSync.restore": return c.configSyncRestore(params);
      case "configSync.changePassword": return c.configSyncChangePassword(params);
      case "configSync.disconnect": return c.configSyncDisconnect();
      default: return c.executeDesktopRpc(method, params);
    }
  }

  async stop() {
    this.client?.close();
    this.client = null;
    const child = this.child;
    this.child = null;
    if (!child) return;
    child.kill("SIGTERM");
    await new Promise((resolveExit) => {
      const timer = setTimeout(resolveExit, 3_000);
      child.once("exit", () => { clearTimeout(timer); resolveExit(); });
    });
    if (child.exitCode === null) child.kill("SIGKILL");
  }

  async restart() { await this.stop(); return this.start(); }
}

export function hostBinaryCandidates() {
  const names =
    process.platform === "win32"
      ? ["pi-desktop-host-core.exe", "pi-desktop-host-core"]
      : ["pi-desktop-host-core"];
  const candidates = [];
  const configured = process.env.PI_DESKTOP_HOST_BIN;
  if (configured) {
    const configuredPath = resolve(configured);
    candidates.push(configuredPath);
    if (
      process.platform === "win32" &&
      !configuredPath.toLowerCase().endsWith(".exe")
    ) {
      candidates.push(configuredPath + ".exe");
    }
  }
  for (const name of names) {
    candidates.push(join(root, "target", "debug", name));
    candidates.push(join(root, "..", "..", "..", "target", "debug", name));
  }
  return candidates;
}

export function resolveHostBinary() {
  const candidates = hostBinaryCandidates();
  const binary = candidates.find((candidate) => existsSync(candidate));
  if (!binary) {
    throw new Error(
      "host binary missing; set PI_DESKTOP_HOST_BIN. Tried: " + candidates.join(", "),
    );
  }
  return resolve(binary);
}

function rpcErrorFromWire(wire, method) {
  const error = new Error(method + ": " + (wire?.message || shortJson(wire)));
  error.errorCode = wire?.data?.errorCode;
  error.rpc = wire;
  return error;
}

function failPending(pending, error) {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    entry.reject(error);
  }
  pending.clear();
}

export class Host {
  constructor(binary, dataDir, { env = {}, quiet = false } = {}) {
    this.binary = binary;
    this.dataDir = dataDir;
    this.env = { ...env };
    this.quiet = quiet;
    this.child = null;
    this.stdoutReader = null;
    this.pending = new Map();
    this.notifications = [];
    this.stderr = "";
    this.exited = false;
    this.exitPromise = Promise.resolve();
  }

  async start(protocolVersion = 11) {
    if (this.child) throw new Error("host is already running");
    this.pending = new Map();
    this.notifications = [];
    this.stderr = "";
    this.exited = false;
    const child = spawn(this.binary, [], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, ...this.env, PI_DESKTOP_DATA_DIR: this.dataDir },
    });
    this.child = child;
    this.exitPromise = new Promise((resolveExit) => {
      child.once("exit", (code, signal) => {
        this.exited = true;
        const suffix = !this.quiet && this.stderr.trim()
          ? " stderr=" + this.stderr.trim().slice(-500)
          : "";
        failPending(
          this.pending,
          new Error(
            "host exited code=" + code + " signal=" + (signal || "none") + suffix,
          ),
        );
        resolveExit({ code, signal });
      });
    });
    child.on("error", (error) => {
      failPending(this.pending, error);
    });
    child.stderr.on("data", (chunk) => {
      this.stderr += String(chunk);
      if (!this.quiet && process.env.DEBUG_HOST) process.stderr.write(chunk);
    });
    this.stdoutReader = readNdjsonLines(child.stdout, (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        if (!this.quiet && process.env.DEBUG_HOST) console.error("host non-JSON stdout: " + line);
        return;
      }
      if (message.id !== undefined && message.id !== null) {
        const entry = this.pending.get(String(message.id));
        if (!entry) return;
        this.pending.delete(String(message.id));
        clearTimeout(entry.timer);
        if (message.error) entry.reject(rpcErrorFromWire(message.error, entry.method));
        else entry.resolve(message.result);
        return;
      }
      if (message.method) {
        this.notifications.push(message);
        if (this.notifications.length > 2_000) this.notifications.shift();
      }
    });

    const handshake = await this.call(
      "app.handshake",
      { protocolVersion },
      45_000,
    );
    assert(
      handshake?.protocolVersion === protocolVersion,
      "handshake protocol mismatch: " + shortJson(handshake),
    );
    return handshake;
  }

  call(method, params = {}, timeoutMs = 30_000) {
    if (!this.child || this.exited) {
      return Promise.reject(new Error("host is not running for " + method));
    }
    const id = randomUUID();
    return new Promise((resolveResult, rejectResult) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        rejectResult(new Error("timeout " + method + " after " + timeoutMs + "ms"));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: resolveResult,
        reject: rejectResult,
        timer,
      });
      try {
        this.child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
        );
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectResult(error);
      }
    });
  }

  clearNotifications() {
    this.notifications = [];
  }

  matchingNotifications(method, predicate = () => true) {
    return this.notifications.filter(
      (note) => note.method === method && predicate(note),
    );
  }

  async stop() {
    const child = this.child;
    if (!child) return;
    failPending(this.pending, new Error("host stopped by harness"));
    try {
      child.kill();
    } catch {
      // The exit event below is the authoritative cleanup signal.
    }
    await Promise.race([this.exitPromise, delay(3_000)]);
    if (!this.exited) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Best effort on platforms without SIGKILL semantics.
      }
      await Promise.race([this.exitPromise, delay(3_000)]);
    }
    this.stdoutReader?.close();
    this.stdoutReader = null;
    this.child = null;
    if (!this.exited) throw new Error("host did not exit during cleanup");
  }

  async restart(protocolVersion = 11) {
    await this.stop();
    await this.start(protocolVersion);
  }
}
