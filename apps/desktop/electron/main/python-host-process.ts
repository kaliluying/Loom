import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { join } from "node:path";
import { PythonHostClient } from "./python-host-client";
import { getModuleDirectory } from "./module-path";

type PythonHostProcessOptions = {
  dataDir: string;
  onStderr?: (text: string) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
};

type PythonHostChild = ChildProcessByStdio<Writable, null, Readable>;

function resolvePythonHostRoot(): string {
  const moduleDirectory = getModuleDirectory(import.meta.url);
  const candidates = [
    process.env.PI_DESKTOP_PYTHON_HOST_ROOT,
    process.resourcesPath ? join(process.resourcesPath, "python-host") : undefined,
    join(moduleDirectory, "../../../../apps/python-host"),
  ];
  const root = candidates.find((candidate) => candidate && existsSync(join(candidate, "pi_host", "server.py")));
  if (!root) throw new Error("Python Host package not found");
  return root;
}

function resolvePythonBinary(root: string): string {
  const candidates = [
    process.env.PI_DESKTOP_PYTHON_HOST_BIN,
    join(root, ".venv", "bin", "python"),
    join(root, ".venv", "Scripts", "python.exe"),
  ];
  const binary = candidates.find((candidate) => candidate && existsSync(candidate));
  if (binary) return binary;
  return process.platform === "win32" ? "python.exe" : "python3";
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Owns the Python Host process and its private authenticated gRPC endpoint. */
export class PythonHostProcess {
  private child: PythonHostChild | null = null;
  private client: PythonHostClient | null = null;
  private disposing = false;
  private readonly options: PythonHostProcessOptions;

  constructor(options: PythonHostProcessOptions) {
    this.options = options;
  }

  isAvailable(): boolean {
    return this.client?.isAvailable() === true && this.child?.exitCode === null;
  }

  getClient(): PythonHostClient | null {
    return this.client;
  }

  async start(): Promise<PythonHostClient> {
    if (this.client?.isAvailable()) return this.client;
    this.disposing = false;
    const root = resolvePythonHostRoot();
    const runtimeDir = join(this.options.dataDir, "python-host");
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    chmodSync(runtimeDir, 0o700);
    const socketPath = join(runtimeDir, "host.sock");
    const dbPath = join(runtimeDir, "host.sqlite");
    const authToken = randomBytes(32).toString("hex");
    const child = spawn(
      resolvePythonBinary(root),
      ["-m", "pi_host.server", "--socket", socketPath, "--db", dbPath],
      {
        cwd: root,
        env: { ...process.env, PYTHONPATH: root },
        stdio: ["pipe", "ignore", "pipe"],
      },
    );
    this.child = child;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text: string) => this.options.onStderr?.(text));
    child.once("exit", (code, signal) => {
      const client = this.client;
      this.client = null;
      client?.close();
      if (!this.disposing) this.options.onExit?.(code, signal);
    });
    child.stdin.write(`${authToken}\n`);

    const client = new PythonHostClient({ socketPath, authToken, connectTimeoutMs: 10_000 });
    try {
      await client.connect();
      await client.handshake("electron-main", "pi-desktop-python-host");
      this.client = client;
      return client;
    } catch (error) {
      client.close();
      await this.dispose();
      throw error;
    }
  }

  async dispose(): Promise<void> {
    this.disposing = true;
    const client = this.client;
    this.client = null;
    client?.close();
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await waitForExit(child, 2_000);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await waitForExit(child, 500);
  }
}
