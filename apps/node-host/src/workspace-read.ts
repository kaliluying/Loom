import { createHash } from "node:crypto";
import { constants, mkdirSync, realpathSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  AlreadyExistsError,
  CancelledError,
  FailedPreconditionError,
  InvalidArgumentError,
  NotFoundError,
  PermissionDeniedError,
  UnimplementedError,
} from "./errors.js";
import {
  MAX_ARTIFACT_BYTES,
  discardArtifact,
  publishArtifact,
  readArtifactRange,
  recordArtifact,
  type ArtifactMetadata,
} from "./artifacts.js";
import { assertPrivateDirectory } from "./locks.js";
import { parseStrictJson, type JsonRecord } from "./json.js";
import { isPlainRecord, readNumberField, readStringField } from "./rpc-fields.js";
import type { HostControlModule, HostControlRegistry, UnaryRpcContext } from "./rpc-registry.js";
import { readSessionRow } from "./sessions.js";
import { readNumber, readString, type DbRow, type NodeHostStore } from "./store.js";
import { checkTaskLeaseLocked } from "./task-leases.js";
import { verifyTurnLeaseLocked } from "./turn-leases.js";
import { executeShellTool } from "./shell.js";

const MAX_READ_BYTES = MAX_ARTIFACT_BYTES;
const INLINE_READ_BYTES = 65_536;
const READ_CAPABILITY = "read";
const READ_CLASS = "workspace.read";
const GRANTABLE_CAPABILITIES = new Set([
  "read:workspace.read", "write:workspace.write", "edit:workspace.edit", "shell:workspace.shell",
  "provider.secret:provider.secret", "credentials.provider:credentials.provider",
  "network.outbound:network.outbound", "credentials.user:credentials.user", "credentials.mcp:credentials.mcp",
  "browser.open:browser.open", "browser.inspect:browser.inspect", "browser.control:browser.control",
  "open:browser.open", "inspect:browser.inspect", "control:browser.control", "browser:browser.open",
  "mcp.call:mcp.call", "mcp:mcp.call", "mcp:mcp", "mcp.call:tools.mcp",
  "plugin.call:plugin.call", "plugin:plugin.call", "plugin:plugin", "plugin.call:tools.plugin",
  "credentials.plugin:credentials.plugin",
]);
const sessionOperations = new Map<string, Promise<void>>();

type ReadRequest = {
  sessionId: string; turnId: string; taskId: string; toolCallId: string; toolName: string;
  argsJson: string; idempotencyKey: string; runtimeGeneration: number; owner: string;
  leaseToken: string; principal: string;
};
type ReadResult = JsonRecord & {
  status: string; content: Array<{ kind: string; text: string; json?: string }>;
  truncated: boolean; eventRevision: number; sha256: string; size: number; artifact?: ArtifactMetadata;
  errorCode?: string; backgroundTaskId?: string; command?: string; commandShellId?: string;
  exitCode?: number | null; stdout?: string; stderr?: string;
};
type ReadTarget = { path: string; device: number; inode: number };

