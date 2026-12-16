import { randomBytes } from "node:crypto";
import * as grpc from "@grpc/grpc-js";
import { FailedPreconditionError, HostServiceError, NotFoundError } from "./errors.js";
import { canonicalJsonStringify, type JsonRecord, parseStoredJsonObject } from "./json.js";
import { readOwnField } from "./rpc-fields.js";
import {
  readNullableString,
  readNumber,
  readString,
  type DbRow,
  type NodeHostStore,
} from "./store.js";

export const TURN_LEASE_DURATION_MS = 30_000;

/** gRPC `ABORTED` (10) error used for turn contention (`TURN_BUSY`, `TURN_QUEUE_PENDING`). */
export class AbortedError extends HostServiceError {
  constructor(message: string) {
    super(grpc.status.ABORTED, message);
    this.name = "AbortedError";
  }
}

export type TurnRow = {
  id: string;
  sessionId: string;
  taskId: string;
  runtimeGeneration: number;
  owner: string;
  leaseToken: string;
  leaseExpiresAtMs: number;
  status: string;
  proposalHash: string | null;
  resultJson: string | null;
  usageJson: string | null;
  notificationJson: string | null;
  errorCode: string | null;
  createdAtMs: number;
  updatedAtMs: number;
};

export type ProtoTurnAdmission = {
  found: boolean;
  turnId: string;
  sessionId: string;
  taskId: string;
  runtimeGeneration: number;
  owner: string;
  leaseToken: string;
  leaseExpiresAtMs: number;
  status: string;
  queuePosition: number;
};

export type ProtoTurnResult = {
  turnId: string;
  sessionId: string;
  taskId: string;
  status: string;
  runtimeGeneration: number;
  messagesJson: string[];
  usageJson: string;
  notificationJson: string;
  errorCode: string;
  resultHash: string;
  eventRevision: number;
};

export type VerifyTurnLeaseInput = {
  turnId: string;
  sessionId: string;
  taskId?: string;
  runtimeGeneration: number;
  owner: string;
  leaseToken: string;
  allowCancellation?: boolean;
  forbidTaskTurn?: boolean;
  createFenceError?: (code: string) => Error;
  nowMs?: number;
};

export type LeaseCheckOutcome =
  | { ok: true; row: TurnRow }
  | { ok: false; error: Error };

export type CommittedOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; error: Error };

/** Generate a 256-bit hex turn lease token. */
export function generateLeaseToken(): string {
  return randomBytes(32).toString("hex");
}

/** Map a raw SQLite `turns` row into a typed `TurnRow`. */
export function mapTurnRow(store: NodeHostStore, row: DbRow): TurnRow {
  void store;
  return {
    id: readString(row, "id"),
    sessionId: readString(row, "session_id"),
    taskId: readNullableString(row, "task_id") ?? "",
    runtimeGeneration: readNumber(row, "runtime_generation"),
    owner: readString(row, "owner"),
    leaseToken: readString(row, "lease_token"),
    leaseExpiresAtMs: readNumber(row, "lease_expires_at_ms"),
    status: readString(row, "status"),
    proposalHash: readNullableString(row, "proposal_hash"),
    resultJson: readNullableString(row, "result_json"),
    usageJson: readNullableString(row, "usage_json"),
    notificationJson: readNullableString(row, "notification_json"),
    errorCode: readNullableString(row, "error_code"),
    createdAtMs: readNumber(row, "created_at_ms"),
    updatedAtMs: readNumber(row, "updated_at_ms"),
  };
}

/** Fetch a turn row by `turnId` (optionally scoped to `sessionId`) or throw `NotFoundError`. */
export function readTurnRow(store: NodeHostStore, turnId: string, sessionId?: string): TurnRow {
  const row =
    sessionId === undefined
      ? store.queryOne("SELECT * FROM turns WHERE id = ?", turnId)
      : store.queryOne("SELECT * FROM turns WHERE id = ? AND session_id = ?", turnId, sessionId);
  if (!row) {
    throw new NotFoundError("turn not found");
  }
  return mapTurnRow(store, row);
}

/** Compute a strictly increasing per-session turn `created_at_ms` timestamp inside a transaction. */
export function nextTurnCreatedAtLocked(
  store: NodeHostStore,
  sessionId: string,
  nowMs?: number,
): number {
  const now = nowMs ?? store.nowMs();
  const row = store.queryOne(
    "SELECT COALESCE(MAX(created_at_ms), 0) AS latest FROM turns WHERE session_id = ?",
    sessionId,
  );
  const latest = row ? readNumber(row, "latest") : 0;
  return Math.max(now, latest + 1);
}

