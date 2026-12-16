import { createHash, randomBytes } from "node:crypto";
import * as grpc from "@grpc/grpc-js";
import { FailedPreconditionError, HostServiceError, NotFoundError } from "./errors.js";
import { canonicalJsonStringify } from "./json.js";
import { readOwnField } from "./rpc-fields.js";
import {
  readNullableString,
  readNumber,
  readString,
  type DbRow,
  type NodeHostStore,
} from "./store.js";
import type { JsonRecord } from "./turn-usage.js";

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
  nowMs?: number;
};

export type LeaseCheckOutcome =
  | { ok: true; row: TurnRow }
  | { ok: false; error: FailedPreconditionError };

export type CommittedOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; error: Error };

/** Return lowercase hex SHA-256 digest of a UTF-8 string. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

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
): number {
  store.db
    .prepare("UPDATE turns SET status = 'interrupted', error_code = ?, updated_at_ms = ? WHERE id = ?")
    .run(reason, nowMs, turnId);

  const activeTasks = store.queryAll(
    "SELECT id FROM tasks WHERE turn_id = ? AND status IN ('running', 'cancellation_requested')",
    turnId,
  );
  for (const taskRow of activeTasks) {
    const taskId = readString(taskRow, "id");
    store.db
      .prepare("UPDATE tasks SET status = 'interrupted', error_code = ? WHERE id = ?")
      .run(reason, taskId);
    store.appendEvent("task.interrupted", sessionId, {
      turnId,
      taskId,
      errorCode: reason,
    });
  }

  return store.appendEvent("turn.interrupted", sessionId, {
    turnId,
    errorCode: reason,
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
    "SELECT id, status FROM session_collaboration_messages WHERE turn_id = ? LIMIT 1",
    turnId,
  );
  if (!row || readString(row, "status") !== "running") {
    return;
  }
  const settledStatus =
    turnStatus === "completed" ? "completed" : turnStatus === "error" ? "failed" : "cancelled";
  store.db
    .prepare(
      `UPDATE session_collaboration_messages
       SET status = ?, updated_at = ?, error = ?
       WHERE id = ? AND status = 'running'`,
    )
    .run(settledStatus, nowMs, errorCode ?? null, readString(row, "id"));
}

/**
 * Validate turn lease ownership inside an active transaction.
 * If expired (and `!allowCancellation`), interrupts the turn + tasks cleanly in SQLite so the
 * caller can commit the fence before throwing `FailedPreconditionError("LEASE_EXPIRED")`.
 */
export function verifyTurnLeaseLocked(
  store: NodeHostStore,
  input: VerifyTurnLeaseInput,
): LeaseCheckOutcome {
  const row = readTurnRow(store, input.turnId, input.sessionId);
  const taskId = input.taskId ?? "";
  if ((row.taskId || taskId) && row.taskId !== taskId) {
    throw new FailedPreconditionError("TURN_TASK");
  }
  if (row.status === "interrupted") {
    throw new FailedPreconditionError("TURN_INTERRUPTED");
  }
  if (row.status === "cancellation_requested" && !input.allowCancellation) {
    throw new FailedPreconditionError("TURN_CANCELLED");
  }
  if (row.status !== "running" && row.status !== "cancellation_requested") {
    throw new FailedPreconditionError("TURN_TERMINAL");
  }
  if (row.runtimeGeneration !== input.runtimeGeneration) {
    throw new FailedPreconditionError("RUNTIME_GENERATION");
  }
  if (row.owner !== input.owner) {
    throw new FailedPreconditionError("TURN_OWNER");
  }
  if (row.leaseToken !== input.leaseToken) {
    throw new FailedPreconditionError("TURN_LEASE");
  }
  const now = input.nowMs ?? store.nowMs();
  if (now >= row.leaseExpiresAtMs && !input.allowCancellation) {
    interruptTurnAndTasksLocked(store, row.id, row.sessionId, "lease_expired", now);
    return { ok: false, error: new FailedPreconditionError("LEASE_EXPIRED") };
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
