import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { resolveRipgrepBinary } from "@loom/node-host/ripgrep";
import type { LocalHostProcess, LocalHostProcessOptions } from "./local-host-process.ts";
import { getModuleDirectory } from "./module-path.ts";
import { LocalHostClient } from "./local-host-client.ts";
import { NodeHostStartupRejectedError } from "./local-host-errors.ts";
import type { ProcessExitHandler } from "./local-host-process.ts";

const PROTO_RELATIVE_PATH = join("agent_host", "v1", "host.proto");
const COMPUTER_USE_HELPER_RELATIVE_PATH = join(
  "Loom Computer Use.app",
  "Contents",
  "MacOS",
  "LoomComputerUse",
);
const MAX_HELPER_SEARCH_DEPTH = 6;
const DEFAULT_READY_TIMEOUT_MS = 5_000;
const READY_SIGNAL_PATTERN = /(?:^|\r?\n)READY\r?\n/;

const SAFE_CHILD_ENV_KEYS = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TZ",
  "USER",
  "LOGNAME",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "LOOM_HOST_PROTO",
  "LOOM_AGENTS_DIR",
  "LOOM_RG_PATH",
  "LOOM_COMPUTER_USE_HELPER",
  "PI_DESKTOP_PLUGIN_MARKET_URL",
  "LOOM_PLUGIN_MARKET_URL",
] as const;

export type NodeHostUtilityChild = {
  readonly pid: number | undefined;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  postMessage: (message: unknown) => void;
  onExit: (listener: (code: number) => void) => () => void;
  onMessage: (listener: (message: unknown) => void) => () => void;
  onError: (listener: (detail: string) => void) => () => void;
  kill: () => boolean;
};

export type NodeHostForkFn = (
  entryPath: string,
  args: string[],
  options: {
    serviceName: string;
    stdio: "pipe";
    env: Record<string, string>;
  },
) => Promise<NodeHostUtilityChild>;

export type NodeHostProcessOptions = LocalHostProcessOptions & {
  entryPath?: string;
  protoPath?: string;
  readyTimeoutMs?: number;
  forkProcess?: NodeHostForkFn;
};

function resolveNodeHostEntry(explicit?: string): string {
  const moduleDir = getModuleDirectory(import.meta.url);
  const candidates = [
    explicit,
    process.env.LOOM_NODE_HOST_ENTRY,
    join(moduleDir, "node-host-process.js"),
    join(moduleDir, "../../out/main/node-host-process.js"),
    join(moduleDir, "../../../out/main/node-host-process.js"),
  ];
  const entry = candidates.find(
    (candidate): candidate is string => typeof candidate === "string" && existsSync(candidate),
  );
  if (!entry) {
    throw new Error("Node Host utilityProcess entry not found (node-host-process.js)");
  }
  return entry;
}

function resolveNodeHostProtoPath(explicit?: string): string {
  const moduleDir = getModuleDirectory(import.meta.url);
  const resourcesPath = Reflect.get(process, "resourcesPath");
  const candidates = [
    explicit,
    process.env.LOOM_HOST_PROTO,
    typeof resourcesPath === "string"
      ? join(resourcesPath, "host-protocol", PROTO_RELATIVE_PATH)
      : undefined,
    join(moduleDir, "../../../../packages/host-protocol/proto", PROTO_RELATIVE_PATH),
    join(moduleDir, "../../../../../packages/host-protocol/proto", PROTO_RELATIVE_PATH),
  ];
  const resolved = candidates.find(
    (candidate): candidate is string => typeof candidate === "string" && existsSync(candidate),
  );
  if (!resolved) {
    throw new Error(`Node Host protocol file not found: ${PROTO_RELATIVE_PATH}`);
  }
  return resolved;
}