/** Interrupt an active turn and fence all active child tasks inside the current transaction. */
export function interruptTurnAndTasksLocked(
  store: NodeHostStore,
  turnId: string,
  sessionId: string,
  reason: string,
  nowMs: number,
  turnMeta?: { runtimeGeneration: number; taskId?: string },
): number {
  let runtimeGeneration = turnMeta?.runtimeGeneration;
  let taskIdMeta = turnMeta?.taskId;
  if (runtimeGeneration === undefined) {
    const turnInfo = store.queryOne("SELECT runtime_generation, task_id FROM turns WHERE id = ?", turnId);
    runtimeGeneration = turnInfo ? readNumber(turnInfo, "runtime_generation") : 0;
    taskIdMeta = turnInfo ? (readNullableString(turnInfo, "task_id") ?? undefined) : undefined;
  }

  store.db
    .prepare("UPDATE turns SET status = 'interrupted', error_code = ?, updated_at_ms = ? WHERE id = ?")
    .run(reason, nowMs, turnId);

  const activeTasks = store.queryAll(
    "SELECT id, parent_tool_call_id, runtime_generation FROM tasks WHERE turn_id = ? AND status IN ('running', 'cancellation_requested')",
    turnId,
  );
  for (const taskRow of activeTasks) {
    const taskId = readString(taskRow, "id");
    store.db
      .prepare("UPDATE tasks SET status = 'interrupted', error_code = ? WHERE id = ?")
      .run(reason, taskId);
    store.appendEvent("task.interrupted", sessionId, {
      taskId,
      turnId,
      parentToolCallId: readString(taskRow, "parent_tool_call_id"),
      status: "interrupted",
      runtimeGeneration: readNumber(taskRow, "runtime_generation"),
    });
  }

  return store.appendEvent("turn.interrupted", sessionId, {
    turnId,
    status: "interrupted",
    reason,
    runtimeGeneration,
    ...(taskIdMeta ? { taskId: taskIdMeta } : {}),
  });
}

/** Bind a queued `session_collaboration_messages` prompt onto `turnId` inside a transaction. */
export function collaborationBindLocked(
  store: NodeHostStore,
  sessionMessageId: string,
  turnId: string,
  sessionId: string,
  nowMs: number,
): void {
  const row = store.queryOne(
    "SELECT id, target_session_id, status, turn_id FROM session_collaboration_messages WHERE id = ?",
    sessionMessageId,
  );
  if (!row) {
    throw new NotFoundError("session message not found");
  }
  const toSessionId = readString(row, "target_session_id");
  if (toSessionId !== sessionId) {
    throw new FailedPreconditionError("CONFLICT: collaboration prompt belongs to another session");
  }
  const status = readString(row, "status");
  const existingTurnId = readNullableString(row, "turn_id");
  if (status !== "queued" || existingTurnId !== null) {
    throw new FailedPreconditionError("CONFLICT: collaboration prompt already bound");
  }
  const updated = store.db
    .prepare(
      `UPDATE session_collaboration_messages
       SET status = 'running', turn_id = ?, updated_at = ?
       WHERE id = ? AND status = 'queued' AND turn_id IS NULL`,
    )
    .run(turnId, nowMs, sessionMessageId);
  if (updated.changes === 0) {
    throw new FailedPreconditionError("CONFLICT: collaboration prompt already bound");
  }
}