function workspaceRoot(store: NodeHostStore, session: DbRow): string {
  const projectRoot = readString(session, "project_root");
  if (projectRoot) {
    const expected = resolve(projectRoot);
    let actual: string;
    try {
      actual = realpathSync(projectRoot);
    } catch {
      throw new PermissionDeniedError("session project is unavailable");
    }
    if (expected !== actual) throw new PermissionDeniedError("session project changed");
    return actual;
  }
  const scratch = join(dirname(store.dbPath), "scratch", readString(session, "id"));
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  assertPrivateDirectory(scratch);
  return realpathSync(scratch);
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

function readTarget(store: NodeHostStore, root: string, raw: unknown): ReadTarget {
  if (typeof raw !== "string" || !raw || raw.includes("\0")) {
    throw new InvalidArgumentError("Read path must be a non-empty string");
  }
  let target: string;
  try {
    target = realpathSync(resolve(root, raw));
  } catch (error) {
    const code = error && typeof error === "object" ? Object.getOwnPropertyDescriptor(error, "code")?.value : "";
    if (code === "ENOENT") throw new NotFoundError("Read file not found");
    throw new InvalidArgumentError("Read path cannot be resolved safely");
  }
  if (!isWithin(root, target)) throw new PermissionDeniedError("Read path escapes the session project");
  const db = store.dbPath;
  const protectedPaths = [db, db + "-wal", db + "-shm", db + ".lock", db + ".artifacts", join(dirname(db), "artifacts"), join(dirname(db), "secrets")];
  for (const protectedPath of protectedPaths) {
    try {
      const canonical = realpathSync(protectedPath);
      if (target === canonical || isWithin(canonical, target)) throw new PermissionDeniedError("Read path targets protected host storage");
    } catch (error) {
      if (error instanceof PermissionDeniedError) throw error;
    }
  }
  try {
    const info = statSync(target);
    if (!info.isFile()) throw new InvalidArgumentError("Read path must be a regular file");
    if (info.nlink !== 1) throw new PermissionDeniedError("Read path must not be a hard link");
    return { path: target, device: info.dev, inode: info.ino };
  } catch (error) {
    if (error instanceof InvalidArgumentError || error instanceof PermissionDeniedError) throw error;
    throw new NotFoundError("Read file not found");
  }
}

async function readWorkspaceFile(root: string, target: ReadTarget, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const targetRelative = relative(root, target.path);
  if (!targetRelative || targetRelative.startsWith("..") || targetRelative.includes("/..") || targetRelative.includes("\0")) {
    throw new InvalidArgumentError("Read path is invalid");
  }
  if (realpathSync(target.path) !== target.path) throw new PermissionDeniedError("Read path changed during access");
  const input = await open(target.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await input.stat();
    if (!info.isFile()) throw new InvalidArgumentError("Read path must be a regular file");
    if (info.nlink !== 1) throw new PermissionDeniedError("Read path must not be a hard link");
    if (info.dev !== target.device || info.ino !== target.inode) {
      throw new PermissionDeniedError("Read path changed during access");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      if (signal.aborted) throw new CancelledError("Read operation cancelled");
      const length = Math.min(65_536, maxBytes + 1 - total);
      if (!length) break;
      const buffer = Buffer.allocUnsafe(length);
      const read = await input.read(buffer, 0, length, total);
      if (!read.bytesRead) break;
      chunks.push(buffer.subarray(0, read.bytesRead));
      total += read.bytesRead;
      await setImmediate();
    }
    return Buffer.concat(chunks, total);
  } finally {
    await input.close();
  }
}

function isArtifact(data: Buffer): boolean {
  if (data.length > INLINE_READ_BYTES || data.includes(0)) return true;
  try { new TextDecoder("utf-8", { fatal: true }).decode(data); return false; } catch { return true; }
}

function decodeText(data: Buffer): string {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(data); } catch { return data.toString("utf8"); }
}

function tagOfText(text: string): string {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n")
    .map((line) => line.replace(/[ \t\r]+$/g, "")).join("\n");
  return createHash("sha256").update(normalized).digest().subarray(-2).toString("hex").toUpperCase();
}

function recordSnapshot(store: NodeHostStore, sessionId: string, path: string, data: Buffer, text: string): void {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized === "" ? [] : normalized.split("\n");
  store.db.prepare("INSERT OR REPLACE INTO workspace_snapshots(session_id,path,tag,content,sha256,seen_lines_json,created_at_ms) VALUES(?,?,?,?,?,?,?)")
    .run(sessionId, path, tagOfText(text), data, createHash("sha256").update(data).digest("hex"), JSON.stringify(lines.map((_line, i) => i + 1)), store.nowMs());
}

function audit(store: NodeHostStore, session: DbRow, fields: Record<string, unknown>, eventType = "audit.read"): void {
  const root = readString(session, "project_root");
  store.withImmediateTransaction(() => store.appendEvent(eventType, readString(session, "id"), {
    principal: "electron-main", sessionId: readString(session, "id"),
    projectRootHash: createHash("sha256").update(root).digest("hex"), ...fields,
  }));
}

function grantValue(row: DbRow): Record<string, unknown> {
  return { id: readString(row, "id"), sessionId: readString(row, "session_id"), projectRoot: readString(row, "project_root"),
    capability: readString(row, "capability"), capabilityClass: readString(row, "capability_class"),
    revoked: readNumber(row, "revoked") !== 0, createdAtMs: readNumber(row, "created_at_ms") };
}

