import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

let pythonHostModules;

function loadPythonHostModules() {
  if (pythonHostModules) return pythonHostModules;
  const require = createRequire(join(root, "package.json"));
  const { buildSync } = require("esbuild");
  const dir = mkdtempSync(join(tmpdir(), "pi-python-host-e2e-"));
  buildSync({
    entryPoints: {
      client: join(root, "apps/desktop/electron/main/python-host-client.ts"),
      bridge: join(root, "apps/desktop/electron/main/python-host-bridge.ts"),
    },
    outdir: dir,
    bundle: true,
    platform: "node",
    format: "cjs",
    nodePaths: [join(root, "apps/desktop/node_modules")],
  });
  pythonHostModules = {
    ...require(join(dir, "client.js")),
    ...require(join(dir, "bridge.js")),
  };
  return pythonHostModules;
}

export class PythonHost {
  constructor(pythonExecutable, dataDir, { env = {}, quiet = false } = {}) {
    this.dataDir = dataDir;
    this.pythonExecutable = pythonExecutable || resolvePythonHostExecutable();
    this.env = { ...env };
    this.quiet = quiet;
    this.child = null;
    this.client = null;
    this.bridge = null;
    this.notifications = [];
    this.stderr = "";
    this.exited = false;
    this.exitPromise = Promise.resolve();
    this.authToken = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
  }

  async start() {
    if (this.child) throw new Error("host is already running");
    this.notifications = [];
    this.stderr = "";
    this.exited = false;
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const runtimeDir = join(this.dataDir, "python-host");
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    const socketPath = join(runtimeDir, "host.sock");
    const dbPath = join(runtimeDir, "host.sqlite");
    const child = spawn(this.pythonExecutable, ["-m", "pi_host.server", "--socket", socketPath, "--db", dbPath], {
      cwd: join(root, "apps/python-host"),
      stdio: ["pipe", "ignore", "pipe"],
      env: { ...process.env, ...this.env, PI_DESKTOP_DATA_DIR: this.dataDir },
    });
    this.child = child;
    this.exitPromise = new Promise((resolveExit) => {
      child.once("exit", (code, signal) => {
        this.exited = true;
        resolveExit({ code, signal });
      });
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text) => {
      this.stderr += text;
      if (!this.quiet && process.env.DEBUG_HOST) process.stderr.write(text);
    });
    child.stdin.end(this.authToken + "\n");
    let client;
    try {
      const { PythonHostClient, PythonHostBridge } = loadPythonHostModules();
      client = new PythonHostClient({
        socketPath,
        authToken: this.authToken,
        protoPath: join(root, "packages/host-protocol/proto/agent_host/v1/host.proto"),
        connectTimeoutMs: 45_000,
      });
      await client.connect();
      await client.handshake("electron-main", "pi-desktop-config-sync");
      this.client = client;
      this.bridge = new PythonHostBridge(this.dataDir, client, {
        onExit: (handler) => {
          const listener = (code, signal) => handler({ code, signal, intentional: false });
          child.once("exit", listener);
          return () => child.off("exit", listener);
        },
      });
      this.bridge.onNotification((method, params) => {
        this.notifications.push({ method, params });
        if (this.notifications.length > 2_000) this.notifications.shift();
      });
      child.once("exit", () => {
        this.client = null;
        this.bridge = null;
      });
      return { protocolVersion: 11 };
    } catch (error) {
      client?.close();
      await this.stop();
      throw error;
    }
  }

  async call(method, params = {}) {
    if (!this.bridge) throw new Error("Python Host is not running for " + method);
    return this.bridge.call(method, params);
  }

  clearNotifications() {
    this.notifications = [];
  }

  matchingNotifications(method, predicate = () => true) {
    return this.notifications.filter((note) => note.method === method && predicate(note));
  }

  async stop() {
    await this.bridge?.dispose();
    this.bridge = null;
    this.client?.close();
    this.client = null;
    const child = this.child;
    this.child = null;
    if (!child) return;
    child.kill("SIGTERM");
    await Promise.race([
      this.exitPromise,
      new Promise((resolveExit) => setTimeout(resolveExit, 3_000)),
    ]);
    if (!this.exited) {
      child.kill("SIGKILL");
      await this.exitPromise;
    }
    this.child = null;
  }

  async restart() { await this.stop(); return this.start(); }
}

export function resolvePythonHostExecutable() {
  return process.env.PI_DESKTOP_PYTHON_HOST_BIN || join(root, "apps/python-host/.venv/bin/python");
}