/** Settle any bound collaboration prompt when `turnId` reaches a terminal status. */
export function collaborationSettleLocked(
  store: NodeHostStore,
  turnId: string,
  turnStatus: string,
  nowMs: number,
  errorCode?: string | null,
): void {
  const row = store.queryOne(
    "SELECT * FROM session_collaboration_messages WHERE turn_id = ? LIMIT 1",
    turnId,
  );
  if (!row || readString(row, "status") !== "running") {
    return;
  }
  const messageId = readString(row, "id");
  const settledStatus =
    turnStatus === "completed" ? "completed" : turnStatus === "error" ? "failed" : "cancelled";

  let resultText: string | null = null;
  if (settledStatus === "completed") {
    const messageRows = store.queryAll(
      "SELECT message_json FROM turn_messages WHERE turn_id = ? ORDER BY sequence DESC",
      turnId,
    );
    for (const msgRow of messageRows) {
      const parsed = parseStoredJsonObject(readString(msgRow, "message_json"));
      if (parsed && readOwnField(parsed, "role") === "assistant") {
        const rawContent = readOwnField(parsed, "content");
        const contentStr =
          typeof rawContent === "string" ? rawContent : rawContent == null ? "" : String(rawContent);
        resultText = Array.from(contentStr).slice(0, 12_000).join("");
        break;
      }
    }
  }

  store.db
    .prepare(
      `UPDATE session_collaboration_messages
       SET status = ?, result = ?, error = ?, updated_at = ?
       WHERE id = ? AND status = 'running'`,
    )
    .run(settledStatus, resultText, errorCode ?? null, nowMs, messageId);

  const notifyOnCompletion = readNumber(row, "notify_on_completion", 0);
  if (notifyOnCompletion === 0 || readString(row, "kind") === "completion") {
    return;
  }
  const existingCallback = store.queryOne(
    "SELECT 1 AS present FROM session_collaboration_messages WHERE reply_to_message_id = ? AND kind = 'completion'",
    messageId,
  );
  if (existingCallback) return;

  const sourceSessionId = readString(row, "source_session_id");
  const activeSource = store.queryOne(
    "SELECT 1 AS present FROM sessions WHERE id = ? AND status != 'soft_deleted' AND (deleted_at_ms IS NULL OR deleted_at_ms = 0)",
    sourceSessionId,
  );
  if (!activeSource) return;

  const targetSessionId = readString(row, "target_session_id");
  const callbackContent = canonicalJsonStringify({
    sessionId: targetSessionId,
    messageId,
    turnId,
    status: settledStatus,
    result: resultText,
    error: errorCode ?? null,
  });
  store.db
    .prepare(
      `INSERT INTO session_collaboration_messages(
         id, plugin_id, source_session_id, source_title, target_session_id, target_title,
         kind, content, status, notify_on_completion, turn_id, reply_to_message_id,
         idempotency_key, remaining_hops, permission_ceiling, result, error, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'completion', ?, 'queued', 0, NULL, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
    )
    .run(
      store.generateId("session_message"),
      readString(row, "plugin_id"),
      targetSessionId,
      readString(row, "target_title"),
      sourceSessionId,
      readString(row, "source_title"),
      callbackContent,
      messageId,
      `completion:${messageId}`,
      Math.max(0, readNumber(row, "remaining_hops", 1) - 1),
      readString(row, "permission_ceiling"),
      nowMs,
      nowMs,
    );
}

/**
 * Validate turn lease ownership inside an active transaction.
 * If expired (and `!allowCancellation`), interrupts the turn + tasks cleanly in SQLite so the
 * caller can commit the fence before throwing `LEASE_EXPIRED`.
 */
export function verifyTurnLeaseLocked(
  store: NodeHostStore,
  input: VerifyTurnLeaseInput,
): LeaseCheckOutcome {
  const row = readTurnRow(store, input.turnId, input.sessionId);
  const fenceError =
    input.createFenceError ?? ((code: string) => new FailedPreconditionError(code));
  const taskId = input.taskId ?? "";
  if (input.forbidTaskTurn ? row.taskId : (row.taskId || taskId) && row.taskId !== taskId) {
    throw fenceError("TURN_TASK");
  }
  if (row.status === "interrupted") {
    throw fenceError("TURN_INTERRUPTED");
  }
  if (row.status === "cancellation_requested" && !input.allowCancellation) {
    throw fenceError("TURN_CANCELLED");
  }
  if (row.status !== "running" && row.status !== "cancellation_requested") {
    throw fenceError("TURN_TERMINAL");
  }
  if (row.runtimeGeneration !== input.runtimeGeneration) {
    throw fenceError("RUNTIME_GENERATION");
  }
  if (row.owner !== input.owner) {
    throw fenceError("TURN_OWNER");
  }
  if (row.leaseToken !== input.leaseToken) {
    throw fenceError("TURN_LEASE");
  }
  const now = input.nowMs ?? store.nowMs();
  if (now >= row.leaseExpiresAtMs && !input.allowCancellation) {
    interruptTurnAndTasksLocked(store, row.id, row.sessionId, "lease_expired", now, {
      runtimeGeneration: row.runtimeGeneration,
      taskId: row.taskId || undefined,
    });
    return { ok: false, error: fenceError("LEASE_EXPIRED") };
  }
  return { ok: true, row };
}

/** Validate a turn lease in its own transaction, persisting any `LEASE_EXPIRED` fence before throwing. */
export function verifyTurnLease(store: NodeHostStore, input: VerifyTurnLeaseInput): TurnRow {
  const outcome = store.withImmediateTransaction<CommittedOutcome<TurnRow>>(() => {
    const check = verifyTurnLeaseLocked(store, input);
    if (!check.ok) {
      return { ok: false, error: check.error };
    }
    return { ok: true, value: check.row };
  });
  if (!outcome.ok) {
    throw outcome.error;
  }
  return outcome.value;
}

/** Serialize an internal committed turn result JSON object into its gRPC `TurnResult` shape. */
export function formatTurnResultProto(result: JsonRecord): ProtoTurnResult {
  const rawMessages = readOwnField(result, "messages");
  const messagesJson = Array.isArray(rawMessages)
    ? rawMessages.map((msg) => canonicalJsonStringify(msg))
    : [];
  const rawUsage = readOwnField(result, "usage");
  const rawNotification = readOwnField(result, "notification");
  const errorCode = readOwnField(result, "errorCode");
  const resultHash = readOwnField(result, "resultHash");
  const eventRevision = readOwnField(result, "eventRevision");
  const taskId = readOwnField(result, "taskId");

  return {
    turnId: String(readOwnField(result, "turnId") ?? ""),
    sessionId: String(readOwnField(result, "sessionId") ?? ""),
    taskId: typeof taskId === "string" ? taskId : "",
    status: String(readOwnField(result, "status") ?? ""),
    runtimeGeneration: Number(readOwnField(result, "runtimeGeneration") ?? 0),
    messagesJson,
    usageJson: rawUsage !== undefined && rawUsage !== null ? canonicalJsonStringify(rawUsage) : "",
    notificationJson:
      rawNotification !== undefined && rawNotification !== null
        ? canonicalJsonStringify(rawNotification)
        : "",
    errorCode: typeof errorCode === "string" ? errorCode : "",
    resultHash: typeof resultHash === "string" ? resultHash : "",
    eventRevision: typeof eventRevision === "number" ? eventRevision : 0,
  };
}
