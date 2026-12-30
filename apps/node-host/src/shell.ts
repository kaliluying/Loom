import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import {
  discardArtifact,
  MAX_ARTIFACT_BYTES,
  MAX_ARTIFACT_CHUNK_BYTES,
  publishArtifact,
  readArtifactRange,
  type ArtifactMetadata,
} from "./artifacts.js";
import { startBackgroundTask } from "./background-tasks.js";
import { appendDistillerArtifactFooter, distillShellContent } from "./cli-output-distiller.js";
import { InvalidArgumentError, PermissionDeniedError } from "./errors.js";
import { parseStrictJson, type JsonRecord } from "./json.js";
import type { HostControlModule, UnaryRpcContext } from "./rpc-registry.js";
import { ensureActiveSession } from "./sessions.js";
import { buildShellEnv, resolveLoginPath, resolveShellInvocationArgs } from "./shell-env.js";
import { getStoreShellWorkerPool } from "./shell-worker-pool.js";
import { readString, type NodeHostStore } from "./store.js";
import { checkTaskLeaseLocked } from "./task-leases.js";
import { verifyTurnLeaseLocked } from "./turn-leases.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 6 * 60 * 60 * 1_000;
const MAX_OUTPUT_BYTES = 96 * 1024;
const MAX_COMMAND_BYTES = 256 * 1024;
const TERMINATION_GRACE_MS = 1_000;
export const SHELL_ARTIFACT_SPILL_THRESHOLD_BYTES = 16 * 1024;
export const SHELL_INLINE_PREVIEW_BYTES = 4 * 1024;
const SHELL_ARTIFACT_MEDIA_TYPE = "application/json; charset=utf-8";
type ShellArgs = {
  command: string;
  commandShellId: string;
  timeoutMs: number;
  runInBackground: boolean;
  loginShell: boolean;
  rawOutput: boolean;
};
type ToolContent = { kind: string; text: string; json: string };

function hash(value: string): string { return createHash("sha256").update(value, "utf8").digest("hex"); }

function isArtifactMetadata(value: unknown): value is ArtifactMetadata {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.sessionId === "string" &&
    typeof candidate.size === "number" &&
    typeof candidate.sha256 === "string" &&
    typeof candidate.mediaType === "string"
  );
}

function buildInlinePreview(chunks: ToolContent[], maxBytes: number): ToolContent[] {
  const preview: ToolContent[] = [];
  let remaining = maxBytes;
  for (const chunk of chunks) {
    if (remaining <= 0) break;
    const raw = Buffer.from(chunk.text, "utf8");
    if (raw.length <= remaining) {
      preview.push({ kind: chunk.kind, text: chunk.text, json: chunk.json });
      remaining -= raw.length;
    } else {
      // Avoid slicing in the middle of a multi-byte UTF-8 continuation sequence.
      let end = remaining;
      while (end > 0 && (raw[end]! & 0b1100_0000) === 0b1000_0000) {
        end -= 1;
      }
      if (end > 0) {
        preview.push({ kind: chunk.kind, text: raw.subarray(0, end).toString("utf8"), json: chunk.json });
      }
      remaining = 0;
    }
  }
  return preview;
}

function parseSpilledContent(data: Buffer): ToolContent[] | null {
  try {
    const parsed = parseStrictJson(data.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (!Array.isArray(record.content)) return null;
    const result: ToolContent[] = [];
    for (const item of record.content) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const entry = item as Record<string, unknown>;
      if (typeof entry.kind !== "string" || typeof entry.text !== "string" || typeof entry.json !== "string") {
        return null;
      }
      result.push({ kind: entry.kind, text: entry.text, json: entry.json });
    }
    return result;
  } catch {
    return null;
  }
}

