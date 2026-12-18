import { AlreadyExistsError, FailedPreconditionError, NotFoundError } from "./errors.js";
import { msToIsoString } from "./rpc-fields.js";
import { readNullableNumber, readNumber, readString, type DbRow, type NodeHostStore } from "./store.js";

export const PLAN_APPROVAL_TIMEOUT_MS = 30 * 60 * 1000;

export function planProposal(row: DbRow) {
  const timestamp = (key: string) => {
    const value = readNullableNumber(row, key);
    if (value === null) return "";
    const iso = msToIsoString(value);
    return value % 1000 === 0 ? iso.replace(/\.000Z$/, "Z") : iso.replace(/Z$/, "000Z");
  };
  const path = readString(row, "artifact_relative_path");
  const hash = readString(row, "artifact_sha256");
  const size = readNullableNumber(row, "artifact_size_bytes");
  return {
    id: readString(row, "request_id"), sessionId: readString(row, "session_id"),
    turnId: readString(row, "turn_id"), toolCallId: readString(row, "tool_call_id"),
    kind: readString(row, "kind") || "plan", plan: readString(row, "plan_json"), markdown: readString(row, "plan_json"),
    title: readString(row, "title"), question: readString(row, "question"), status: readString(row, "status"),
    createdAt: timestamp("created_at"), updatedAt: timestamp("updated_at"),
    expiresAt: timestamp("expires_at"), resolvedAt: timestamp("resolved_at"),
    action: readString(row, "action"), targetPermissionMode: readString(row, "target_permission_mode"),
    errorCode: readString(row, "error_code"), version: readNumber(row, "version"),
    executionId: readString(row, "execution_id"), executionState: readString(row, "execution_state"),
    ...(path && hash && size !== null ? { artifact: { relativePath: path, sha256: hash, sizeBytes: Math.max(0, size) } } : {}),
  };
}

export function planExecution(row: DbRow) {
  const p = planProposal(row);
  if (!p.executionId || !p.executionState || !p.artifact || !p.targetPermissionMode) return undefined;
  return {
    id: p.executionId, proposalId: p.id, sessionId: p.sessionId, kind: p.kind,
    plan: p.plan, title: p.title, question: p.question, artifact: p.artifact,
    targetPermissionMode: p.targetPermissionMode, state: p.executionState,
  };
}

export function planSession(store: NodeHostStore, sessionId: string): DbRow {
  const session = store.queryOne("SELECT * FROM sessions WHERE id = ?", sessionId);
  if (!session) throw new NotFoundError("PLAN_SESSION_NOT_FOUND");
  return session;
}

export function hasActivePlanExecution(store: NodeHostStore, sessionId: string): boolean {
  return Boolean(store.queryOne("SELECT 1 FROM plan_approvals WHERE session_id = ? AND execution_state IN ('queued', 'running')", sessionId));
}

export function expirePlanApprovals(store: NodeHostStore): void {
  store.withImmediateTransaction(() => {
    const now = store.nowMs();
    const rows = store.queryAll("SELECT * FROM plan_approvals WHERE status = 'pending' AND expires_at <= ?", now);
    store.db.prepare("UPDATE plan_approvals SET status = 'expired', resolved_at = ?, updated_at = ?, error_code = 'PLAN_APPROVAL_TIMEOUT', version = version + 1 WHERE status = 'pending' AND expires_at <= ?").run(now, now, now);
    for (const row of rows) {
      const p = planProposal(row);
      store.appendEvent("plan_approval_expired", p.sessionId, {
        proposalId: p.id, sessionId: p.sessionId, turnId: p.turnId, toolCallId: p.toolCallId,
        status: "expired", errorCode: "PLAN_APPROVAL_TIMEOUT",
      });
    }
  });
}

