import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { InvalidArgumentError, NotFoundError, PermissionDeniedError } from "./errors.js";
import { parseStrictJson, type JsonRecord } from "./json.js";
import type { HostControlModule, DesktopRpcContext } from "./rpc-registry.js";
import { ensureActiveSession } from "./sessions.js";
import { readNumber, readString, type DbRow, type NodeHostStore } from "./store.js";
import { verifyTurnLeaseLocked } from "./turn-leases.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 6 * 60 * 60 * 1_000;
const MAX_OUTPUT_BYTES = 96 * 1024;
const MAX_COMMAND_BYTES = 256 * 1024;
type ShellArgs = { command: string; commandShellId: string; timeoutMs: number };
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
  return { command, commandShellId, timeoutMs: rawTimeout };
}

function sessionRoot(store: NodeHostStore, sessionId: string): string {
  ensureActiveSession(store, sessionId);
  const row = store.queryOne("SELECT project_root FROM sessions WHERE id = ?", sessionId);
  const root = row ? readString(row, "project_root") : "";
  if (!root) throw new InvalidArgumentError("shell execution requires a session workspace");
  return root;
}

function grantRow(row: DbRow): Record<string, unknown> {
  return { id: readString(row, "id"), sessionId: readString(row, "session_id"), projectRoot: readString(row, "project_root"), capability: readString(row, "capability"), capabilityClass: readString(row, "capability_class"), revoked: Boolean(readNumber(row, "revoked")), createdAtMs: readNumber(row, "created_at_ms") };
}

function capabilityGrant(store: NodeHostStore, request: Record<string, unknown>): Record<string, unknown> {
  const sessionId = typeof request.sessionId === "string" ? request.sessionId : "";
  const projectRoot = store.canonicalProjectRoot(typeof request.projectRoot === "string" ? request.projectRoot : "");
  const capability = typeof request.capability === "string" ? request.capability : "";
  const capabilityClass = typeof request.capabilityClass === "string" ? request.capabilityClass : "";
  if (!sessionId || !capability || !capabilityClass) throw new InvalidArgumentError("capability grant fields are required");
  ensureActiveSession(store, sessionId);
  return store.withImmediateTransaction(() => {
    const session = store.queryOne("SELECT project_root FROM sessions WHERE id = ?", sessionId);
    if (!session || readString(session, "project_root") !== projectRoot) throw new PermissionDeniedError("project root does not match session");
    const existing = store.queryOne("SELECT * FROM capability_grants WHERE session_id = ? AND project_root = ? AND capability = ? AND capability_class = ? AND revoked = 0 LIMIT 1", sessionId, projectRoot, capability, capabilityClass);
    if (existing) return grantRow(existing);
    const id = store.generateId("grant");
    store.db.prepare("INSERT INTO capability_grants(id, session_id, project_root, capability, capability_class, revoked, created_at_ms) VALUES (?, ?, ?, ?, ?, 0, ?)").run(id, sessionId, projectRoot, capability, capabilityClass, store.nowMs());
    const row = store.queryOne("SELECT * FROM capability_grants WHERE id = ?", id);
    if (!row) throw new NotFoundError("capability grant not found");
    store.appendEvent("capability.granted", sessionId, { grantId: id, capability, capabilityClass });
    return grantRow(row);
  });
}

function capabilityRevoke(store: NodeHostStore, request: Record<string, unknown>): Record<string, unknown> {
  const sessionId = typeof request.sessionId === "string" ? request.sessionId : "";
  const grantId = typeof request.grantId === "string" ? request.grantId : "";
  if (!sessionId || !grantId) throw new InvalidArgumentError("session_id and grant_id are required");
  ensureActiveSession(store, sessionId);
  return store.withImmediateTransaction(() => {
    const row = store.queryOne("SELECT * FROM capability_grants WHERE id = ? AND session_id = ?", grantId, sessionId);
    if (!row) throw new NotFoundError("capability grant not found");
    store.db.prepare("UPDATE capability_grants SET revoked = 1 WHERE id = ?").run(grantId);
    const updated = store.queryOne("SELECT * FROM capability_grants WHERE id = ?", grantId);
    if (!updated) throw new NotFoundError("capability grant not found");
    store.appendEvent("capability.revoked", sessionId, { grantId });
    return grantRow(updated);
  });
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid || child.exitCode !== null) return;
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* process exited */ } }
}