export function resolveComputerUseHelperPathForEnv(options: {
  env?: NodeJS.ProcessEnv;
  moduleDir?: string;
  resourcesPath?: string;
} = {}): string | undefined {
  const env = options.env ?? process.env;
  if (typeof env.LOOM_COMPUTER_USE_HELPER === "string" && env.LOOM_COMPUTER_USE_HELPER.trim()) {
    return env.LOOM_COMPUTER_USE_HELPER.trim();
  }
  const moduleDir = options.moduleDir ?? getModuleDirectory(import.meta.url);
  const rawResourcesPath = options.resourcesPath ?? Reflect.get(process, "resourcesPath");
  const candidates: string[] = [];
  if (typeof rawResourcesPath === "string" && rawResourcesPath.trim()) {
    candidates.push(join(rawResourcesPath.trim(), COMPUTER_USE_HELPER_RELATIVE_PATH));
  }
  let current = resolve(moduleDir);
  for (let depth = 0; depth <= MAX_HELPER_SEARCH_DEPTH; depth += 1) {
    candidates.push(join(current, "native", "computer-use", COMPUTER_USE_HELPER_RELATIVE_PATH));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return candidates.find((candidate) => existsSync(candidate));
}

function buildMinimalChildEnv(dataDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_CHILD_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === "string" && value.length > 0) {
      env[key] = value;
    }
  }
  env.LOOM_DATA_DIR = dataDir;
  const moduleDir = getModuleDirectory(import.meta.url);
  const resourcesPath = Reflect.get(process, "resourcesPath");
  const builtins = [
    typeof resourcesPath === "string" ? join(resourcesPath, "plugins") : undefined,
    join(moduleDir, "../../resources/plugins"),
    join(moduleDir, "../../../resources/plugins"),
  ].find((candidate) => candidate && existsSync(candidate));
  if (builtins) env.LOOM_BUILTIN_PLUGINS_DIR = builtins;
  if (typeof process.env.LOOM_RG_PATH === "string") {
    env.LOOM_RG_PATH = process.env.LOOM_RG_PATH;
  } else {
    const resolvedRg = resolveRipgrepBinary({ env: process.env });
    if (resolvedRg.path && resolvedRg.source === "bundled") {
      env.LOOM_RG_PATH = resolvedRg.path;
    }
  }
  const resolvedHelper = resolveComputerUseHelperPathForEnv({ env: process.env, moduleDir });
  if (resolvedHelper) {
    env.LOOM_COMPUTER_USE_HELPER = resolvedHelper;
  }
  return env;
}

async function defaultForkUtilityProcess(
  entryPath: string,
  args: string[],
  options: {
    serviceName: string;
    stdio: "pipe";
    env: Record<string, string>;
  },
): Promise<NodeHostUtilityChild> {
  const { utilityProcess } = await import("electron");
  const child = utilityProcess.fork(entryPath, args, options);
  return {
    get pid() {
      return child.pid;
    },
    get stdout() {
      return child.stdout;
    },
    get stderr() {
      return child.stderr;
    },
    postMessage: (message) => child.postMessage(message),
    onExit: (listener) => {
      child.on("exit", listener);
      return () => child.off("exit", listener);
    },
    onMessage: (listener) => {
      child.on("message", listener);
      return () => child.off("message", listener);
    },
    onError: (listener) => {
      const wrapped = (type: string, location: string, report: string) => {
        listener(`${type} at ${location}: ${report}`);
      };
      child.on("error", wrapped);
      return () => child.off("error", wrapped);
    },
    kill: () => child.kill(),
  };
}

function waitForChildExit(
  getExited: () => boolean,
  subscribeExit: (listener: (code: number) => void) => () => void,
  timeoutMs: number,
): Promise<void> {
  if (getExited()) return Promise.resolve();
  return new Promise<void>((resolveWait) => {
    let settled = false;
    let unsubscribe: () => void = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe();
      resolveWait();
    };

    timer = setTimeout(finish, timeoutMs);
    unsubscribe = subscribeExit(() => finish());
    if (getExited()) finish();
  });
}

