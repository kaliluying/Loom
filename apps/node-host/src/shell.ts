import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { startBackgroundTask } from "./background-tasks.js";
import { InvalidArgumentError, PermissionDeniedError } from "./errors.js";
import { parseStrictJson, type JsonRecord } from "./json.js";
import type { HostControlModule, UnaryRpcContext } from "./rpc-registry.js";
import { ensureActiveSession } from "./sessions.js";
import { readString, type NodeHostStore } from "./store.js";
import { checkTaskLeaseLocked } from "./task-leases.js";
import { verifyTurnLeaseLocked } from "./turn-leases.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 6 * 60 * 60 * 1_000;
const MAX_OUTPUT_BYTES = 96 * 1024;
const MAX_COMMAND_BYTES = 256 * 1024;
const TERMINATION_GRACE_MS = 1_000;
type ShellArgs = { command: string; commandShellId: string; timeoutMs: number; runInBackground: boolean };
type ToolContent = { kind: string; text: string; json: string };

function hash(value: string): string { return createHash("sha256").update(value, "utf8").digest("hex"); }

function parseArgs(raw: string): ShellArgs {
  const parsed = parseStrictJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new InvalidArgumentError("tool args must be a JSON object");
  const args = parsed as Record<string, unknown>;
  const command = typeof args.command === "string" ? args.command : "";
  if (!command.trim()) throw new InvalidArgumentError("command must be a non-empty string");
  if (command.includes("\0")) throw new InvalidArgumentError("command contains an embedded NUL");
  if (Buffer.byteLength(command) > MAX_COMMAND_BYTES) throw new InvalidArgumentError("command is too large");
  const commandShellId = typeof args.commandShellId === "string" && args.commandShellId ? args.commandShellId : "bash";
  if (commandShellId !== "bash") throw new InvalidArgumentError("unknown command shell id '" + commandShellId + "'");
  const rawTimeout = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (typeof rawTimeout !== "number" || !Number.isInteger(rawTimeout) || rawTimeout < MIN_TIMEOUT_MS || rawTimeout > MAX_TIMEOUT_MS) throw new InvalidArgumentError("timeoutMs is outside the supported range");
  return {
    command,
    commandShellId,
    timeoutMs: rawTimeout,
    runInBackground: args.runInBackground === true || args.run_in_background === true,
  };
}

function sessionRoot(store: NodeHostStore, sessionId: string): string {
  ensureActiveSession(store, sessionId);
  const row = store.queryOne("SELECT project_root FROM sessions WHERE id = ?", sessionId);
  const root = row ? readString(row, "project_root") : "";
  if (!root) throw new InvalidArgumentError("shell execution requires a session workspace");
  return root;
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* process exited */ } }
}

