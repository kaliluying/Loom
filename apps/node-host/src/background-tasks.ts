import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { FailedPreconditionError, InvalidArgumentError, NotFoundError } from "./errors.js";
import { readSessionRow } from "./sessions.js";
import type { HostControlModule } from "./rpc-registry.js";
import { readStringField } from "./rpc-fields.js";
import type { NodeHostStore } from "./store.js";

const MAX_TASKS_PER_SESSION = 10;
const MAX_TASKS_TOTAL = 64;
const MAX_OUTPUT_BYTES = 256 * 1024;

type BackgroundTask = {
  id: string;
  sessionId: string;
  command: string;
  commandShellId: string;
  child: ChildProcessByStdio<null, Readable, Readable>;
  startedAtMs: number;
  state: "running" | "exited" | "failed" | "stopped";
  exitCode: number | null;
  stdout: Buffer[];
  stderr: Buffer[];
  stdoutBytes: number;
  stderrBytes: number;
  truncated: boolean;
  stopRequested: boolean;
  closePromise: Promise<void> | null;
};

const tasksByStore = new WeakMap<NodeHostStore, Map<string, BackgroundTask>>();
const deletingSessions = new WeakMap<NodeHostStore, Set<string>>();
const closeHooksRegistered = new WeakSet<NodeHostStore>();

function taskMap(store: NodeHostStore): Map<string, BackgroundTask> {
  let tasks = tasksByStore.get(store);
  if (!tasks) {
    tasks = new Map();
    tasksByStore.set(store, tasks);
  }
  if (!closeHooksRegistered.has(store)) {
    closeHooksRegistered.add(store);
    store.registerCloseHook(() => stopAllBackgroundTasks(store));
  }
  return tasks;
}

function sessionWorkspace(store: NodeHostStore, sessionId: string): string {
  const session = readSessionRow(store, sessionId);
  const projectRoot = session.project_root;
  if (typeof projectRoot === "string" && projectRoot.trim()) {
    const expected = resolve(projectRoot);
    const actual = realpathSync(projectRoot);
    if (expected !== actual || !statSync(actual).isDirectory()) {
      throw new InvalidArgumentError("session project is unavailable");
    }
    return actual;
  }
  const scratch = join(dirname(store.dbPath), "scratch", sessionId);
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  return realpathSync(scratch);
}

function signalTask(task: BackgroundTask, signal: NodeJS.Signals): void {
  const pid = task.child.pid;
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      task.child.kill(signal);
    } catch {
      // The process may have exited concurrently.
    }
  }
}

function processGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

async function waitForTaskExit(task: BackgroundTask, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (task.state === "running" || (task.child.pid && processGroupExists(task.child.pid))) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return true;
}

function stopTask(task: BackgroundTask): Promise<void> {
  if (task.closePromise) return task.closePromise;
  task.stopRequested = true;
  task.closePromise = (async () => {
    const pid = task.child.pid;
    if (!pid || (task.state !== "running" && !processGroupExists(pid))) return;
    signalTask(task, "SIGTERM");
    if (await waitForTaskExit(task, 2_000)) return;
    signalTask(task, "SIGKILL");
    if (!(await waitForTaskExit(task, 2_000))) {
      throw new Error(`background task process group ${pid} did not terminate`);
    }
  })();
  return task.closePromise;
}

function appendOutput(task: BackgroundTask, stream: "stdout" | "stderr", chunk: Buffer): void {
  const chunks = stream === "stdout" ? task.stdout : task.stderr;
  const bytesKey = stream === "stdout" ? "stdoutBytes" : "stderrBytes";
  let next = chunk;
  if (chunk.length > MAX_OUTPUT_BYTES) {
    next = chunk.subarray(chunk.length - MAX_OUTPUT_BYTES);
    task.truncated = true;
  }
  chunks.push(next);
  task[bytesKey] += next.length;
  while (task[bytesKey] > MAX_OUTPUT_BYTES && chunks.length > 1) {
    const removed = chunks.shift();
    task[bytesKey] -= removed?.length ?? 0;
    task.truncated = true;
  }
}