function grant(store: NodeHostStore, request: unknown): Record<string, unknown> {
  const sessionId = readStringField(request, "sessionId");
  const session = readSessionRow(store, sessionId);
  const inputRoot = readStringField(request, "projectRoot").trim();
  const root = inputRoot ? store.canonicalProjectRoot(inputRoot) : workspaceRoot(store, session);
  const capability = readStringField(request, "capability");
  const capabilityClass = readStringField(request, "capabilityClass");
  const key = readStringField(request, "idempotencyKey");
  const hash = store.commandRequestHash(key, { operation: "GrantCapability", sessionId, projectRoot: root, capability, capabilityClass });
  try {
    return store.withImmediateTransaction(() => {
      const cached = store.readIdempotentResult(key, hash);
      if (cached) return cached;
      if (!GRANTABLE_CAPABILITIES.has(`${capability}:${capabilityClass}`)
        && !((capability.startsWith("mcp.") && ["mcp.call", capability].includes(capabilityClass))
          || (capability.startsWith("plugin.") && ["plugin.call", capability].includes(capabilityClass)))) {
        throw new PermissionDeniedError("unsupported workspace capability");
      }
      const sessionRoot = readString(session, "project_root");
      if (inputRoot && (!sessionRoot || sessionRoot !== root)) throw new PermissionDeniedError("capability grant project does not match session");
      const id = store.generateId("grant");
      const now = store.nowMs();
      store.db.prepare("INSERT INTO capability_grants(id,session_id,project_root,capability,capability_class,revoked,created_at_ms) VALUES(?,?,?,?,?,0,?)")
        .run(id, sessionId, root, capability, capabilityClass, now);
      store.appendEvent("capability.granted", sessionId, { principal: "electron-main", sessionId, projectRootHash: createHash("sha256").update(sessionRoot).digest("hex"), capability, capabilityClass, decision: "allowed", outcome: "granted", grantId: id });
      const row = store.queryOne("SELECT * FROM capability_grants WHERE id = ?", id);
      if (!row) throw new NotFoundError("capability grant not found");
      const result = grantValue(row);
      store.writeIdempotentResult(key, hash, result);
      return result;
    });
  } catch (error) {
    try { audit(store, session, { capability, capabilityClass, operation: "grant", decision: "denied", outcome: "denied", reason: "invalid_scope" }, "audit.capability.denied"); } catch { /* keep the primary RPC error */ }
    throw error;
  }
}

function revoke(store: NodeHostStore, request: unknown): Promise<Record<string, unknown>> {
  const sessionId = readStringField(request, "sessionId");
  const session = readSessionRow(store, sessionId);
  const inputRoot = readStringField(request, "projectRoot").trim();
  const root = inputRoot ? store.canonicalProjectRoot(inputRoot) : workspaceRoot(store, session);
  const id = readStringField(request, "grantId");
  if (!id || id.length > 256) throw new InvalidArgumentError("grant_id must contain 1 to 256 characters");
  return serializeSessionOperation(sessionId, () => {
    try {
      return store.withImmediateTransaction(() => {
      const sessionRoot = readString(session, "project_root");
      if (inputRoot && (!sessionRoot || sessionRoot !== root)) throw new PermissionDeniedError("capability revocation project does not match session");
      const row = store.queryOne("SELECT * FROM capability_grants WHERE id = ? AND session_id = ? AND project_root = ?", id, sessionId, root);
      if (!row) throw new PermissionDeniedError("capability grant does not match session scope");
      if (!readNumber(row, "revoked")) {
        store.db.prepare("UPDATE capability_grants SET revoked = 1 WHERE id = ?").run(id);
        store.appendEvent("capability.revoked", sessionId, { principal: "electron-main", sessionId, projectRootHash: createHash("sha256").update(sessionRoot).digest("hex"), capability: readString(row, "capability"), capabilityClass: readString(row, "capability_class"), decision: "allowed", outcome: "revoked", grantId: id });
      }
      const current = store.queryOne("SELECT * FROM capability_grants WHERE id = ?", id);
      if (!current) throw new NotFoundError("capability grant not found");
      return grantValue(current);
      });
    } catch (error) {
      try { audit(store, session, { operation: "revoke", decision: "denied", outcome: "denied", reason: "invalid_scope" }, "audit.capability.denied"); } catch { /* keep the primary RPC error */ }
      throw error;
    }
  });
}

