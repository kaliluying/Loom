import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { buildShellEnv, resolveLoginPath } from "./shell-env.js";
import type { NodeHostStore } from "./store.js";

export type ShellToolContent = { kind: string; text: string; json: string };

export type ShellWorkerResult = {
  status: "succeeded" | "failed" | "cancelled";
  errorCode: "" | "TOOL_FAILED" | "TOOL_TIMEOUT" | "TOOL_ABORTED";
  exitCode: number;
  cwd: string;
  content: ShellToolContent[];
  truncated: boolean;
};

export type ShellWorkerCommandArgs = {
  command: string;
  timeoutMs: number;
  loginShell: boolean;
  maxOutputBytes?: number;
};

export type ShellWorkerPoolOptions = {
  idleTimeoutMs?: number;
  maxWorkers?: number;
  terminationGraceMs?: number;
  platform?: NodeJS.Platform;
  resolvePath?: () => Promise<string | undefined>;
};

export type ShellWorkerPoolStats = {
  activeWorkers: number;
  hits: number;
  fallbacks: number;
  recycles: number;
  spawns: number;
};

const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_WORKERS = 16;
const DEFAULT_TERMINATION_GRACE_MS = 1_000;
const DEFAULT_MAX_OUTPUT_BYTES = 96 * 1024;
const FAST_PATH_MAX_TIMEOUT_MS = 120_000;
const MAX_FAST_PATH_COMMAND_BYTES = 16 * 1024;
const MAX_SENTINEL_TRAILER_BYTES = 8 * 1024;