export function startBackgroundTask(
  store: NodeHostStore,
  sessionId: string,
  command: string,
  commandShellId: string,
): { backgroundTaskId: string; command: string; commandShellId: string } {
  if (commandShellId !== "bash") {
    throw new InvalidArgumentError("unknown command shell id '" + commandShellId + "'");
  }
  if (deletingSessions.get(store)?.has(sessionId)) throw new FailedPreconditionError("session deletion is in progress");
  const cwd = sessionWorkspace(store, sessionId);
  const tasks = taskMap(store);
  const running = [...tasks.values()].filter((task) => task.state === "running");
  if (running.filter((task) => task.sessionId === sessionId).length >= MAX_TASKS_PER_SESSION) {
    throw new InvalidArgumentError("maximum background tasks for this session reached; stop one first");
  }
  if (running.length >= MAX_TASKS_TOTAL) {
    throw new InvalidArgumentError("maximum background tasks reached; stop one first");
  }

  const child = spawn("bash", ["-lc", command], {
    cwd,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const task: BackgroundTask = {
    id: "background_" + randomUUID().replaceAll("-", ""),
    sessionId,
    command,
    commandShellId,
    child,
    startedAtMs: Date.now(),
    state: "running",
    exitCode: null,
    stdout: [],
    stderr: [],
    stdoutBytes: 0,
    stderrBytes: 0,
    truncated: false,
    stopRequested: false,
    closePromise: null,
  };
  tasks.set(task.id, task);
  child.stdout.on("data", (chunk: Buffer) => appendOutput(task, "stdout", chunk));
  child.stderr.on("data", (chunk: Buffer) => appendOutput(task, "stderr", chunk));
  child.once("error", () => {
    if (task.exitCode === null) task.exitCode = 1;
  });
  child.once("close", (code) => {
    task.exitCode = code;
    task.state = task.stopRequested ? "stopped" : code === 0 ? "exited" : "failed";
  });
  return { backgroundTaskId: task.id, command, commandShellId };
}

export function listBackgroundTasks(store: NodeHostStore): {
  tasks: Array<Record<string, unknown>>;
  version: number;
} {
  const now = Date.now();
  const tasks = [...taskMap(store).values()]
    .sort((left, right) => right.id.localeCompare(left.id))
    .map((task) => ({
      id: task.id,
      sessionId: task.sessionId,
      command: task.command,
      commandShellId: task.commandShellId,
      state: task.state,
      elapsedMs: Math.max(0, now - task.startedAtMs),
      exitCode: task.exitCode,
    }));
  return { tasks, version: now };
}

export function backgroundTaskOutput(store: NodeHostStore, taskId: string): Record<string, unknown> {
  const task = taskMap(store).get(taskId);
  if (!task) throw new NotFoundError("task not found");
  return {
    id: task.id,
    state: task.state,
    exitCode: task.exitCode,
    stdout: Buffer.concat(task.stdout).toString("utf8"),
    stderr: Buffer.concat(task.stderr).toString("utf8"),
    truncated: task.truncated,
  };
}

export async function stopBackgroundTask(store: NodeHostStore, taskId: string): Promise<{ ok: boolean; found: boolean }> {
  const task = taskMap(store).get(taskId);
  if (!task || task.state !== "running") return { ok: true, found: false };
  task.stopRequested = true;
  await stopTask(task);
  return { ok: true, found: true };
}

export async function withStoppedSessionBackgroundTasks<T>(store: NodeHostStore, sessionId: string, action: () => T): Promise<T> {
  let sessions = deletingSessions.get(store);
  if (!sessions) {
    sessions = new Set();
    deletingSessions.set(store, sessions);
  }
  if (sessions.has(sessionId)) throw new FailedPreconditionError("session deletion is in progress");
  sessions.add(sessionId);
  try {
    await Promise.all([...taskMap(store).values()].filter((task) => task.sessionId === sessionId).map(stopTask));
    return action();
  } finally {
    sessions.delete(sessionId);
  }
}

export async function stopAllBackgroundTasks(store: NodeHostStore): Promise<void> {
  const tasks = tasksByStore.get(store);
  if (!tasks) return;
  await Promise.all([...tasks.values()].map(stopTask));
}

export const registerBackgroundTasksModule: HostControlModule = (registry, context) => {
  registry.registerDesktopMethod("backgroundTasks.list", () => listBackgroundTasks(context.store));
  registry.registerDesktopMethod("backgroundTasks.output", (params) =>
    backgroundTaskOutput(context.store, readStringField(params, "id")),
  );
  registry.registerDesktopMethod("backgroundTasks.stop", (params) =>
    stopBackgroundTask(context.store, readStringField(params, "id")),
  );
};