function readRequest(request: unknown): ReadRequest {
  return {
    sessionId: readStringField(request, "sessionId"), turnId: readStringField(request, "turnId"), taskId: readStringField(request, "taskId"),
    toolCallId: readStringField(request, "toolCallId"), toolName: readStringField(request, "toolName"), argsJson: readStringField(request, "argsJson"),
    idempotencyKey: readStringField(request, "idempotencyKey"), runtimeGeneration: readNumberField(request, "runtimeGeneration"),
    owner: readStringField(request, "owner"), leaseToken: readStringField(request, "leaseToken"), principal: readStringField(request, "principal"),
  };
}

function validateLease(store: NodeHostStore, request: ReadRequest): Error | null {
  if (!request.turnId) return request.taskId ? new FailedPreconditionError("TASK_LEASE") : null;
  if (!request.runtimeGeneration || !request.owner || !request.leaseToken) return new FailedPreconditionError("TURN_LEASE");
  if (!request.taskId) {
    const outcome = verifyTurnLeaseLocked(store, { turnId: request.turnId, sessionId: request.sessionId, runtimeGeneration: request.runtimeGeneration,
      owner: request.owner, leaseToken: request.leaseToken, forbidTaskTurn: true });
    return outcome.ok ? null : outcome.error;
  }
  return checkTaskLeaseLocked(store, { sessionId: request.sessionId, turnId: request.turnId, taskId: request.taskId,
    runtimeGeneration: request.runtimeGeneration, owner: request.owner, leaseToken: request.leaseToken });
}

function reasonFor(error: unknown): string {
  if (error instanceof AlreadyExistsError) return "idempotency_conflict";
  if (error instanceof PermissionDeniedError || error instanceof FailedPreconditionError) return "permission_denied";
  if (error instanceof NotFoundError) return "not_found";
  if (error instanceof InvalidArgumentError) return "invalid_argument";
  if (error instanceof CancelledError) return "cancelled";
  return "read_failed";
}

function readKey(store: NodeHostStore, request: ReadRequest, args: JsonRecord): string {
  return store.commandRequestHash(request.idempotencyKey, {
    tool: request.toolName, toolCallId: request.toolCallId, args,
    ...(request.taskId ? { turnId: request.turnId, taskId: request.taskId } : {}),
  });
}