function waitForNodeHostReady(
  child: NodeHostUtilityChild,
  timeoutMs: number,
  getStderr: () => string,
  getExited: () => { exited: boolean; code: number | null },
): Promise<void> {
  const initialState = getExited();
  if (initialState.exited) {
    const tail = getStderr().trim();
    return Promise.reject(
      new Error(
        `Node Host exited before becoming ready (code=${initialState.code})${tail ? `: ${tail}` : ""}`,
      ),
    );
  }

  return new Promise<void>((resolveReady, rejectReady) => {
    let settled = false;
    let buffer = "";
    let unsubMessage: () => void = () => {};
    let unsubExit: () => void = () => {};
    let unsubError: () => void = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;

    const onStdout = (chunk: string | Buffer) => {
      buffer = (buffer + chunk.toString()).slice(-512);
      if (READY_SIGNAL_PATTERN.test(buffer)) {
        finish();
      }
    };

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      unsubMessage();
      unsubExit();
      unsubError();
      child.stdout?.off("data", onStdout);
      child.stdout?.resume();
      if (err) rejectReady(err);
      else resolveReady();
    };

    unsubMessage = child.onMessage((message) => {
      if (
        message &&
        typeof message === "object" &&
        Reflect.get(message, "type") === "ready"
      ) {
        finish();
      } else if (
        message &&
        typeof message === "object" &&
        Reflect.get(message, "type") === "startup-error" &&
        Reflect.get(message, "code") === "unsafe-profile"
      ) {
        finish(new NodeHostStartupRejectedError());
      }
    });

    unsubExit = child.onExit((code) => {
      const tail = getStderr().trim();
      finish(
        new Error(
          `Node Host exited before becoming ready (code=${code})${tail ? `: ${tail}` : ""}`,
        ),
      );
    });

    unsubError = child.onError((detail) => {
      finish(new Error(`Node Host utilityProcess error: ${detail}`));
    });

    child.stdout?.on("data", onStdout);

    timer = setTimeout(() => {
      const tail = getStderr().trim();
      finish(
        new Error(
          `Timed out waiting ${timeoutMs}ms for Node Host readiness${tail ? `: ${tail}` : ""}`,
        ),
      );
    }, timeoutMs);
  });
}

/**
 * Owns the Electron `utilityProcess` Node Local Host and its private authenticated gRPC endpoint.
 */
export class NodeHostProcess implements LocalHostProcess {
  private child: NodeHostUtilityChild | null = null;
  private childPid: number | undefined;
  private exited = false;
  private lastExitCode: number | null = null;
  private exitUnsub: (() => void) | null = null;
  private errorUnsub: (() => void) | null = null;
  private stderrUnsub: (() => void) | null = null;
  private client: LocalHostClient | null = null;
  private startPromise: Promise<LocalHostClient> | null = null;
  private disposing = false;
  private readonly exitHandlers = new Set<ProcessExitHandler>();
  private readonly options: NodeHostProcessOptions;

  constructor(options: NodeHostProcessOptions) {
    this.options = options;
  }

  getPid(): number | undefined {
    if (this.exited || !this.child) return undefined;
    return this.child.pid ?? this.childPid;
  }

  isAvailable(): boolean {
    return this.client?.isAvailable() === true && this.child !== null && !this.exited;
  }

