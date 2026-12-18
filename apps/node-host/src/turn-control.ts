import { FailedPreconditionError, InvalidArgumentError, NotFoundError, ResourceExhaustedError } from "./errors.js";
import { type JsonRecord, parseStoredJsonObject } from "./json.js";
import { readNumberField, readStringField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { ensureActiveSession } from "./sessions.js";
import { type DbRow, type NodeHostStore, readNumber, readString } from "./store.js";
import { AbortedError, generateLeaseToken, interruptTurnAndTasksLocked, nextTurnCreatedAtLocked, readTurnRow, TURN_LEASE_DURATION_MS, type TurnRow } from "./turn-leases.js";

type TurnCommand = {
  sessionId: string;
  runtimeGeneration: number;
  owner: string;
  taskId: string;
  turnId: string;
  leaseToken: string;
  idempotencyKey: string;
};

function validateCommand(input: TurnCommand, operation: string): void {
  if (!input.sessionId || input.sessionId.length > 256 ||
      !input.owner || input.owner.length > 256 ||
      !Number.isSafeInteger(input.runtimeGeneration) || input.runtimeGeneration <= 0 ||
      input.taskId.length > 256 || input.turnId.length > 256 ||
      (operation === "CancelTurn" && !input.turnId)) {
    throw new InvalidArgumentError("invalid turn identity");
  }
}

function admission(store: NodeHostStore, row?: TurnRow): JsonRecord {
  let position = 0;
  if (row?.status === "queued") {
    const count = store.queryOne(`SELECT COUNT(*) AS count FROM turns WHERE session_id = ?
      AND status = 'queued' AND (created_at_ms < ? OR (created_at_ms = ? AND id <= ?))`,
      row.sessionId, row.createdAtMs, row.createdAtMs, row.id);
    position = count ? readNumber(count, "count") : 0;
  }
  return {
    found: !!row, id: row?.id ?? "", session_id: row?.sessionId ?? "",
    task_id: row?.taskId ?? "", runtime_generation: row?.runtimeGeneration ?? 0,
    owner: row?.owner ?? "", lease_token: row?.status === "running" ? row.leaseToken : "",
    lease_expires_at_ms: row?.status === "running" ? row.leaseExpiresAtMs : 0,
    status: row?.status ?? "", queue_position: position,
  };
}

function admissionProto(result: DbRow): JsonRecord {
  return {
    found: result.found === true, turnId: result.id, sessionId: result.session_id,
    taskId: result.task_id, runtimeGeneration: result.runtime_generation, owner: result.owner,
    leaseToken: result.lease_token, leaseExpiresAtMs: result.lease_expires_at_ms,
    status: result.status, queuePosition: result.queue_position,
  };
}

function requestPayload(operation: string, input: TurnCommand): JsonRecord {
  return {
    operation, sessionId: input.sessionId, runtimeGeneration: input.runtimeGeneration, owner: input.owner,
    ...(operation === "EnqueueTurn" ? { taskId: input.taskId } : { turnId: input.turnId }),
    ...(operation === "CancelTurn" ? { leaseToken: input.leaseToken } : {}),
  };
}

function enqueueTurn(store: NodeHostStore, input: TurnCommand): JsonRecord {
  validateCommand(input, "EnqueueTurn");
  const hash = store.commandRequestHash(input.idempotencyKey, requestPayload("EnqueueTurn", input));
  return store.withImmediateTransaction(() => {
    ensureActiveSession(store, input.sessionId);
    const previous = store.readIdempotentResult(input.idempotencyKey, hash);
    if (previous) return admissionProto(previous);
    const count = store.queryOne("SELECT COUNT(*) AS count FROM turns WHERE session_id = ? AND status = 'queued'", input.sessionId);
    if (count && readNumber(count, "count") >= 8) throw new ResourceExhaustedError("TURN_QUEUE_FULL");
    const now = nextTurnCreatedAtLocked(store, input.sessionId);
    const id = store.generateId("turn");
    store.db.prepare(`INSERT INTO turns(id, session_id, task_id, runtime_generation, owner,
      lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, 0, 'queued', ?, ?)` )
      .run(id, input.sessionId, input.taskId || null, input.runtimeGeneration, input.owner, generateLeaseToken(), now, now);
    store.appendEvent("turn.queued", input.sessionId, {
      turnId: id, runtimeGeneration: input.runtimeGeneration, ...(input.taskId ? { taskId: input.taskId } : {}),
    });
    const result = admission(store, readTurnRow(store, id));
    store.writeIdempotentResult(input.idempotencyKey, hash, result);
    return admissionProto(result);
  });
}

function startNextTurn(store: NodeHostStore, input: TurnCommand): JsonRecord {
  validateCommand(input, "StartNextTurn");
  const hash = store.commandRequestHash(input.idempotencyKey, requestPayload("StartNextTurn", input));
  return store.withImmediateTransaction(() => {
    ensureActiveSession(store, input.sessionId);
    const previous = store.readIdempotentResult(input.idempotencyKey, hash);
    if (previous) return admissionProto(previous);
    const active = store.queryOne(`SELECT id FROM turns WHERE session_id = ?
      AND status IN ('running', 'cancellation_requested') LIMIT 1`, input.sessionId);
    const now = store.nowMs();
    if (active) {
      const row = readTurnRow(store, readString(active, "id"));
      if (now < row.leaseExpiresAtMs) throw new AbortedError("TURN_BUSY");
      interruptTurnAndTasksLocked(store, row.id, row.sessionId, "lease_expired", now);
    }
    const queued = store.queryOne(
      "SELECT id FROM turns WHERE session_id = ? AND status = 'queued' ORDER BY created_at_ms, id LIMIT 1",
      input.sessionId,
    );
    if (input.turnId && (!queued || readString(queued, "id") !== input.turnId)) {
      const requested = store.queryOne("SELECT status FROM turns WHERE id = ? AND session_id = ?", input.turnId, input.sessionId);
      if (!requested) throw new NotFoundError("turn not found");
      if (readString(requested, "status") !== "queued") throw new AbortedError("TURN_NOT_QUEUED");
      throw new AbortedError("TURN_NOT_NEXT");
    }
    let result: JsonRecord;
    if (!queued) {
      if (input.turnId) {
        readTurnRow(store, input.turnId, input.sessionId);
        throw new AbortedError("TURN_NOT_QUEUED");
      }
      result = admission(store);
    } else {
      const row = readTurnRow(store, readString(queued, "id"));
      if (row.runtimeGeneration !== input.runtimeGeneration) throw new FailedPreconditionError("RUNTIME_GENERATION");
      if (row.owner !== input.owner) throw new FailedPreconditionError("TURN_OWNER");
      store.db.prepare("UPDATE turns SET status = 'running', lease_token = ?, lease_expires_at_ms = ?, updated_at_ms = ? WHERE id = ?")
        .run(generateLeaseToken(), now + TURN_LEASE_DURATION_MS, now, row.id);
      store.appendEvent("turn.started", input.sessionId, { turnId: row.id, runtimeGeneration: input.runtimeGeneration,
        queued: true, ...(row.taskId ? { taskId: row.taskId } : {}) });
      result = admission(store, readTurnRow(store, row.id));
    }
    store.writeIdempotentResult(input.idempotencyKey, hash, result);
    return admissionProto(result);
  });
}

function cancelTurn(store: NodeHostStore, input: TurnCommand): JsonRecord {
  validateCommand(input, "CancelTurn");
  const hash = store.commandRequestHash(input.idempotencyKey, requestPayload("CancelTurn", input));
  return store.withImmediateTransaction(() => {
    const row = readTurnRow(store, input.turnId, input.sessionId);
    if (row.runtimeGeneration !== input.runtimeGeneration) throw new FailedPreconditionError("RUNTIME_GENERATION");
    if (row.owner !== input.owner) throw new FailedPreconditionError("TURN_OWNER");
    const previous = store.readIdempotentResult(input.idempotencyKey, hash);
    if (previous) return previous;
    const now = store.nowMs();
    if (row.status === "queued") {
      store.db.prepare("UPDATE turns SET status = 'cancelled', error_code = 'user_cancelled', updated_at_ms = ? WHERE id = ?")
        .run(now, row.id);
      store.appendEvent("turn.cancelled", row.sessionId, { turnId: row.id, status: "cancelled", reason: "user_cancelled",
        ...(row.taskId ? { taskId: row.taskId } : {}) });
    } else if (row.status === "running" || row.status === "cancellation_requested") {
      if (row.leaseToken !== input.leaseToken) throw new FailedPreconditionError("TURN_LEASE");
      if (row.status === "running") {
        if (now >= row.leaseExpiresAtMs) {
          interruptTurnAndTasksLocked(store, row.id, row.sessionId, "lease_expired", now);
        } else {
          store.db.prepare("UPDATE turns SET status = 'cancellation_requested', updated_at_ms = ? WHERE id = ?").run(now, row.id);
          store.appendEvent("turn.cancel_requested", row.sessionId, { turnId: row.id, status: "cancellation_requested",
            ...(row.taskId ? { taskId: row.taskId } : {}) });
          const tasks = store.queryAll("SELECT * FROM tasks WHERE turn_id = ? AND status IN ('running', 'cancellation_requested')", row.id);
          for (const task of tasks) {
            store.db.prepare("UPDATE tasks SET status = 'cancellation_requested', error_code = 'PARENT_CANCELLED' WHERE id = ?").run(readString(task, "id"));
            store.appendEvent("task.cancellation_requested", row.sessionId, { taskId: readString(task, "id"), turnId: row.id,
              parentToolCallId: readString(task, "parent_tool_call_id"), status: "cancellation_requested", runtimeGeneration: readNumber(task, "runtime_generation") });
          }
        }
      }
    }
    const final = readTurnRow(store, row.id);
    const result: JsonRecord = { turnId: final.id, sessionId: final.sessionId, taskId: final.taskId, status: final.status,
      cancellationRequested: final.status === "cancellation_requested", runtimeGeneration: final.runtimeGeneration,
      eventRevision: store.currentRevision(), resultHash: parseStoredJsonObject(final.resultJson)?.resultHash ?? "" };
    store.writeIdempotentResult(input.idempotencyKey, hash, result);
    return result;
  });
}

export const registerTurnControlModule: HostControlModule = (registry, { store }) => {
  for (const [name, handler] of [
    ["EnqueueTurn", enqueueTurn], ["StartNextTurn", startNextTurn], ["CancelTurn", cancelTurn],
  ] as const) {
    registry.registerUnary(name, (request) => handler(store, {
      sessionId: readStringField(request, "sessionId"), runtimeGeneration: readNumberField(request, "runtimeGeneration"),
      owner: readStringField(request, "owner"), taskId: readStringField(request, "taskId"),
      turnId: readStringField(request, "turnId"), leaseToken: readStringField(request, "leaseToken"),
      idempotencyKey: readStringField(request, "idempotencyKey"),
    }));
  }
};