async function executeReadOnce(store: NodeHostStore, request: ReadRequest, rpc: UnaryRpcContext): Promise<ReadResult> {
  const session = readSessionRow(store, request.sessionId);
  const root = workspaceRoot(store, session);
  let args: JsonRecord = {};
  let hash = "";
  let artifactPath = "";
  try {
    if (request.toolName !== "Read") throw new UnimplementedError("unsupported workspace tool");
    if (!request.toolCallId || request.toolCallId.length > 256 || !request.idempotencyKey || request.idempotencyKey.length > 256) throw new InvalidArgumentError("tool call and idempotency keys must contain 1 to 256 characters");
    const principal = request.turnId || request.taskId ? "agent-runtime" : "electron-main";
    if (request.principal && request.principal !== principal) throw new PermissionDeniedError("invalid tool principal");
    request.principal = principal;
    const parsed = parseStrictJson(request.argsJson || "{}");
    if (!isPlainRecord(parsed)) throw new InvalidArgumentError("tool arguments must be a JSON object");
    args = parsed;
    hash = readKey(store, request, args);
    const rawPath = Object.getOwnPropertyDescriptor(args, "path")?.value;
    const maxValue = Object.getOwnPropertyDescriptor(args, "maxBytes")?.value;
    if (maxValue !== undefined && (typeof maxValue !== "number" || !Number.isSafeInteger(maxValue))) throw new InvalidArgumentError("maxBytes must be an integer");
    const maxBytes = maxValue === undefined ? MAX_READ_BYTES : maxValue;
    if (maxBytes < 1 || maxBytes > MAX_READ_BYTES) throw new InvalidArgumentError("maxBytes must be between 1 and 1048576");
    let target: ReadTarget | undefined;
    let leaseError: Error | null = null;
    const admittedResult = store.withImmediateTransaction(() => {
      const cached = store.readIdempotentResult(request.idempotencyKey, hash, request.sessionId);
      if (cached) {
        if (request.turnId || request.taskId) leaseError = validateLease(store, request);
        return cached;
      }
      leaseError = validateLease(store, request);
      if (leaseError) return null;
      const scope = readString(session, "project_root") || root;
      const grantRow = store.queryOne("SELECT id FROM capability_grants WHERE session_id = ? AND project_root = ? AND capability = ? AND capability_class = ? AND revoked = 0 LIMIT 1", request.sessionId, scope, READ_CAPABILITY, READ_CLASS);
      if (!grantRow) throw new PermissionDeniedError("workspace.read capability is not granted");
      target = readTarget(store, root, rawPath);
      return null;
    });
    if (leaseError) throw leaseError;
    if (admittedResult) return admittedResult as ReadResult;
    if (!target) throw new FailedPreconditionError("Read target not admitted");
    const resolvedTarget = target;
    if (!resolvedTarget) throw new FailedPreconditionError("Read target not admitted");
    const rawData = await readWorkspaceFile(root, resolvedTarget, maxBytes, rpc.signal);
    const truncated = rawData.length > maxBytes;
    const data = truncated ? rawData.subarray(0, maxBytes) : rawData;
    const asArtifact = isArtifact(data);
    const text = decodeText(data);
    let artifact: ArtifactMetadata | undefined;
    if (asArtifact) {
      const created = await publishArtifact(store, request.sessionId, request.toolCallId, data, "", rpc.signal);
      artifactPath = created.path;
      const { path: _path, ...metadata } = created;
      artifact = metadata;
    }
    if (rpc.signal.aborted) throw new CancelledError("Read operation cancelled");
    const metadata: Record<string, unknown> = {};
    if (!truncated) {
      try {
        const tag = tagOfText(new TextDecoder("utf-8", { fatal: true }).decode(data));
        metadata.tag = tag;
        metadata.header = "[" + String(rawPath) + "#" + tag + "]";
      } catch {
        // Binary Reads do not have editable text snapshots.
      }
    }
    const result: ReadResult = {
      status: "succeeded",
      content: [{ kind: "text", text: asArtifact ? "Read output is stored as an immutable Artifact." : text },
        ...(Object.keys(metadata).length ? [{ kind: "json", text: "", json: JSON.stringify(metadata) }] : [])],
      truncated, eventRevision: 0, sha256: createHash("sha256").update(data).digest("hex"), size: data.length,
      ...(artifact ? { artifact } : {}),
    };
    leaseError = null;
    store.withImmediateTransaction(() => {
      leaseError = validateLease(store, request);
      if (leaseError) return;
      const scope = readString(session, "project_root") || root;
      if (!store.queryOne("SELECT 1 FROM capability_grants WHERE session_id = ? AND project_root = ? AND capability = ? AND capability_class = ? AND revoked = 0 LIMIT 1", request.sessionId, scope, READ_CAPABILITY, READ_CLASS)) {
        throw new PermissionDeniedError("workspace.read capability is not granted");
      }
      if (!truncated && metadata.tag) recordSnapshot(store, request.sessionId, resolvedTarget.path, data, text);
      if (artifact) store.db.prepare("INSERT INTO artifacts(id,session_id,principal,tool_call_id,size,sha256,media_type) VALUES(?,?, 'electron-main',?,?,?,?)")
        .run(artifact.id, request.sessionId, request.toolCallId, artifact.size, artifact.sha256, artifact.mediaType);
      store.appendEvent("audit.read", request.sessionId, {
        principal, sessionId: request.sessionId, projectRootHash: createHash("sha256").update(readString(session, "project_root")).digest("hex"),
        capability: READ_CAPABILITY, capabilityClass: READ_CLASS, decision: "allowed", outcome: "succeeded",
        toolCallId: request.toolCallId, requestHash: hash, pathHash: createHash("sha256").update(String(rawPath)).digest("hex"),
        maxBytes, size: result.size, sha256: result.sha256,
      });
      result.eventRevision = store.appendEvent("tool.succeeded", request.sessionId, { toolCallId: request.toolCallId, toolName: "Read", size: result.size });
      store.writeIdempotentResult(request.idempotencyKey, hash, result, request.sessionId);
    });
    if (leaseError) throw leaseError;
    return result;
  } catch (error) {
    if (artifactPath) await discardArtifact(artifactPath);
    if (error instanceof CancelledError) throw error;
    try {
      audit(store, session, {
        principal: request.turnId || request.taskId ? "agent-runtime" : "electron-main", capability: READ_CAPABILITY, capabilityClass: READ_CLASS,
        decision: "denied", outcome: "denied", toolCallId: request.toolCallId, requestHash: hash,
        ...(typeof Object.getOwnPropertyDescriptor(args, "path")?.value === "string" ? { pathHash: createHash("sha256").update(String(Object.getOwnPropertyDescriptor(args, "path")?.value)).digest("hex") } : {}),
        reason: reasonFor(error),
      });
    } catch { /* preserve the original error when persistence is unavailable */ }
    throw error;
  }
}