  onExit(handler: ProcessExitHandler): () => void {
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  getClient(): LocalHostClient | null {
    return this.client;
  }

  killForSupervisionProbe(): boolean {
    if (process.env.LOOM_SUPERVISION_PROBE !== "1") return false;
    const pid = this.getPid();
    if (!pid) return false;
    try {
      process.kill(pid, "SIGKILL");
      return true;
    } catch {
      return false;
    }
  }

  private detachChildListeners(): void {
    this.exitUnsub?.();
    this.exitUnsub = null;
    this.errorUnsub?.();
    this.errorUnsub = null;
    this.stderrUnsub?.();
    this.stderrUnsub = null;
  }

  start(): Promise<LocalHostClient> {
    if (this.client?.isAvailable() && !this.exited) {
      return Promise.resolve(this.client);
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    const activeStart = this.performStart().finally(() => {
      if (this.startPromise === activeStart) {
        this.startPromise = null;
      }
    });
    this.startPromise = activeStart;
    return activeStart;
  }

  private async performStart(): Promise<LocalHostClient> {
    if (process.platform === "win32") {
      throw new Error("The local Node Host supports macOS and Linux only.");
    }

    this.disposing = false;
    this.exited = false;
    this.lastExitCode = null;
    this.detachChildListeners();

    const entryPath = resolveNodeHostEntry(this.options.entryPath);
    const protoPath = resolveNodeHostProtoPath(this.options.protoPath);
    const runtimeDir = join(this.options.dataDir, "python-host");
    // Only initialize missing directories; leave pre-existing permissions intact so Node Host
    // fails closed if another actor loosened directory permissions.
    if (!existsSync(runtimeDir)) {
      mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    }
    const socketPath = join(runtimeDir, "host.sock");
    const dbPath = join(runtimeDir, "host.sqlite");

    const authToken = randomBytes(32).toString("hex");
    const networkProxy = await this.options.resolveNetworkProxy?.();
    const forkProcess = this.options.forkProcess ?? defaultForkUtilityProcess;
    const child = await forkProcess(
      entryPath,
      ["--socket", socketPath, "--db", dbPath, "--proto", protoPath],
      {
        serviceName: "loom-node-host",
        stdio: "pipe",
        env: buildMinimalChildEnv(this.options.dataDir),
      },
    );

    this.child = child;
    this.childPid = child.pid;
    let stderrTail = "";
    const onStderrData = (chunk: string | Buffer) => {
      const text = chunk.toString();
      stderrTail = (stderrTail + text).slice(-8_000);
      this.options.onStderr?.(text);
    };
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", onStderrData);
    this.stderrUnsub = () => {
      child.stderr?.off("data", onStderrData);
    };

    this.errorUnsub = child.onError((detail) => {
      stderrTail = (stderrTail + `\n${detail}`).slice(-8_000);
      this.options.onStderr?.(`[node-host] process error: ${detail}\n`);
    });

    this.exitUnsub = child.onExit((code) => {
      this.exited = true;
      this.lastExitCode = code;
      const client = this.client;
      this.client = null;
      client?.close();
      this.detachChildListeners();
      const info = { code, signal: null, intentional: this.disposing };
      if (!this.disposing) this.options.onExit?.(code, null);
      for (const handler of this.exitHandlers) {
        try {
          handler(info);
        } catch (error) {
          console.error("[node-host] exit handler threw:", error);
        }
      }
    });

    let client: LocalHostClient | null = null;
    try {
      if (this.disposing) {
        throw new Error("Node Host startup aborted by dispose()");
      }

      const readyPromise = waitForNodeHostReady(
        child,
        this.options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
        () => stderrTail,
        () => ({ exited: this.exited, code: this.lastExitCode }),
      );
      readyPromise.catch(() => {});

      child.postMessage({
        type: "bootstrap",
        authToken,
        ...(networkProxy
          ? {
              networkProxy: networkProxy.settings,
              ...(networkProxy.systemProxyRelayUrl
                ? { systemProxyRelayUrl: networkProxy.systemProxyRelayUrl }
                : {}),
            }
          : {}),
      });

      client = new LocalHostClient({
        socketPath,
        authToken,
        protoPath,
        connectTimeoutMs: 10_000,
      });

      await readyPromise;
      if (this.disposing) {
        throw new Error("Node Host startup aborted by dispose()");
      }
      this.childPid = child.pid ?? this.childPid;

      await client.connect();
      if (this.disposing) {
        throw new Error("Node Host startup aborted by dispose()");
      }

      const handshake = await client.handshake("electron-main", "loom-node-host");
      if (this.disposing) {
        throw new Error("Node Host startup aborted by dispose()");
      }
      if (handshake.protocolVersion !== 1) {
        throw new Error(`Unexpected Node Host protocol version: ${handshake.protocolVersion}`);
      }
      const missing = ["turn.durable-prompt", "sessions.history-window"].filter(
        (capability) => !handshake.capabilities?.includes(capability),
      );
      if (missing.length > 0) {
        throw new Error(`Use a matching Node Host: missing capabilities ${missing.join(", ")}`);
      }
      this.client = client;
      return client;
    } catch (error) {
      client?.close();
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
    const pid = child?.pid ?? this.childPid;
    this.child = null;

    if (!child || this.exited) {
      this.detachChildListeners();
      return;
    }

    try {
      child.postMessage({ type: "shutdown" });
    } catch {
      // Child may already be closing.
    }
    await waitForChildExit(() => this.exited, (listener) => child.onExit(listener), 2_000);
    if (!this.exited && pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Process already exited.
      }
      try {
        child.kill();
      } catch {
        // Child may already have exited.
      }
      await waitForChildExit(() => this.exited, (listener) => child.onExit(listener), 500);
    }

    this.detachChildListeners();
  }
}