// Commands that may alter persistent shell state, run interactively/long-term,
// spawn background jobs, use non-trivial redirections/heredocs, or exit the shell.
const RISKY_COMMAND_PATTERN =
  /(?:^|[;\n|&({]\s*)(?:exec|exit|trap|set|shopt|ulimit|umask|readonly|declare|typeset|alias|unalias|enable|builtin|source|eval|nohup|disown|setsid|bg|fg|jobs|coproc|sleep|while|until|select|ssh|scp|sftp|rsync|sudo|su|vim|vi|nvim|nano|emacs|less|more|top|htop|watch|read|irb|python3?\s+-i|node\s+-i|psql|mysql)\b/;
const NON_TRIVIAL_REDIRECT_PATTERN = /<<|[0-9]+>(?!&[12]\b)(?!\/dev\/null\b)|<>/;
const TAIL_FOLLOW_PATTERN = /\btail\s+(?:-[A-Za-z]*f|--follow)\b/;
const SOURCE_DOT_PATTERN = /(?:^|[;\n|&({]\s*)\.\s+/;
const BACKGROUND_AMPERSAND_PATTERN = /(?:^|[^&<>0-9])&(?!&|>)/;

export function shouldUsePersistentShellWorker(
  command: string,
  options: { loginShell?: boolean; timeoutMs?: number; platform?: NodeJS.Platform },
): boolean {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return false;
  if (options.loginShell === true) return false;
  if (typeof options.timeoutMs === "number" && options.timeoutMs > FAST_PATH_MAX_TIMEOUT_MS) {
    return false;
  }
  if (!command || command.includes("\0")) return false;
  if (Buffer.byteLength(command, "utf8") > MAX_FAST_PATH_COMMAND_BYTES) return false;
  if (RISKY_COMMAND_PATTERN.test(command)) return false;
  if (SOURCE_DOT_PATTERN.test(command)) return false;
  if (TAIL_FOLLOW_PATTERN.test(command)) return false;
  if (NON_TRIVIAL_REDIRECT_PATTERN.test(command)) return false;
  if (BACKGROUND_AMPERSAND_PATTERN.test(command)) return false;
  return true;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function killGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process already exited.
    }
  }
}

function longestPrefixSuffixLength(buf: Buffer, marker: Buffer): number {
  const maxCheck = Math.min(buf.length, marker.length - 1);
  for (let len = maxCheck; len > 0; len -= 1) {
    let matched = true;
    const offset = buf.length - len;
    for (let i = 0; i < len; i += 1) {
      if (buf[offset + i] !== marker[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return len;
  }
  return 0;
}

function parseStdoutTrailer(trailer: Buffer): { exitCode: number; cwd: string } | null {
  const nlIndex = trailer.indexOf(0x0a);
  if (nlIndex === -1) return null;
  const line = trailer.subarray(0, nlIndex).toString("utf8");
  const stripped = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (!stripped.endsWith("__")) return null;
  const inner = stripped.slice(0, -2);
  const sep = inner.indexOf("__");
  if (sep === -1) return null;
  const codePart = inner.slice(0, sep);
  if (!/^\d+$/.test(codePart)) return null;
  return { exitCode: Number(codePart), cwd: inner.slice(sep + 2) };
}

function isStderrTrailerComplete(trailer: Buffer): boolean {
  const nlIndex = trailer.indexOf(0x0a);
  if (nlIndex === -1) return false;
  const line = trailer.subarray(0, nlIndex).toString("utf8");
  const stripped = line.endsWith("\r") ? line.slice(0, -1) : line;
  return stripped === "";
}

type ActiveExecution = {
  onStdout: (data: Buffer) => void;
  onStderr: (data: Buffer) => void;
  onExit: (reason: "exit" | "error") => void;
};

type WorkerEntry = {
  key: string;
  sessionId: string;
  root: string;
  child: ChildProcessWithoutNullStreams;
  busy: boolean;
  disposed: boolean;
  lastUsedAt: number;
  idleTimer: NodeJS.Timeout | null;
  active: ActiveExecution | null;
  exitPromise: Promise<void>;
  disposePromise: Promise<void> | null;
};

function poolKey(sessionId: string, root: string): string {
  return `${sessionId}\0${root}`;
}

export class ShellWorkerPool {
  private readonly workers = new Map<string, WorkerEntry>();
  private readonly idleTimeoutMs: number;
  private readonly maxWorkers: number;
  private readonly terminationGraceMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly resolvePathFn: () => Promise<string | undefined>;
  private closed = false;
  private pendingSpawns = 0;
  private hits = 0;
  private fallbacks = 0;
  private recycles = 0;
  private spawns = 0;

  constructor(options: ShellWorkerPoolOptions = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.maxWorkers = options.maxWorkers ?? DEFAULT_MAX_WORKERS;
    this.terminationGraceMs = options.terminationGraceMs ?? DEFAULT_TERMINATION_GRACE_MS;
    this.platform = options.platform ?? process.platform;
    this.resolvePathFn = options.resolvePath ?? (() => resolveLoginPath());
  }

  stats(): ShellWorkerPoolStats {
    return {
      activeWorkers: this.workers.size,
      hits: this.hits,
      fallbacks: this.fallbacks,
      recycles: this.recycles,
      spawns: this.spawns,
    };
  }

  async execute(
    sessionId: string,
    root: string,
    args: ShellWorkerCommandArgs,
    signal?: AbortSignal,
  ): Promise<ShellWorkerResult | null> {
    if (this.closed) {
      this.fallbacks += 1;
      return null;
    }
    if (!shouldUsePersistentShellWorker(args.command, {
      loginShell: args.loginShell,
      timeoutMs: args.timeoutMs,
      platform: this.platform,
    })) {
      this.fallbacks += 1;
      return null;
    }
    if (signal?.aborted) {
      return {
        status: "cancelled",
        errorCode: "TOOL_ABORTED",
        exitCode: 130,
        cwd: root,
        content: [],
        truncated: false,
      };
    }
    if (!existsSync(root)) {
      this.fallbacks += 1;
      return null;
    }

    const key = poolKey(sessionId, root);
    let worker = this.workers.get(key);
    if (worker) {
      if (worker.disposed || worker.busy || worker.child.exitCode !== null || worker.child.signalCode !== null) {
        if (worker.disposed || worker.child.exitCode !== null || worker.child.signalCode !== null) {
          await this.disposeWorker(worker);
          worker = undefined;
        } else {
          // Worker is busy serving another command for this session/worktree; fall back to isolated spawn.
          this.fallbacks += 1;
          return null;
        }
      }
    }

    if (!worker) {
      const spawned = await this.spawnWorker(sessionId, root, key);
      if (!spawned || this.closed) {
        if (spawned) await this.disposeWorker(spawned);
        this.fallbacks += 1;
        return null;
      }
      worker = spawned;
      if (signal?.aborted) {
        return {
          status: "cancelled",
          errorCode: "TOOL_ABORTED",
          exitCode: 130,
          cwd: root,
          content: [],
          truncated: false,
        };
      }
      // Recheck after await in case another command acquired or disposed this slot.
      const existing = this.workers.get(key);
      if (existing && existing !== worker) {
        await this.disposeWorker(worker);
        if (existing.busy || existing.disposed) {
          this.fallbacks += 1;
          return null;
        }
        worker = existing;
      }
    }

    this.hits += 1;
    return this.runOnWorker(worker, args, signal);
  }

  private clearIdleTimer(worker: WorkerEntry): void {
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }
  }

  private scheduleIdleTimer(worker: WorkerEntry): void {
    this.clearIdleTimer(worker);
    if (worker.disposed || this.idleTimeoutMs <= 0) return;
    worker.idleTimer = setTimeout(() => {
      if (!worker.busy && !worker.disposed) {
        void this.disposeWorker(worker);
      }
    }, this.idleTimeoutMs);
    worker.idleTimer.unref?.();
  }

  private async evictIfFull(): Promise<boolean> {
    while (this.workers.size + this.pendingSpawns >= this.maxWorkers) {
      let oldest: WorkerEntry | null = null;
      for (const candidate of this.workers.values()) {
        if (!candidate.busy && !candidate.disposed) {
          if (!oldest || candidate.lastUsedAt < oldest.lastUsedAt) {
            oldest = candidate;
          }
        }
      }
      if (!oldest) {
        return false;
      }
      await this.disposeWorker(oldest);
    }
    return true;
  }

  private async reserveWorkerSlot(): Promise<boolean> {
    for (;;) {
      if (this.closed) return false;
      if (this.workers.size + this.pendingSpawns < this.maxWorkers) {
        // Reserve synchronously with no await between check and increment.
        this.pendingSpawns += 1;
        return true;
      }
      if (!(await this.evictIfFull())) {
        return false;
      }
    }
  }

  private async spawnWorker(
    sessionId: string,
    root: string,
    key: string,
  ): Promise<WorkerEntry | null> {
    if (!(await this.reserveWorkerSlot())) {
      return null;
    }
    let slotReserved = true;
    const releaseSlot = () => {
      if (!slotReserved) return;
      slotReserved = false;
      this.pendingSpawns = Math.max(0, this.pendingSpawns - 1);
    };
    try {
      const loginPath = await this.resolvePathFn();
      if (this.closed) return null;
      const env = buildShellEnv(loginPath);
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn("bash", ["--noprofile", "--norc", "-s"], {
          cwd: root,
          detached: true,
          stdio: ["pipe", "pipe", "pipe"],
          ...(env ? { env } : {}),
        });
      } catch {
        return null;
      }
      this.spawns += 1;
      let exitResolved = false;
      let resolveExit!: () => void;
      const exitPromise = new Promise<void>((resolve) => {
        resolveExit = () => {
          if (exitResolved) return;
          exitResolved = true;
          resolve();
        };
      });

      const worker: WorkerEntry = {
        key,
        sessionId,
        root,
        child,
        busy: false,
        disposed: false,
        lastUsedAt: Date.now(),
        idleTimer: null,
        active: null,
        exitPromise,
        disposePromise: null,
      };

      child.stdout.on("data", (data: Buffer) => {
        worker.active?.onStdout(data);
      });
      child.stderr.on("data", (data: Buffer) => {
        worker.active?.onStderr(data);
      });
      child.stdin.on("error", () => {
        worker.active?.onExit("error");
      });
      child.once("error", () => {
        worker.disposed = true;
        this.clearIdleTimer(worker);
        if (this.workers.get(key) === worker) {
          this.workers.delete(key);
        }
        worker.active?.onExit("error");
        resolveExit();
      });
      child.once("close", () => {
        worker.disposed = true;
        this.clearIdleTimer(worker);
        if (this.workers.get(key) === worker) {
          this.workers.delete(key);
        }
        worker.active?.onExit("exit");
        resolveExit();
      });

      this.workers.set(key, worker);
      releaseSlot();
      this.scheduleIdleTimer(worker);
      return worker;
    } finally {
      releaseSlot();
    }
  }

  private async runOnWorker(
    worker: WorkerEntry,
    args: ShellWorkerCommandArgs,
    signal?: AbortSignal,
  ): Promise<ShellWorkerResult | null> {
    this.clearIdleTimer(worker);
    worker.busy = true;
    worker.lastUsedAt = Date.now();

    const maxOutputBytes = args.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const token = randomBytes(24).toString("hex");
    const stdoutMarker = Buffer.from(`__LOOM_STDOUT_END_${token}__`, "ascii");
    const stderrMarker = Buffer.from(`__LOOM_STDERR_END_${token}__`, "ascii");

    const chunks: Array<{ kind: "stdout" | "stderr"; data: Buffer }> = [];
    const outputBytes = { stdout: 0, stderr: 0 };
    let truncated = false;

    const pushOutput = (kind: "stdout" | "stderr", data: Buffer) => {
      if (data.length === 0) return;
      if (outputBytes[kind] >= maxOutputBytes) {
        truncated = true;
        return;
      }
      const kept = data.subarray(0, maxOutputBytes - outputBytes[kind]);
      chunks.push({ kind, data: kept });
      outputBytes[kind] += kept.length;
      if (kept.length !== data.length) {
        truncated = true;
      }
    };

    let stdoutPending: Buffer = Buffer.alloc(0);
    let stdoutTrailer: Buffer | null = null;
    let stdoutDone = false;
    let exitCode = 1;
    let cwd = worker.root;

    let stderrPending: Buffer = Buffer.alloc(0);
    let stderrTrailer: Buffer | null = null;
    let stderrDone = false;

    let settled = false;
    let outcome: "done" | "cancelled" | "timeout" | "broken" = "done";

    const buildContent = (): ShellToolContent[] =>
      chunks
        .filter((chunk) => chunk.data.length > 0)
        .map((chunk) => ({
          kind: chunk.kind,
          text: chunk.data.toString("utf8"),
          json: "",
        }));

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const finish = (why: "done" | "cancelled" | "timeout" | "broken") => {
      if (settled) return;
      settled = true;
      outcome = why;
      resolveDone();
    };

    const maybeComplete = () => {
      if (stdoutDone && stderrDone) {
        finish("done");
      }
    };

    worker.active = {
      onStdout: (data: Buffer) => {
        if (settled || stdoutDone) return;
        if (stdoutTrailer !== null) {
          stdoutTrailer = Buffer.concat([stdoutTrailer, data]);
          const parsed = parseStdoutTrailer(stdoutTrailer);
          if (parsed) {
            exitCode = parsed.exitCode;
            cwd = parsed.cwd;
            stdoutDone = true;
            maybeComplete();
          } else if (stdoutTrailer.length > MAX_SENTINEL_TRAILER_BYTES) {
            finish("broken");
          }
          return;
        }
        const combined = stdoutPending.length > 0 ? Buffer.concat([stdoutPending, data]) : data;
        const markerIndex = combined.indexOf(stdoutMarker);
        if (markerIndex !== -1) {
          pushOutput("stdout", combined.subarray(0, markerIndex));
          stdoutPending = Buffer.alloc(0);
          stdoutTrailer = combined.subarray(markerIndex + stdoutMarker.length);
          const parsed = parseStdoutTrailer(stdoutTrailer);
          if (parsed) {
            exitCode = parsed.exitCode;
            cwd = parsed.cwd;
            stdoutDone = true;
            maybeComplete();
          }
          return;
        }
        const holdback = longestPrefixSuffixLength(combined, stdoutMarker);
        if (combined.length > holdback) {
          pushOutput("stdout", combined.subarray(0, combined.length - holdback));
          stdoutPending = combined.subarray(combined.length - holdback);
        } else {
          stdoutPending = combined;
        }
      },
      onStderr: (data: Buffer) => {
        if (settled || stderrDone) return;
        if (stderrTrailer !== null) {
          stderrTrailer = Buffer.concat([stderrTrailer, data]);
          if (isStderrTrailerComplete(stderrTrailer)) {
            stderrDone = true;
            maybeComplete();
          } else if (stderrTrailer.length > MAX_SENTINEL_TRAILER_BYTES) {
            finish("broken");
          }
          return;
        }
        const combined = stderrPending.length > 0 ? Buffer.concat([stderrPending, data]) : data;
        const markerIndex = combined.indexOf(stderrMarker);
        if (markerIndex !== -1) {
          pushOutput("stderr", combined.subarray(0, markerIndex));
          stderrPending = Buffer.alloc(0);
          stderrTrailer = combined.subarray(markerIndex + stderrMarker.length);
          if (isStderrTrailerComplete(stderrTrailer)) {
            stderrDone = true;
            maybeComplete();
          }
          return;
        }
        const holdback = longestPrefixSuffixLength(combined, stderrMarker);
        if (combined.length > holdback) {
          pushOutput("stderr", combined.subarray(0, combined.length - holdback));
          stderrPending = combined.subarray(combined.length - holdback);
        } else {
          stderrPending = combined;
        }
      },
      onExit: () => {
        finish("broken");
      },
    };

    const onAbort = () => finish("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
    }
    const timer = setTimeout(() => finish("timeout"), args.timeoutMs);

    const quotedRoot = shellQuote(worker.root);
    const script =
      `cd -- ${quotedRoot} 2>/dev/null\n` +
      `if [ $? -ne 0 ]; then\n` +
      `  printf 'Failed to enter workspace directory\\n' >&2\n` +
      `  printf '__LOOM_STDOUT_END_${token}__1__%s__\\n' "$PWD"\n` +
      `  printf '__LOOM_STDERR_END_${token}__\\n' >&2\n` +
      `else\n` +
      `  (\n${args.command}\n  )\n` +
      `  __loom_rc=$?\n` +
      `  printf '__LOOM_STDOUT_END_${token}__%d__%s__\\n' "$__loom_rc" "$PWD"\n` +
      `  printf '__LOOM_STDERR_END_${token}__\\n' >&2\n` +
      `fi\n`;

    if (!settled) {
      try {
        worker.child.stdin.write(script, "utf8");
      } catch {
        finish("broken");
      }
    }

    await donePromise;
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    worker.active = null;
    worker.busy = false;
    worker.lastUsedAt = Date.now();

    if (outcome === "done") {
      this.scheduleIdleTimer(worker);
      return {
        status: exitCode === 0 ? "succeeded" : "failed",
        errorCode: exitCode === 0 ? "" : "TOOL_FAILED",
        exitCode,
        cwd,
        content: buildContent(),
        truncated,
      };
    }

    this.recycles += 1;
    await this.disposeWorker(worker);

    if (outcome === "cancelled") {
      return {
        status: "cancelled",
        errorCode: "TOOL_ABORTED",
        exitCode: 130,
        cwd,
        content: [],
        truncated,
      };
    }
    if (outcome === "timeout") {
      return {
        status: "failed",
        errorCode: "TOOL_TIMEOUT",
        exitCode: 124,
        cwd,
        content: buildContent(),
        truncated,
      };
    }

    // Worker died or protocol desynced before completion: fall back to isolated spawn.
    this.fallbacks += 1;
    return null;
  }

  private disposeWorker(worker: WorkerEntry): Promise<void> {
    if (worker.disposePromise) return worker.disposePromise;
    worker.disposed = true;
    this.clearIdleTimer(worker);
    if (this.workers.get(worker.key) === worker) {
      this.workers.delete(worker.key);
    }
    worker.disposePromise = (async () => {
      try {
        worker.child.stdin.destroy();
      } catch {
        // Ignore already closed stream.
      }
      if (worker.child.exitCode !== null || worker.child.signalCode !== null) {
        await worker.exitPromise;
        return;
      }
      killGroup(worker.child, "SIGTERM");
      let graceTimer: NodeJS.Timeout | undefined;
      const exited = await Promise.race([
        worker.exitPromise.then(() => true),
        new Promise<false>((resolve) => {
          graceTimer = setTimeout(() => resolve(false), this.terminationGraceMs);
          graceTimer.unref?.();
        }),
      ]);
      if (graceTimer) clearTimeout(graceTimer);
      if (!exited) {
        killGroup(worker.child, "SIGKILL");
        await Promise.race([
          worker.exitPromise,
          new Promise<void>((resolve) => {
            const finalTimer = setTimeout(resolve, 250);
            finalTimer.unref?.();
          }),
        ]);
      }
      worker.child.stdout.destroy();
      worker.child.stderr.destroy();
    })();
    return worker.disposePromise;
  }

  async disposeSession(sessionId: string): Promise<void> {
    const targets = [...this.workers.values()].filter((w) => w.sessionId === sessionId);
    await Promise.all(targets.map((w) => this.disposeWorker(w)));
  }

  async disposeWorktree(root: string): Promise<void> {
    const targets = [...this.workers.values()].filter((w) => w.root === root);
    await Promise.all(targets.map((w) => this.disposeWorker(w)));
  }

  async disposeAll(): Promise<void> {
    this.closed = true;
    const targets = [...this.workers.values()];
    await Promise.all(targets.map((w) => this.disposeWorker(w)));
  }
}

const storePools = new WeakMap<NodeHostStore, ShellWorkerPool>();
const registeredCloseHooks = new WeakSet<NodeHostStore>();

export function getStoreShellWorkerPool(store: NodeHostStore): ShellWorkerPool {
  let pool = storePools.get(store);
  if (!pool) {
    pool = new ShellWorkerPool();
    storePools.set(store, pool);
  }
  if (!registeredCloseHooks.has(store)) {
    registeredCloseHooks.add(store);
    store.registerCloseHook(() => pool!.disposeAll());
  }
  return pool;
}

export function disposeSessionShellWorkers(store: NodeHostStore, sessionId: string): Promise<void> {
  const pool = storePools.get(store);
  return pool ? pool.disposeSession(sessionId) : Promise.resolve();
}

export function disposeWorktreeShellWorkers(store: NodeHostStore, root: string): Promise<void> {
  const pool = storePools.get(store);
  return pool ? pool.disposeWorktree(root) : Promise.resolve();
}

export function disposeAllShellWorkers(store: NodeHostStore): Promise<void> {
  const pool = storePools.get(store);
  return pool ? pool.disposeAll() : Promise.resolve();
}
