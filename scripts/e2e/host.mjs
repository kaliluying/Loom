import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(join(root, "package.json"));
const { buildSync } = require("esbuild");
const dir = join(root, "apps/desktop/out/test-host");
buildSync({
  entryPoints: {
    client: join(root, "apps/desktop/electron/main/local-host-client.ts"),
    bridge: join(root, "apps/desktop/electron/main/local-host-bridge.ts"),
  },
  outdir: dir,
  bundle: true,
  platform: "node",
  format: "cjs",
  outExtension: { ".js": ".cjs" },
  nodePaths: [join(root, "apps/desktop/node_modules")],
});
const { LocalHostClient } = require(join(dir, "client.cjs"));
const { LocalHostBridge } = require(join(dir, "bridge.cjs"));

export function resolveNodeHostExecutable() {
  return process.execPath;
}
export const resolveLocalHostExecutable = resolveNodeHostExecutable;

export class LocalHost {
  constructor(_nodeExecutable, dataDir, { env = {}, quiet = false } = {}) {
    this.dataDir = dataDir;
    this.env = { ...env };
    this.quiet = quiet;
    this.child = null;
    this.client = null;
    this.bridge = null;
    this.notifications = [];
    this.stderr = "";
    this.exited = false;
    this.exitPromise = Promise.resolve();
    this.authToken = randomBytes(32).toString("hex");
    this.socketPath = null;
    this.socketDir = null;
  }

  async start() {
    if (this.child) throw new Error("Host is already running");
    this.notifications = [];
    this.stderr = "";
    this.exited = false;
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const runtimeDir = join(this.dataDir, "python-host");
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    const socketDir = process.platform === "win32"
      ? runtimeDir
      : join("/tmp", `loom-${randomBytes(6).toString("hex")}`);
    if (process.platform !== "win32") mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    const socketPath = join(socketDir, "host.sock");
    this.socketPath = socketPath;
    this.socketDir = socketDir;
    const dbPath = join(runtimeDir, "host.sqlite");
    const protoPath = join(root, "packages/host-protocol/proto/agent_host/v1/host.proto");
    const child = spawn(process.execPath, [join(root, "apps/node-host/dist/cli.js"), "--socket", socketPath, "--db", dbPath, "--proto", protoPath], {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...this.env, LOOM_DATA_DIR: this.dataDir, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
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
      this.stderr = (this.stderr + text).slice(-8_000);
      if (!this.quiet && process.env.DEBUG_HOST) process.stderr.write(text);
    });
    child.stdin.end(`${this.authToken}\n`);
    const client = new LocalHostClient({ socketPath, authToken: this.authToken, protoPath, connectTimeoutMs: 45_000 });
    try {
      await Promise.race([
        client.connect(),
        this.exitPromise.then(({ code, signal }) => {
          throw new Error(`Local Host exited during startup (code=${code}, signal=${signal}): ${this.stderr}`);
        }),
      ]);
      await client.handshake("electron-main", "loom-e2e");
      this.client = client;
      this.bridge = new LocalHostBridge(this.dataDir, client, {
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
      child.once("exit", () => { this.client = null; this.bridge = null; });
      return { protocolVersion: 1 };
    } catch (error) {
      client.close();
      await this.stop();
      throw error;
    }
  }

  async call(method, params = {}) {
    if (!this.bridge) throw new Error(`Local Host is not running for ${method}`);
    return this.bridge.call(method, params);
  }

  clearNotifications() { this.notifications = []; }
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
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const timeout = new Promise((resolveExit) => setTimeout(resolveExit, 3_000));
    await Promise.race([this.exitPromise, timeout]);
    if (!this.exited) { child.kill("SIGKILL"); await this.exitPromise; }
    if (this.socketPath) rmSync(this.socketPath, { force: true });
    this.socketPath = null;
    if (this.socketDir && process.platform !== "win32") rmSync(this.socketDir, { recursive: true, force: true });
    this.socketDir = null;
  }

  async restart() { await this.stop(); return this.start(); }
}