async function executeProcess(root: string, args: ShellArgs, signal: AbortSignal | undefined): Promise<{ status: string; errorCode: string; content: ToolContent[]; truncated: boolean }> {
  if (signal?.aborted) return { status: "cancelled", errorCode: "TOOL_ABORTED", content: [], truncated: false };
  const chunks: Array<{ kind: "stdout" | "stderr"; data: Buffer }> = [];
  const child = spawn("bash", ["-lc", args.command], { cwd: root, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const outputBytes = { stdout: 0, stderr: 0 };
  let truncated = false;
  const collect = (kind: "stdout" | "stderr", data: Buffer) => {
    if (outputBytes[kind] >= MAX_OUTPUT_BYTES) { truncated = true; return; }
    const kept = data.subarray(0, MAX_OUTPUT_BYTES - outputBytes[kind]);
    chunks.push({ kind, data: kept });
    outputBytes[kind] += kept.length;
    if (kept.length !== data.length) truncated = true;
  };
  child.stdout.on("data", (data: Buffer) => collect("stdout", data));
  child.stderr.on("data", (data: Buffer) => collect("stderr", data));
  let reason: string = "exit";
  let termination: Promise<void> | undefined;
  const stop = (why: "cancelled" | "timeout") => {
    if (reason !== "exit") return;
    reason = why;
    killGroup(child, "SIGTERM");
    termination = new Promise((resolve) => {
      setTimeout(() => {
        killGroup(child, "SIGKILL");
        resolve();
      }, TERMINATION_GRACE_MS);
    });
  };
  const onAbort = () => stop("cancelled");
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const timer = setTimeout(() => stop("timeout"), args.timeoutMs);
  const exitCode = await new Promise<number>((resolve) => {
    child.once("error", () => resolve(1));
    child.once("close", (code) => resolve(code ?? 1));
  });
  clearTimeout(timer);
  await termination;
  signal?.removeEventListener("abort", onAbort);
  const content = chunks.filter((chunk) => chunk.data.length > 0).map((chunk) => ({ kind: chunk.kind, text: chunk.data.toString("utf8"), json: "" }));
  if (reason === "cancelled") return { status: "cancelled", errorCode: "TOOL_ABORTED", content: [], truncated };
  if (reason === "timeout") return { status: "failed", errorCode: "TOOL_TIMEOUT", content, truncated };
  return { status: exitCode === 0 ? "succeeded" : "failed", errorCode: exitCode === 0 ? "" : "TOOL_FAILED", content, truncated };
}

function unknownResult(revision: number, resultHash: string): JsonRecord { return { status: "unknown_outcome", content: [], truncated: false, eventRevision: revision, resultHash, errorCode: "TOOL_UNKNOWN_OUTCOME" }; }

export async function executeShellTool(store: NodeHostStore, request: Record<string, unknown>, context?: UnaryRpcContext): Promise<JsonRecord> {
  const sessionId = typeof request.sessionId === "string" ? request.sessionId : "";
  const turnId = typeof request.turnId === "string" ? request.turnId : "";
  const taskId = typeof request.taskId === "string" ? request.taskId : "";
  const toolCallId = typeof request.toolCallId === "string" ? request.toolCallId : "";
  const idempotencyKey = typeof request.idempotencyKey === "string" ? request.idempotencyKey : "";
  const principal = typeof request.principal === "string" ? request.principal : "";
  const owner = typeof request.owner === "string" ? request.owner : "";
  const leaseToken = typeof request.leaseToken === "string" ? request.leaseToken : "";
  const runtimeGeneration = typeof request.runtimeGeneration === "number" ? request.runtimeGeneration : 0;
  const toolName = typeof request.toolName === "string" ? request.toolName : "";
  const argsJson = typeof request.argsJson === "string" ? request.argsJson : "";
  const args = parseArgs(argsJson);
  if (!sessionId || !toolName || toolName !== "Bash") throw new InvalidArgumentError("Bash tool request is incomplete");
  if (!toolCallId || Array.from(toolCallId).length > 256 || !idempotencyKey || Array.from(idempotencyKey).length > 256) {
    throw new InvalidArgumentError("tool call and idempotency keys must contain 1 to 256 characters");
  }
  const root = sessionRoot(store, sessionId);
  const requestHash = store.commandRequestHash(idempotencyKey, { sessionId, turnId, taskId, toolCallId, toolName, argsJson, runtimeGeneration, owner, principal });
  const reservation = store.withImmediateTransaction<JsonRecord | { leaseError: Error }>(() => {
    const previous = store.readIdempotentResult(idempotencyKey, requestHash, sessionId);
    if (previous) return { ...previous, __cached: true };
    if (principal !== "agent-runtime" || !turnId) throw new PermissionDeniedError("Bash requires an admitted Runtime Turn");
    if (taskId) {
      const leaseError = checkTaskLeaseLocked(store, { sessionId, turnId, taskId, runtimeGeneration, owner, leaseToken });
      if (leaseError) return { leaseError };
    } else {
      const lease = verifyTurnLeaseLocked(store, { turnId, sessionId, runtimeGeneration, owner, leaseToken, createFenceError: (code) => new PermissionDeniedError(code) });
      if (!lease.ok) return { leaseError: lease.error };
    }
    const granted = store.queryOne("SELECT 1 FROM capability_grants WHERE session_id = ? AND project_root = ? AND capability = 'shell' AND capability_class = 'workspace.shell' AND revoked = 0 LIMIT 1", sessionId, root);
    if (!granted) throw new PermissionDeniedError("workspace.shell capability is not granted");
    const resultHash = hash(requestHash);
    const revision = store.appendEvent("tool.unknown_outcome", sessionId, { toolCallId, toolName, status: "unknown_outcome", errorCode: "TOOL_UNKNOWN_OUTCOME", resultHash });
    const result = unknownResult(revision, resultHash);
    store.writeIdempotentResult(idempotencyKey, requestHash, result, sessionId);
    return { ...result, __cached: false };
  });
  if ("leaseError" in reservation) throw reservation.leaseError;
  if (reservation.__cached === true || reservation.status !== "unknown_outcome") return reservation;
  if (args.runInBackground) {
    const started = startBackgroundTask(store, sessionId, args.command, args.commandShellId);
    const resultHash = hash(JSON.stringify(started));
    return store.withImmediateTransaction(() => {
      const revision = store.appendEvent("tool.succeeded", sessionId, {
        toolCallId,
        toolName,
        status: "succeeded",
        resultHash,
        backgroundTaskId: started.backgroundTaskId,
      });
      const result = {
        status: "succeeded",
        content: [{ kind: "text", text: "Background command started.", json: "" }],
        truncated: false,
        eventRevision: revision,
        resultHash,
        errorCode: "",
        ...started,
        exitCode: null,
        stdout: "",
        stderr: "",
      };
      store.db
        .prepare("UPDATE idempotency SET result_json = ? WHERE session_id = ? AND idempotency_key = ?")
        .run(JSON.stringify(result), sessionId, idempotencyKey);
      return result;
    });
  }
  const outcome = await executeProcess(root, args, context?.signal);
  if (context?.signal?.aborted) return reservation;
  const resultHash = hash(JSON.stringify(outcome));
  return store.withImmediateTransaction(() => {
    const revision = store.appendEvent("tool." + outcome.status, sessionId, { toolCallId, toolName, status: outcome.status, errorCode: outcome.errorCode, resultHash });
    const result = { status: outcome.status, content: outcome.content, truncated: outcome.truncated, eventRevision: revision, resultHash, errorCode: outcome.errorCode };
    store.db.prepare("UPDATE idempotency SET result_json = ? WHERE session_id = ? AND idempotency_key = ?").run(JSON.stringify(result), sessionId, idempotencyKey);
    return result;
  });
}

export const registerShellModule: HostControlModule = (registry, context) => {
  registry.registerCapability("shell");
};
