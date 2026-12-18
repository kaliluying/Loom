import { AlreadyExistsError, FailedPreconditionError, InvalidArgumentError, NotFoundError, ResourceExhaustedError } from "./errors.js";
import { compactJsonStringify } from "./json.js";
import { sha256Hex } from "./path-safety.js";
import { readOwnField, readNumberField, readStringField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { type DbRow, type NodeHostStore, readNumber, readString } from "./store.js";
import { type CommittedOutcome, generateLeaseToken, interruptTurnAndTasksLocked, readTurnRow, TURN_LEASE_DURATION_MS, verifyTurnLeaseLocked } from "./turn-leases.js";

type TaskLease = {
  sessionId: string;
  turnId: string;
  taskId: string;
  runtimeGeneration: number;
  owner: string;
  leaseToken: string;
};

function leaseInput(request: unknown): TaskLease {
  return {
    sessionId: readStringField(request, "sessionId"),
    turnId: readStringField(request, "turnId"),
    taskId: readStringField(request, "taskId"),
    runtimeGeneration: readNumberField(request, "runtimeGeneration"),
    owner: readStringField(request, "owner"),
    leaseToken: readStringField(request, "leaseToken"),
  };
}

function taskRow(store: NodeHostStore, sessionId: string, taskId: string): DbRow {
  const row = store.queryOne("SELECT * FROM tasks WHERE id = ? AND session_id = ?", taskId, sessionId);
  if (!row) throw new NotFoundError("task not found");
  return row;
}

function taskResponse(row: DbRow, lease = false) {
  return {
    sessionId: readString(row, "session_id"), turnId: readString(row, "turn_id"),
    taskId: readString(row, "id"), parentToolCallId: readString(row, "parent_tool_call_id"),
    runtimeGeneration: readNumber(row, "runtime_generation"), owner: readString(row, "owner"),
    leaseToken: lease ? readString(row, "lease_token") : "",
    leaseExpiresAtMs: readNumber(row, "lease_expires_at_ms"),
    status: readString(row, "status"), report: readString(row, "report"), errorCode: readString(row, "error_code"),
  };
}

function taskEvent(store: NodeHostStore, row: DbRow, status: string): void {
  store.appendEvent(status === "error" ? "task.failed" : `task.${status}`, readString(row, "session_id"), {
    taskId: readString(row, "id"), turnId: readString(row, "turn_id"),
    parentToolCallId: readString(row, "parent_tool_call_id"), status,
    runtimeGeneration: readNumber(row, "runtime_generation"),
  });
}

function committed<T>(store: NodeHostStore, fn: () => CommittedOutcome<T>): T {
  const outcome = store.withImmediateTransaction(fn);
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

function checkIdentity(row: DbRow, lease: TaskLease): void {
  if (readString(row, "turn_id") !== lease.turnId ||
      readNumber(row, "runtime_generation") !== lease.runtimeGeneration ||
      readString(row, "owner") !== lease.owner || readString(row, "lease_token") !== lease.leaseToken) {
    throw new FailedPreconditionError("TASK_LEASE");
  }
}

function checkTask(store: NodeHostStore, lease: TaskLease, cancelled = false): CommittedOutcome<DbRow> {
  const row = taskRow(store, lease.sessionId, lease.taskId);
  checkIdentity(row, lease);
  const parent = readTurnRow(store, lease.turnId, lease.sessionId);
  if (parent.runtimeGeneration !== lease.runtimeGeneration) throw new FailedPreconditionError("RUNTIME_GENERATION");
  if (cancelled && readString(row, "status") === "cancellation_requested" && parent.status === "cancellation_requested") {
    return { ok: true, value: row };
  }
  if (readString(row, "status") !== "running" || parent.status !== "running") {
    throw new FailedPreconditionError(`TASK_${readString(row, "status").toUpperCase()}`);
  }
  const now = store.nowMs();
  if (now >= Math.min(parent.leaseExpiresAtMs, readNumber(row, "lease_expires_at_ms"))) {
    if (parent.leaseExpiresAtMs <= readNumber(row, "lease_expires_at_ms")) {
      interruptTurnAndTasksLocked(store, parent.id, parent.sessionId, "lease_expired", now, {
        runtimeGeneration: parent.runtimeGeneration, taskId: parent.taskId || undefined,
      });
    } else {
      for (const active of store.queryAll("SELECT * FROM tasks WHERE turn_id = ? AND status IN ('running', 'cancellation_requested')", lease.turnId)) {
        const activeId = readString(active, "id");
        store.db.prepare("UPDATE tasks SET status = 'interrupted', error_code = 'lease_expired' WHERE id = ?").run(activeId);
        taskEvent(store, active, "interrupted");
      }
    }
    return { ok: false, error: new FailedPreconditionError("LEASE_EXPIRED") };
  }
  return { ok: true, value: row };
}

export function checkTaskLeaseLocked(store: NodeHostStore, lease: TaskLease): Error | null {
  const check = checkTask(store, lease);
  return check.ok ? null : check.error;
}

export const registerTaskLeasesModule: HostControlModule = (registry, { store }) => {
  registry.registerUnary("BeginTask", (request) => {
    const lease = leaseInput(request);
    const parentToolCallId = readStringField(request, "parentToolCallId");
    if ([lease.taskId, parentToolCallId].some(value => !value || Array.from(value).length > 256)) {
      throw new InvalidArgumentError("Task identities must contain 1 to 256 characters");
    }
    return taskResponse(committed(store, () => {
      const parent = readTurnRow(store, lease.turnId, lease.sessionId);
      const check = verifyTurnLeaseLocked(store, { ...lease, taskId: parent.taskId });
      if (!check.ok) return check;
      const previous = store.queryOne("SELECT * FROM tasks WHERE id = ?", lease.taskId);
      if (previous) {
        if (readString(previous, "turn_id") !== lease.turnId || readString(previous, "session_id") !== lease.sessionId || readString(previous, "parent_tool_call_id") !== parentToolCallId) {
          throw new AlreadyExistsError("IDEMPOTENCY_CONFLICT");
        }
        return { ok: true, value: previous };
      }
      if (store.queryOne("SELECT 1 AS present FROM tasks WHERE turn_id = ? AND status IN ('running', 'cancellation_requested')", lease.turnId)) {
        throw new ResourceExhaustedError("TASK_LIMIT");
      }
      if (store.queryOne("SELECT 1 AS present FROM tasks WHERE turn_id = ? AND parent_tool_call_id = ?", lease.turnId, parentToolCallId)) {
        throw new AlreadyExistsError("IDEMPOTENCY_CONFLICT");
      }
      store.db.prepare(`INSERT INTO tasks(id, session_id, turn_id, parent_tool_call_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running')`).run(lease.taskId, lease.sessionId, lease.turnId, parentToolCallId, lease.runtimeGeneration, `task:${lease.taskId}`, generateLeaseToken(), parent.leaseExpiresAtMs);
      const row = taskRow(store, lease.sessionId, lease.taskId);
      taskEvent(store, row, "started");
      return { ok: true, value: row };
    }), true);
  });

  registry.registerUnary("RenewTaskLease", request => {
    const lease = leaseInput(request);
    return taskResponse(committed(store, () => {
      const check = checkTask(store, lease);
      if (!check.ok) return check;
      const parent = readTurnRow(store, lease.turnId, lease.sessionId);
      const nextToken = generateLeaseToken();
      store.db.prepare("UPDATE tasks SET lease_token = ?, lease_expires_at_ms = ? WHERE id = ?").run(
        nextToken, Math.min(store.nowMs() + TURN_LEASE_DURATION_MS, parent.leaseExpiresAtMs), lease.taskId);
      return { ok: true, value: taskRow(store, lease.sessionId, lease.taskId) };
    }), true);
  });

  registry.registerUnary("CommitTaskResult", request => {
    const lease = leaseInput(readOwnField(request, "lease"));
    const status = readStringField(request, "status");
    const report = readStringField(request, "report");
    const errorCode = readStringField(request, "errorCode");
    if (!["completed", "error", "cancelled"].includes(status) || Array.from(report).length > 12_000 || Array.from(errorCode).length > 256) {
      throw new InvalidArgumentError("invalid Task terminal result");
    }
    const hash = sha256Hex(compactJsonStringify([status, report, errorCode]));
    return taskResponse(committed(store, () => {
      const row = taskRow(store, lease.sessionId, lease.taskId);
      checkIdentity(row, lease);
      if (readString(row, "proposal_hash") === hash) return { ok: true, value: row };
      const check = checkTask(store, lease, status === "cancelled");
      if (!check.ok) return check;
      store.db.prepare("UPDATE tasks SET status = ?, report = ?, error_code = ?, proposal_hash = ? WHERE id = ?").run(status, report, errorCode, hash, lease.taskId);
      taskEvent(store, row, status);
      return { ok: true, value: taskRow(store, lease.sessionId, lease.taskId) };
    }));
  });

  registry.registerUnary("GetTask", request => taskResponse(taskRow(store, readStringField(request, "sessionId"), readStringField(request, "taskId"))));
};
