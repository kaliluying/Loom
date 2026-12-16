import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import type { Readable, Writable } from "node:stream";
import { dirname, join } from "node:path";
import { assertLinuxGlibcSupported } from "./linux-glibc.ts";
import type { LocalHostProcess } from "./local-host-process.ts";
import { PythonHostClient } from "./python-host-client.ts";
import { getModuleDirectory } from "./module-path.ts";
import { startupProfiler } from "./bootstrap/startup-profiler.ts";

export type ProcessExitHandler = (info: {
  code: number | null;
  signal: NodeJS.Signals | null;
  intentional: boolean;
}) => void;

type PythonHostProcessOptions = {
  dataDir: string;
  onStderr?: (text: string) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
};

type PythonHostChild = ChildProcessByStdio<Writable, Readable, Readable>;

function resolvePythonHostRoot(): string {
  const moduleDirectory = getModuleDirectory(import.meta.url);
  const candidates = [
    process.env.LOOM_PYTHON_HOST_ROOT,
    process.resourcesPath ? join(process.resourcesPath, "python-host") : undefined,
    join(moduleDirectory, "../../../../apps/python-host/dist-bundle-mac"),
    join(moduleDirectory, "../../../../apps/python-host/dist-bundle-linux"),
    join(moduleDirectory, "../../../../apps/python-host"),
    join(moduleDirectory, "../../../../../apps/python-host"),
  ];
  const root = candidates.find((candidate) => candidate && existsSync(join(candidate, "pi_host", "server.py")));
  if (!root) throw new Error("Python Host package not found");
  return root;
}

function resolvePythonBinary(root: string): string {
  const candidates = [
    process.env.LOOM_PYTHON_HOST_BIN,
    join(root, ".venv", "bin", "python"),
    join(root, ".venv", "bin", "python3"),
    join(root, "runtime", "bin", "python3"),
    join(root, "runtime", "bin", "python"),
    join(root, "bin", "python3"),
    join(root, "bin", "python"),
    process.resourcesPath ? join(process.resourcesPath, "python-runtime", "bin", "python3") : undefined,
    process.resourcesPath ? join(process.resourcesPath, "python-runtime", "bin", "python") : undefined,
  ];
  const binary = candidates.find((candidate) => candidate && existsSync(candidate));
  if (binary) return binary;
  return "python3";
}

export function resolvePythonHostCommand(args: string[] = []): { command: string; args: string[]; cwd: string } {
  const cwd = resolvePythonHostRoot();
  return { command: resolvePythonBinary(cwd), args, cwd };
}