async function rehydrateSpilledContent(
  store: NodeHostStore,
  sessionId: string,
  artifact: ArtifactMetadata,
  signal: AbortSignal,
): Promise<ToolContent[]> {
  const buffers: Buffer[] = [];
  let offset = 0;
  while (true) {
    const chunk = await readArtifactRange(store, sessionId, artifact.id, offset, MAX_ARTIFACT_CHUNK_BYTES, signal);
    buffers.push(chunk.data);
    offset += chunk.data.length;
    if (chunk.eof) break;
    if (chunk.data.length === 0) break;
  }
  const content = parseSpilledContent(Buffer.concat(buffers));
  if (!content) {
    throw new InvalidArgumentError("Spilled shell Artifact payload is corrupted");
  }
  return content;
}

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
    loginShell: args.loginShell === true,
    rawOutput: args.rawOutput === true || args.raw_output === true,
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
  const loginPath = await resolveLoginPath();
  if (signal?.aborted) return { status: "cancelled", errorCode: "TOOL_ABORTED", content: [], truncated: false };
  const spawnArgs = resolveShellInvocationArgs(args.command, { loginShell: args.loginShell });
  const env = buildShellEnv(loginPath);
  const chunks: Array<{ kind: "stdout" | "stderr"; data: Buffer }> = [];
  const child = spawn("bash", spawnArgs, {
    cwd: root,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    ...(env ? { env } : {}),
  });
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
  if (reservation.__cached === true || reservation.status !== "unknown_outcome") {
    const { __cached: _cached, ...publicResult } = reservation;
    if (publicResult.outputDistilled === true && isArtifactMetadata(publicResult.artifact)) {
      if (Array.isArray(publicResult.content) && publicResult.outputSpilled !== true) {
        return {
          status: publicResult.status,
          content: publicResult.content,
          truncated: publicResult.truncated,
          eventRevision: publicResult.eventRevision,
          resultHash: publicResult.resultHash,
          errorCode: publicResult.errorCode,
          artifact: publicResult.artifact,
        };
      }
      const rawContent = await rehydrateSpilledContent(
        store,
        sessionId,
        publicResult.artifact,
        context?.signal ?? new AbortController().signal,
      );
      const reDistilled = distillShellContent(args.command, rawContent, { rawOutput: args.rawOutput });
      const content = reDistilled.applied
        ? appendDistillerArtifactFooter(reDistilled.content, reDistilled, publicResult.artifact)
        : rawContent;
      return {
        status: publicResult.status,
        content,
        truncated: publicResult.truncated,
        eventRevision: publicResult.eventRevision,
        resultHash: publicResult.resultHash,
        errorCode: publicResult.errorCode,
        artifact: publicResult.artifact,
      };
    }
    if (publicResult.outputSpilled === true && isArtifactMetadata(publicResult.artifact)) {
      const content = await rehydrateSpilledContent(
        store,
        sessionId,
        publicResult.artifact,
        context?.signal ?? new AbortController().signal,
      );
      return {
        status: publicResult.status,
        content,
        truncated: publicResult.truncated,
        eventRevision: publicResult.eventRevision,
        resultHash: publicResult.resultHash,
        errorCode: publicResult.errorCode,
        artifact: publicResult.artifact,
      };
    }
    return publicResult;
  }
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
  const poolOutcome = await getStoreShellWorkerPool(store).execute(
    sessionId,
    root,
    {
      command: args.command,
      timeoutMs: args.timeoutMs,
      loginShell: args.loginShell,
      maxOutputBytes: MAX_OUTPUT_BYTES,
    },
    context?.signal,
  );
  const outcome = poolOutcome ?? (await executeProcess(root, args, context?.signal));
  if (context?.signal?.aborted) return reservation;
  const resultHash = hash(JSON.stringify(outcome));
  const totalOutputBytes = outcome.content.reduce((sum, item) => sum + Buffer.byteLength(item.text, "utf8"), 0);
  const distilled = distillShellContent(args.command, outcome.content, { rawOutput: args.rawOutput });
  const shouldPersistArtifact = distilled.applied || totalOutputBytes > SHELL_ARTIFACT_SPILL_THRESHOLD_BYTES;
  let spilledArtifact: (ArtifactMetadata & { path: string }) | undefined;
  if (shouldPersistArtifact) {
    const payload = Buffer.from(JSON.stringify({ version: 1, content: outcome.content }), "utf8");
    if (payload.length <= MAX_ARTIFACT_BYTES) {
      spilledArtifact = await publishArtifact(
        store,
        sessionId,
        toolCallId,
        payload,
        SHELL_ARTIFACT_MEDIA_TYPE,
        context?.signal ?? new AbortController().signal,
      );
      if (context?.signal?.aborted) {
        await discardArtifact(spilledArtifact.path);
        return reservation;
      }
    }
  }
  try {
    return store.withImmediateTransaction(() => {
      const revision = store.appendEvent("tool." + outcome.status, sessionId, {
        toolCallId,
        toolName,
        status: outcome.status,
        errorCode: outcome.errorCode,
        resultHash,
      });
      if (spilledArtifact) {
        const { path: _path, ...artifact } = spilledArtifact;
        store.db
          .prepare(
            "INSERT INTO artifacts(id, session_id, principal, tool_call_id, size, sha256, media_type) VALUES (?, ?, 'electron-main', ?, ?, ?, ?)",
          )
          .run(artifact.id, sessionId, toolCallId, artifact.size, artifact.sha256, artifact.mediaType);
        if (distilled.applied) {
          const deliveredContent = appendDistillerArtifactFooter(distilled.content, distilled, artifact);
          const deliveredBytes = deliveredContent.reduce((sum, item) => sum + Buffer.byteLength(item.text, "utf8"), 0);
          const inlineDistilled = deliveredBytes <= SHELL_ARTIFACT_SPILL_THRESHOLD_BYTES;
          const storedResult: JsonRecord = {
            status: outcome.status,
            content: inlineDistilled
              ? deliveredContent
              : buildInlinePreview(outcome.content, SHELL_INLINE_PREVIEW_BYTES),
            truncated: outcome.truncated,
            eventRevision: revision,
            resultHash,
            errorCode: outcome.errorCode,
            outputDistilled: true,
            outputSpilled: !inlineDistilled,
            outputBytes: totalOutputBytes,
            artifact,
          };
          store.db
            .prepare("UPDATE idempotency SET result_json = ? WHERE session_id = ? AND idempotency_key = ?")
            .run(JSON.stringify(storedResult), sessionId, idempotencyKey);
          return {
            status: outcome.status,
            content: deliveredContent,
            truncated: outcome.truncated,
            eventRevision: revision,
            resultHash,
            errorCode: outcome.errorCode,
            artifact,
          };
        }
        const storedResult: JsonRecord = {
          status: outcome.status,
          content: buildInlinePreview(outcome.content, SHELL_INLINE_PREVIEW_BYTES),
          truncated: outcome.truncated,
          eventRevision: revision,
          resultHash,
          errorCode: outcome.errorCode,
          outputSpilled: true,
          outputBytes: totalOutputBytes,
          artifact,
        };
        store.db
          .prepare("UPDATE idempotency SET result_json = ? WHERE session_id = ? AND idempotency_key = ?")
          .run(JSON.stringify(storedResult), sessionId, idempotencyKey);
        return {
          status: outcome.status,
          content: outcome.content,
          truncated: outcome.truncated,
          eventRevision: revision,
          resultHash,
          errorCode: outcome.errorCode,
          artifact,
        };
      }
      const result: JsonRecord = {
        status: outcome.status,
        content: outcome.content,
        truncated: outcome.truncated,
        eventRevision: revision,
        resultHash,
        errorCode: outcome.errorCode,
      };
      store.db
        .prepare("UPDATE idempotency SET result_json = ? WHERE session_id = ? AND idempotency_key = ?")
        .run(JSON.stringify(result), sessionId, idempotencyKey);
      return result;
    });
  } catch (error) {
    if (spilledArtifact) {
      await discardArtifact(spilledArtifact.path);
    }
    throw error;
  }
}

export const registerShellModule: HostControlModule = (registry, context) => {
  registry.registerCapability("shell");
};