async function executeProcess(root: string, args: ShellArgs, signal: AbortSignal | undefined): Promise<{ status: string; errorCode: string; content: ToolContent[]; truncated: boolean }> {
  const chunks: Array<{ kind: string; data: Buffer }> = [];
  const child = spawn("bash", ["-lc", args.command], { cwd: root, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let outputBytes = 0;
  let truncated = false;
  const collect = (kind: string, data: Buffer) => {
    if (outputBytes >= MAX_OUTPUT_BYTES) { truncated = true; return; }
    const kept = data.subarray(0, MAX_OUTPUT_BYTES - outputBytes);
    chunks.push({ kind, data: kept });
    outputBytes += kept.length;
    if (kept.length !== data.length) truncated = true;
  };
  child.stdout.on("data", (data: Buffer) => collect("stdout", data));
  child.stderr.on("data", (data: Buffer) => collect("stderr", data));
  let reason: string = "exit";
  const onAbort = () => { reason = "cancelled"; killGroup(child, "SIGTERM"); };
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => { reason = "timeout"; killGroup(child, "SIGTERM"); }, args.timeoutMs);
  const exitCode = await new Promise<number>((resolve) => child.once("close", (code) => resolve(code ?? 1)));
  clearTimeout(timer);
  signal?.removeEventListener("abort", onAbort);
  const content = chunks.filter((chunk) => chunk.data.length > 0).map((chunk) => ({ kind: chunk.kind, text: chunk.data.toString("utf8"), json: "" }));
  if (reason === "cancelled") return { status: "cancelled", errorCode: "TOOL_ABORTED", content: [], truncated };
  if (reason === "timeout") return { status: "failed", errorCode: "TOOL_TIMEOUT", content, truncated };
  return { status: exitCode === 0 ? "succeeded" : "failed", errorCode: exitCode === 0 ? "" : "TOOL_FAILED", content, truncated };
}

function unknownResult(revision: number, resultHash: string): JsonRecord { return { status: "unknown_outcome", content: [], truncated: false, eventRevision: revision, resultHash, errorCode: "TOOL_UNKNOWN_OUTCOME" }; }

async function executeTool(store: NodeHostStore, request: Record<string, unknown>, context?: DesktopRpcContext): Promise<JsonRecord> {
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
  if (!sessionId || !toolCallId || !idempotencyKey || toolName !== "Bash") throw new InvalidArgumentError("Bash tool request is incomplete");
  const root = sessionRoot(store, sessionId);
  const requestHash = store.commandRequestHash(idempotencyKey, { sessionId, turnId, taskId, toolCallId, toolName, argsJson, runtimeGeneration, owner, principal });
  const reservation = store.withImmediateTransaction(() => {
    const previous = store.readIdempotentResult(idempotencyKey, requestHash, sessionId);
    if (previous) return { ...previous, __cached: true };
    if (principal !== "agent-runtime" || !turnId) throw new PermissionDeniedError("Bash requires an admitted Runtime Turn");
    const lease = verifyTurnLeaseLocked(store, { turnId, sessionId, taskId, runtimeGeneration, owner, leaseToken, createFenceError: (code) => new PermissionDeniedError(code) });
    if (!lease.ok) throw lease.error;
    const granted = store.queryOne("SELECT 1 FROM capability_grants WHERE session_id = ? AND project_root = ? AND capability = 'shell' AND capability_class = 'workspace.shell' AND revoked = 0 LIMIT 1", sessionId, root);
    if (!granted) throw new PermissionDeniedError("workspace.shell capability is not granted");
    const resultHash = hash(requestHash);
    const revision = store.appendEvent("tool.unknown_outcome", sessionId, { toolCallId, toolName, status: "unknown_outcome", errorCode: "TOOL_UNKNOWN_OUTCOME", resultHash });
    const result = unknownResult(revision, resultHash);
    store.writeIdempotentResult(idempotencyKey, requestHash, result, sessionId);
    return { ...result, __cached: false };
  });
  if (reservation.__cached === true || reservation.status !== "unknown_outcome") return reservation;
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
  registry.registerUnary("GrantCapability", (request) => capabilityGrant(context.store, request as Record<string, unknown>));
  registry.registerUnary("RevokeCapability", (request) => capabilityRevoke(context.store, request as Record<string, unknown>));
  registry.registerUnary("ExecuteTool", (request, rpcContext) => executeTool(context.store, request as Record<string, unknown>, rpcContext));
};