function resolveBuiltinPluginsDir(): string | null {
  const moduleDirectory = getModuleDirectory(import.meta.url);
  const candidates = [
    process.resourcesPath ? join(process.resourcesPath, "plugins") : undefined,
    join(moduleDirectory, "../../resources/plugins"),
    join(moduleDirectory, "../../../resources/plugins"),
  ];
  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? null;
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

function waitForReadySignal(child: PythonHostChild, fallbackTimeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.reject(
      new Error(`Python Host exited before ready (code=${child.exitCode}, signal=${child.signalCode})`),
    );
  }
  return new Promise((resolve, reject) => {
    let buffer = "";
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.off("exit", onExit);
      child.off("error", onError);
      // Keep draining stdout so the child never blocks on a full pipe.
      child.stdout.resume();
      if (error) reject(error);
      else resolve();
    };
    const onData = (chunk: string) => {
      buffer += chunk;
      if (/(?:^|\r?\n)READY\r?\n/.test(buffer)) {
        finish();
      } else if (buffer.length > 4096) {
        buffer = buffer.slice(-256);
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(new Error(`Python Host exited before ready (code=${code}, signal=${signal})`));
    };
    const onError = (error: Error) => {
      finish(error);
    };
    const timer = setTimeout(() => finish(), fallbackTimeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

/** Owns the Python Host process and its private authenticated gRPC endpoint. */
export class PythonHostProcess implements LocalHostProcess {
  private child: PythonHostChild | null = null;
  private client: PythonHostClient | null = null;
  private disposing = false;
  private readonly exitHandlers = new Set<ProcessExitHandler>();
  private readonly options: PythonHostProcessOptions;

  constructor(options: PythonHostProcessOptions) {
    this.options = options;
  }

  isAvailable(): boolean {
    return this.client?.isAvailable() === true && this.child?.exitCode === null;
  }

  onExit(handler: ProcessExitHandler): () => void {
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  getClient(): PythonHostClient | null {
    return this.client;
  }

  killForSupervisionProbe(): boolean {
    if (process.env.LOOM_SUPERVISION_PROBE !== "1") return false;
    return this.child?.kill("SIGKILL") ?? false;
  }

  async start(): Promise<PythonHostClient> {
    if (this.client?.isAvailable()) return this.client;
    if (process.platform === "win32") {
      throw new Error("The local Python Host supports macOS and Linux only.");
    }
    this.disposing = false;
    assertLinuxGlibcSupported();
    const root = resolvePythonHostRoot();
    const runtimeDir = join(this.options.dataDir, "python-host");
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    chmodSync(runtimeDir, 0o700);
    const socketPath = join(runtimeDir, "host.sock");
    const dbPath = join(runtimeDir, "host.sqlite");

    const authToken = randomBytes(32).toString("hex");
    const pythonBin = resolvePythonBinary(root);
    const builtinPlugins = resolveBuiltinPluginsDir();
    const pythonEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONPATH: root,
      ...(builtinPlugins ? { LOOM_BUILTIN_PLUGINS_DIR: builtinPlugins } : {}),
    };
    delete pythonEnv.PYTHONHOME;
    const binDir = dirname(pythonBin);
    if (existsSync(join(binDir, "..", "lib"))) {
      pythonEnv.VIRTUAL_ENV = dirname(binDir);
      pythonEnv.PATH = `${binDir}:${pythonEnv.PATH || ""}`;
    }
    const endSpawnToConnect = startupProfiler.startSpan("host.pythonSpawnToConnect");
    const child = spawn(
      pythonBin,
      ["-m", "pi_host.server", "--socket", socketPath, "--db", dbPath],
      {
        cwd: root,
        env: pythonEnv,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.child = child;
    child.on("error", (error) => {
      this.options.onStderr?.(`[python-host] spawn error: ${error.message}\n`);
    });
    child.stdin.on("error", () => {
      // Child exited before consuming the bootstrap token; handshake/exit handles reporting.
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text: string) => this.options.onStderr?.(text));
    child.once("exit", (code, signal) => {
      const client = this.client;
      this.client = null;
      client?.close();
      const info = { code, signal, intentional: this.disposing };
      if (!this.disposing) this.options.onExit?.(code, signal);
      for (const handler of this.exitHandlers) {
        try {
          handler(info);
        } catch (error) {
          console.error("[python-host] exit handler threw:", error);
        }
      }
    });
    child.stdin.write(`${authToken}\n`);
    child.stdin.end();

    const readyPromise = waitForReadySignal(child, 1_500);
    const client = new PythonHostClient({ socketPath, authToken, connectTimeoutMs: 10_000 });
    try {
      await readyPromise;
      await client.connect();
      endSpawnToConnect();
      const { capabilities } = await startupProfiler.span("host.handshake", () =>
        client.handshake("electron-main", "loom-python-host"),
      );
      const missing = ["turn.durable-prompt", "sessions.history-window"]
        .filter((capability) => !capabilities?.includes(capability));
      if (missing.length) {
        throw new Error(`Use a matching Python Host: missing capabilities ${missing.join(", ")}`);
      }
      this.client = client;
      return client;
    } catch (error) {
      endSpawnToConnect({ failed: true });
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