export function recoverPlanApprovals(store: NodeHostStore): void {
  store.withImmediateTransaction(() => {
    const now = store.nowMs();
    const pending = store.queryAll("SELECT * FROM plan_approvals WHERE status = 'pending'");
    const active = store.queryAll("SELECT * FROM plan_approvals WHERE execution_state IN ('queued', 'running')");
    store.db.prepare("UPDATE plan_approvals SET status = 'interrupted', resolved_at = ?, updated_at = ?, error_code = 'PLAN_APPROVAL_INTERRUPTED', version = version + 1 WHERE status = 'pending'").run(now, now);
    store.db.prepare("UPDATE plan_approvals SET execution_state = 'interrupted', updated_at = ?, error_code = 'PLAN_EXECUTION_INTERRUPTED', version = version + 1 WHERE execution_state IN ('queued', 'running')").run(now);
    for (const row of pending) {
      const p = planProposal(row);
      store.appendEvent("plan_approval_interrupted", p.sessionId, {
        proposalId: p.id, sessionId: p.sessionId, turnId: p.turnId, toolCallId: p.toolCallId,
        status: "interrupted", errorCode: "PLAN_APPROVAL_INTERRUPTED", reason: "host_restart",
      });
    }
    for (const row of active) {
      const p = planProposal(row);
      store.appendEvent("plan_execution_interrupted", p.sessionId, {
        proposalId: p.id, sessionId: p.sessionId, executionId: p.executionId,
        state: "interrupted", errorCode: "PLAN_EXECUTION_INTERRUPTED", reason: "host_restart",
      });
    }
  });
}

export function claimPlanExecution(store: NodeHostStore, id: string) {
  return store.withImmediateTransaction(() => {
    const row = store.queryOne("SELECT * FROM plan_approvals WHERE execution_id = ?", id);
    if (!row) throw new NotFoundError("PLAN_EXECUTION_NOT_FOUND");
    if (row.execution_state !== "queued") throw new FailedPreconditionError("PLAN_EXECUTION_STALE");
    const changed = store.db.prepare("UPDATE plan_approvals SET execution_state = 'running', updated_at = ?, version = version + 1 WHERE execution_id = ? AND execution_state = 'queued' AND version = ?").run(store.nowMs(), id, readNumber(row, "version"));
    if (changed.changes !== 1) throw new FailedPreconditionError("PLAN_EXECUTION_STALE");
    store.appendEvent("plan_execution_claimed", readString(row, "session_id"), {
      proposalId: row.request_id, sessionId: row.session_id, executionId: id, state: "running",
    });
    return { execution: planExecution({ ...row, execution_state: "running" }) };
  });
}

export function finishPlanExecution(store: NodeHostStore, id: string, status: string, errorCode: string) {
  if (status !== "completed" && status !== "interrupted") throw new FailedPreconditionError("PLAN_EXECUTION_STATUS_INVALID");
  return store.withImmediateTransaction(() => {
    const row = store.queryOne("SELECT * FROM plan_approvals WHERE execution_id = ?", id);
    if (!row) throw new NotFoundError("PLAN_EXECUTION_NOT_FOUND");
    if (row.execution_state === "completed" || row.execution_state === "interrupted") {
      if (row.execution_state !== status) throw new AlreadyExistsError("PLAN_EXECUTION_CONFLICT");
      return { execution: planExecution(row) };
    }
    if (row.execution_state !== "queued" && row.execution_state !== "running") throw new FailedPreconditionError("PLAN_EXECUTION_STALE");
    const storedError = status === "interrupted" ? errorCode || "PLAN_EXECUTION_INTERRUPTED" : null;
    const changed = store.db.prepare("UPDATE plan_approvals SET execution_state = ?, updated_at = ?, version = version + 1, error_code = ? WHERE execution_id = ? AND execution_state IN ('queued', 'running') AND version = ?").run(status, store.nowMs(), storedError, id, readNumber(row, "version"));
    if (changed.changes !== 1) throw new FailedPreconditionError("PLAN_EXECUTION_STALE");
    store.appendEvent("plan_execution_finished", readString(row, "session_id"), {
      proposalId: row.request_id, sessionId: row.session_id, executionId: id, state: status, errorCode: storedError,
    });
    return { execution: planExecution({ ...row, execution_state: status }) };
  });
}
