import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ComputerUseErrorCode, ComputerUseWireCommand } from "@loom/shared";

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 2_000;
const HELPER_BUNDLE_RELATIVE = join(
  "Loom Computer Use.app",
  "Contents",
  "MacOS",
  "LoomComputerUse",
);

export type ComputerUseWireError = {
  code: ComputerUseErrorCode | string;
  message: string;
  hint?: string;
};

export type ComputerUseWireResponse =
  | { id: string; ok: true; data: Record<string, unknown> }
  | { id: string; ok: false; error: ComputerUseWireError };

export class ComputerUseClientError extends Error {
  readonly code: ComputerUseErrorCode | string;
  readonly hint?: string;

  constructor(code: ComputerUseErrorCode | string, message: string, hint?: string) {
    super(message);
    this.name = "ComputerUseClientError";
    this.code = code;
    this.hint = hint;
  }
}

export type ComputerUseClientOptions = {
  hostDataDir: string;
  platform?: NodeJS.Platform;
  resourcesPath?: string;
  repoRoot?: string;
  helperPathOverride?: string;
  socketPathOverride?: string;
  requestTimeoutMs?: number;
  connectTimeoutMs?: number;
};

const MAX_HELPER_SEARCH_DEPTH = 6;

function isExecutableFile(candidate: string): boolean {
  try {
    return existsSync(candidate) && statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function appendUpwardHelperCandidates(
  candidates: string[],
  startDir: string,
  seen: Set<string>,
): void {
  let current = resolve(startDir);
  for (let depth = 0; depth <= MAX_HELPER_SEARCH_DEPTH; depth += 1) {
    if (!seen.has(current)) {
      seen.add(current);
      candidates.push(join(current, "native", "computer-use", HELPER_BUNDLE_RELATIVE));
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

export function resolveComputerUseHelperPath(options: {
  helperPathOverride?: string;
  resourcesPath?: string;
  repoRoot?: string;
  searchStartDir?: string;
  cwd?: string;
}): string | null {
  const candidates: string[] = [];
  const envOverride = options.helperPathOverride ?? process.env.LOOM_COMPUTER_USE_HELPER;
  if (envOverride && envOverride.trim()) {
    candidates.push(resolve(envOverride.trim()));
  }
  const resourcesPath =
    options.resourcesPath ??
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath && resourcesPath.trim()) {
    candidates.push(join(resourcesPath.trim(), HELPER_BUNDLE_RELATIVE));
  }
  if (options.repoRoot) {
    candidates.push(join(options.repoRoot, "native", "computer-use", HELPER_BUNDLE_RELATIVE));
  } else {
    const seen = new Set<string>();
    const startDir = options.searchStartDir ?? dirname(fileURLToPath(import.meta.url));
    appendUpwardHelperCandidates(candidates, startDir, seen);
    const cwd = options.cwd ?? process.cwd();
    if (cwd && cwd.trim()) {
      appendUpwardHelperCandidates(candidates, cwd, seen);
    }
  }

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function deriveComputerUseSocketPath(
  hostDataDir: string,
  resolvedBinaryPath: string,
  socketPathOverride?: string,
): string {
  const override = socketPathOverride ?? process.env.LOOM_COMPUTER_USE_SOCKET;
  if (override && override.trim()) {
    return resolve(override.trim());
  }
  const hash = createHash("sha1").update(resolve(resolvedBinaryPath)).digest("hex").slice(0, 8);
  return join(hostDataDir, `computer-use-${hash}.sock`);
}

type PendingRequest = {
  resolve: (data: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
};

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

function tryConnect(socketPath: string): Promise<Socket> {
  return new Promise((resolveSocket, rejectSocket) => {
    const socket = createConnection(socketPath);
    const onError = (err: Error) => {
      socket.destroy();
      rejectSocket(err);
    };
    socket.once("error", onError);
    socket.once("connect", () => {
      socket.off("error", onError);
      resolveSocket(socket);
    });
  });
}

function isScriptHelper(binaryPath: string): boolean {
  return binaryPath.endsWith(".mjs") || binaryPath.endsWith(".js") || binaryPath.endsWith(".cjs");
}

export class ComputerUseClient {
  private readonly hostDataDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly resourcesPath?: string;
  private readonly repoRoot?: string;
  private readonly helperPathOverride?: string;
  private readonly socketPathOverride?: string;
  private readonly requestTimeoutMs: number;
  private readonly connectTimeoutMs: number;

  private socket: Socket | null = null;
  private child: ChildProcess | null = null;
  private connectPromise: Promise<Socket> | null = null;
  private restartPromise: Promise<boolean> | null = null;
  private lineBuffer = "";
  private readonly pending = new Map<string, PendingRequest>();
  private disposed = false;

  constructor(options: ComputerUseClientOptions) {
    this.hostDataDir = options.hostDataDir;
    this.platform = options.platform ?? process.platform;
    this.resourcesPath = options.resourcesPath;
    this.repoRoot = options.repoRoot;
    this.helperPathOverride = options.helperPathOverride;
    this.socketPathOverride = options.socketPathOverride;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  }

  isSupported(): boolean {
    if (this.platform === "darwin") return true;
    // Allow isolated test overrides to exercise the UDS contract on any OS.
    return Boolean(
      (this.socketPathOverride ?? process.env.LOOM_COMPUTER_USE_SOCKET)?.trim() ||
      (this.helperPathOverride ?? process.env.LOOM_COMPUTER_USE_HELPER)?.trim(),
    );
  }

  getHelperPath(): string | null {
    return resolveComputerUseHelperPath({
      helperPathOverride: this.helperPathOverride,
      resourcesPath: this.resourcesPath,
      repoRoot: this.repoRoot,
    });
  }

  getSocketPath(): string | null {
    const override = this.socketPathOverride ?? process.env.LOOM_COMPUTER_USE_SOCKET;
    if (override && override.trim()) return resolve(override.trim());
    const helperPath = this.getHelperPath();
    if (!helperPath) return null;
    return deriveComputerUseSocketPath(this.hostDataDir, helperPath);
  }

  hasPendingRequests(): boolean {
    return this.pending.size > 0;
  }

  private rejectAllPending(error: Error): void {
    for (const entry of this.pending.values()) {
      entry.cleanup();
      entry.reject(error);
    }
    this.pending.clear();
  }

  private attachSocket(socket: Socket): void {
    this.socket = socket;
    this.lineBuffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.lineBuffer += chunk;
      let newlineIndex = this.lineBuffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = this.lineBuffer.slice(0, newlineIndex).trim();
        this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1);
        if (line) this.handleLine(line);
        newlineIndex = this.lineBuffer.indexOf("\n");
      }
    });
    socket.on("close", () => {
      if (this.socket === socket) this.socket = null;
      this.rejectAllPending(new ComputerUseClientError("helper_unavailable", "Computer Use helper connection closed"));
    });
    socket.on("error", (err) => {
      if (this.socket === socket) this.socket = null;
      this.rejectAllPending(new ComputerUseClientError("helper_unavailable", `Computer Use helper socket error: ${err.message}`));
    });
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const response = parsed as Partial<ComputerUseWireResponse>;
    if (typeof response.id !== "string") return;
    const pending = this.pending.get(response.id);
    if (!pending) return;
    this.pending.delete(response.id);
    pending.cleanup();
    if (response.ok === true) {
      pending.resolve((response.data && typeof response.data === "object") ? response.data : {});
      return;
    }
    const errObj = "error" in response ? response.error : undefined;
    pending.reject(
      new ComputerUseClientError(
        errObj?.code ?? "internal",
        errObj?.message ?? "Computer Use helper returned an error",
        errObj?.hint,
      ),
    );
  }

  private spawnHelper(helperPath: string, socketPath: string): void {
    if (this.child && this.child.exitCode === null && !this.child.killed) return;
    const args = ["--socket", socketPath];
    const cmd = isScriptHelper(helperPath) ? process.execPath : helperPath;
    const spawnArgs = isScriptHelper(helperPath) ? [helperPath, ...args] : args;
    const child = spawn(cmd, spawnArgs, {
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        ...process.env,
        LOOM_COMPUTER_USE_SOCKET: socketPath,
      },
    });
    child.unref();
    child.once("exit", () => {
      if (this.child === child) this.child = null;
    });
    child.once("error", () => {
      if (this.child === child) this.child = null;
    });
    this.child = child;
  }

  private async ensureConnected(signal?: AbortSignal): Promise<Socket> {
    while (this.restartPromise) {
      await this.restartPromise;
    }
    if (this.disposed) {
      throw new ComputerUseClientError("helper_unavailable", "Computer Use client is disposed");
    }
    if (!this.isSupported()) {
      throw new ComputerUseClientError("unsupported_platform", `Computer Use is not supported on ${this.platform}`);
    }
    if (this.socket && !this.socket.destroyed) return this.socket;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = (async () => {
      const explicitSocket = (this.socketPathOverride ?? process.env.LOOM_COMPUTER_USE_SOCKET)?.trim();
      const helperPath = this.getHelperPath();
      if (explicitSocket) {
        try {
          const sock = await tryConnect(resolve(explicitSocket));
          this.attachSocket(sock);
          return sock;
        } catch (err) {
          if (!helperPath) {
            throw new ComputerUseClientError(
              "helper_unavailable",
              `Computer Use socket unavailable at ${explicitSocket}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
      if (!helperPath) {
        throw new ComputerUseClientError(
          "helper_unavailable",
          "Loom Computer Use helper binary was not found",
        );
      }
      const socketPath = deriveComputerUseSocketPath(this.hostDataDir, helperPath, this.socketPathOverride);
      try {
        const sock = await tryConnect(socketPath);
        this.attachSocket(sock);
        return sock;
      } catch {
        this.spawnHelper(helperPath, socketPath);
      }
      const deadline = Date.now() + this.connectTimeoutMs;
      let lastError: unknown;
      while (Date.now() < deadline) {
        if (signal?.aborted) {
          throw new ComputerUseClientError("internal", "Computer Use connection aborted");
        }
        if (this.disposed) {
          throw new ComputerUseClientError("helper_unavailable", "Computer Use client is disposed");
        }
        try {
          const sock = await tryConnect(socketPath);
          this.attachSocket(sock);
          return sock;
        } catch (err) {
          lastError = err;
          await sleep(50);
        }
      }
      throw new ComputerUseClientError(
        "helper_unavailable",
        `Timed out waiting for Computer Use helper socket: ${lastError instanceof Error ? lastError.message : "unknown"}`,
      );
    })();

    try {
      return await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  async send(
    cmd: ComputerUseWireCommand,
    args?: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<Record<string, unknown>> {
    if (options?.signal?.aborted) {
      throw new ComputerUseClientError("internal", `Computer Use command ${cmd} cancelled`);
    }
    while (this.restartPromise) {
      await this.restartPromise;
    }
    const socket = await this.ensureConnected(options?.signal);
    const id = randomUUID();
    const timeoutMs = options?.timeoutMs ?? this.requestTimeoutMs;
    const payload = JSON.stringify(args ? { id, cmd, args } : { id, cmd }) + "\n";

    return new Promise<Record<string, unknown>>((resolveReq, rejectReq) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const onTimeout = () => {
        this.pending.delete(id);
        finish(() => rejectReq(new ComputerUseClientError("internal", `Computer Use command ${cmd} timed out after ${timeoutMs}ms`)));
      };
      const onAbort = () => {
        this.pending.delete(id);
        finish(() => rejectReq(new ComputerUseClientError("internal", `Computer Use command ${cmd} aborted`)));
      };
      const timer = setTimeout(onTimeout, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        options?.signal?.removeEventListener("abort", onAbort);
      };
      if (options?.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
      this.pending.set(id, {
        resolve: (data) => finish(() => resolveReq(data)),
        reject: (err) => finish(() => rejectReq(err)),
        cleanup,
      });
      socket.write(payload, (err) => {
        if (err) {
          this.pending.delete(id);
          finish(() => rejectReq(new ComputerUseClientError("helper_unavailable", `Failed to write to Computer Use helper: ${err.message}`)));
        }
      });
    });
  }

  async restart(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.restartPromise) return this.restartPromise;
    if (this.pending.size > 0) return false;
    this.restartPromise = this.stopConnection()
      .then(() => true)
      .finally(() => {
        this.restartPromise = null;
      });
    return this.restartPromise;
  }

  async shutdown(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    while (this.restartPromise) {
      await this.restartPromise;
    }
    await this.stopConnection();
  }

  private async stopConnection(): Promise<void> {
    const activeSocket = this.socket;
    const activeChild = this.child;
    if (activeSocket && !activeSocket.destroyed) {
      try {
        const id = randomUUID();
        await new Promise<void>((res) => {
          const timer = setTimeout(res, Math.min(500, DEFAULT_SHUTDOWN_TIMEOUT_MS));
          this.pending.set(id, {
            resolve: () => {
              clearTimeout(timer);
              res();
            },
            reject: () => {
              clearTimeout(timer);
              res();
            },
            cleanup: () => clearTimeout(timer),
          });
          activeSocket.write(JSON.stringify({ id, cmd: "shutdown" }) + "\n", () => undefined);
        });
      } catch {
        // Ignore shutdown write errors when closing.
      }
      if (!activeSocket.destroyed) {
        await new Promise<void>((res) => {
          const timer = setTimeout(res, 250);
          activeSocket.once("close", () => {
            clearTimeout(timer);
            res();
          });
          activeSocket.destroy();
        });
      }
    }
    if (this.socket === activeSocket) {
      this.socket = null;
    }
    this.rejectAllPending(new ComputerUseClientError("helper_unavailable", "Computer Use client shut down"));

    if (activeChild && activeChild.exitCode === null && !activeChild.killed) {
      await new Promise<void>((res) => {
        const timer = setTimeout(() => {
          try {
            activeChild.kill("SIGTERM");
          } catch {
            // Ignore kill failures on already-exited processes.
          }
          res();
        }, DEFAULT_SHUTDOWN_TIMEOUT_MS);
        activeChild.once("exit", () => {
          clearTimeout(timer);
          res();
        });
      });
    }
    if (this.child === activeChild) {
      this.child = null;
    }
  }
}