async function executeRead(store: NodeHostStore, request: ReadRequest, rpc: UnaryRpcContext): Promise<ReadResult> {
  return serializeSessionOperation(request.sessionId, () => executeReadOnce(store, request, rpc));
}

async function serializeSessionOperation<T>(sessionId: string, operation: () => Promise<T> | T): Promise<T> {
  const previous = sessionOperations.get(sessionId) ?? Promise.resolve();
  let release!: () => void;
  const queued = new Promise<void>((resolve) => { release = resolve; });
  sessionOperations.set(sessionId, queued);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (sessionOperations.get(sessionId) === queued) sessionOperations.delete(sessionId);
  }
}

function toolResult(result: ReadResult): Record<string, unknown> {
  return { status: result.status, content: result.content, truncated: result.truncated,
    eventRevision: result.eventRevision, resultHash: result.sha256, errorCode: result.errorCode ?? "",
    ...(result.artifact ? { artifact: result.artifact } : {}),
    ...(result.backgroundTaskId ? {
      backgroundTaskId: result.backgroundTaskId,
      command: result.command,
      commandShellId: result.commandShellId,
      exitCode: result.exitCode,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    } : {}),
  };
}

function bytesFrom(request: unknown): Buffer {
  const value = isPlainRecord(request) ? Object.getOwnPropertyDescriptor(request, "data")?.value : undefined;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new InvalidArgumentError("Artifact data must be bytes");
}

export const registerWorkspaceReadModule: HostControlModule = (registry: HostControlRegistry, context) => {
  registry.registerCapability(READ_CLASS);
  registry.registerCapability("shell");
  registry.registerUnary("GrantCapability", (request) => grant(context.store, request));
  registry.registerUnary("RevokeCapability", (request) => revoke(context.store, request));
  registry.registerTool("Bash", (request, _context, rpc = { signal: new AbortController().signal }) =>
    executeShellTool(context.store, request as Record<string, unknown>, rpc).then((result) => ({
        status: String(result.status ?? ""),
        content: Array.isArray(result.content) ? result.content as ReadResult["content"] : [],
        truncated: result.truncated === true,
        eventRevision: typeof result.eventRevision === "number" ? result.eventRevision : 0,
        sha256: typeof result.resultHash === "string" ? result.resultHash : "",
        size: 0,
        errorCode: typeof result.errorCode === "string" ? result.errorCode : "",
        ...(result.artifact ? { artifact: result.artifact as ArtifactMetadata } : {}),
      })).then(toolResult));
  registry.registerTool("Read", (request, _context, rpc = { signal: new AbortController().signal }) =>
    executeRead(context.store, readRequest(request), rpc).then(toolResult));
  registry.registerUnary("ReadArtifact", async (request, rpc = { signal: new AbortController().signal }) => readArtifactRange(
    context.store, readStringField(request, "sessionId"), readStringField(request, "artifactId"),
    readNumberField(request, "offset"), readNumberField(request, "length"), rpc.signal,
  ));
  registry.registerUnary("RecordArtifact", (request, rpc = { signal: new AbortController().signal }) => recordArtifact(
    context.store, readStringField(request, "sessionId"), readStringField(request, "toolCallId"),
    bytesFrom(request), readStringField(request, "mediaType"), rpc.signal,
  ));
};

export { MAX_READ_BYTES };
