import { randomUUID } from "node:crypto";
import { status as grpcStatus } from "@grpc/grpc-js";
import { AlreadyExistsError, FailedPreconditionError, HostServiceError, InvalidArgumentError, NotFoundError } from "./errors.js";
import { PLAN_MAX_MARKDOWN_BYTES, publishPlanArtifact, verifyPlanArtifact } from "./plan-artifacts.js";
import {
  PLAN_APPROVAL_TIMEOUT_MS,
  claimPlanExecution,
  expirePlanApprovals,
  finishPlanExecution,
  hasActivePlanExecution,
  planExecution,
  planProposal,
  planSession,
} from "./plan-state.js";
import { readOptionalNumberField, readStringField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { readNumber, readString, type DbRow, type NodeHostStore } from "./store.js";

function planIdentity(request: unknown) {
  return {
    sessionId: readStringField(request, "sessionId"),
    turnId: readStringField(request, "turnId"),
    toolCallId: readStringField(request, "toolCallId"),
  };
}

function contractInput(request: unknown) {
  const identity = planIdentity(request);
  const kind = readStringField(request, "kind") || "plan";
  if ((kind !== "plan" && kind !== "goal") || Object.values(identity).some((value) => !value.trim())) {
    throw new InvalidArgumentError("PLAN_INVALID_ARGUMENT");
  }
  return { ...identity, kind };
}

function requireRunningTurn(store: NodeHostStore, sessionId: string, turnId: string): void {
  if (!store.queryOne("SELECT 1 FROM turns WHERE id = ? AND session_id = ? AND status = 'running'", turnId, sessionId)) {
    throw new FailedPreconditionError("PLAN_APPROVAL_STALE");
  }
}

function workspaceOf(session: DbRow): string {
  const workspace = readString(session, "project_root").trim();
  if (!workspace) throw new FailedPreconditionError("PLAN_WORKSPACE_REQUIRED");
  return workspace;
}

function enterPlan(store: NodeHostStore, request: unknown) {
  const input = contractInput(request);
  const { sessionId, turnId, kind } = input;
  expirePlanApprovals(store);
  return store.withImmediateTransaction(() => {
    const session = planSession(store, sessionId);
    workspaceOf(session);
    if (session.mode !== "agent") throw new FailedPreconditionError("PLAN_ALREADY_ACTIVE");
    requireRunningTurn(store, sessionId, turnId);
    if (hasActivePlanExecution(store, sessionId)) throw new FailedPreconditionError("PLAN_APPROVAL_STALE");
    store.db.prepare("UPDATE sessions SET mode = ?, updated_at_ms = ? WHERE id = ?").run(kind, store.nowMs(), sessionId);
    store.appendEvent("plan_entered", sessionId, { ...input, mode: kind });
    return { ok: true, state: kind, kind };
  });
}

function proposalById(store: NodeHostStore, id: string): DbRow {
  const row = store.queryOne("SELECT * FROM plan_approvals WHERE request_id = ?", id);
  if (!row) throw new NotFoundError("PLAN_NOT_FOUND");
  return row;
}

function submitPlan(store: NodeHostStore, request: unknown) {
  const input = contractInput(request);
  const { sessionId, turnId, toolCallId, kind } = input;
  const title = readStringField(request, "title").trim();
  const markdown = readStringField(request, "markdown");
  const question = readStringField(request, "question").trim();
  if (!title || !markdown.trim() || !question) throw new InvalidArgumentError("PLAN_INVALID_ARGUMENT");
  const bytes = Buffer.from(markdown, "utf8");
  if (bytes.length > PLAN_MAX_MARKDOWN_BYTES) throw new InvalidArgumentError("PLAN_MARKDOWN_TOO_LARGE");
  expirePlanApprovals(store);
  const id = randomUUID();
  let discard = () => {};
  try {
    return store.withImmediateTransaction(() => {
      const session = planSession(store, sessionId);
      if (session.mode === "agent") throw new FailedPreconditionError("PLAN_NOT_ACTIVE");
      if (session.mode !== kind) throw new FailedPreconditionError("PLAN_KIND_MISMATCH");
      requireRunningTurn(store, sessionId, turnId);
      if (store.queryOne("SELECT 1 FROM plan_approvals WHERE session_id = ? AND status = 'pending'", sessionId)) {
        throw new FailedPreconditionError("PLAN_ALREADY_PENDING");
      }
      const published = publishPlanArtifact(workspaceOf(session), kind, title, bytes);
      discard = published.discard;
      const { artifact } = published;
      const now = store.nowMs();
      store.db.prepare(
        "INSERT INTO plan_approvals (request_id, session_id, turn_id, tool_call_id, kind, plan_json, title, question, status, created_at, updated_at, expires_at, artifact_relative_path, artifact_sha256, artifact_size_bytes, version) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, 1)",
      ).run(id, sessionId, turnId, toolCallId, kind, markdown, title, question, now, now, now + PLAN_APPROVAL_TIMEOUT_MS, artifact.relativePath, artifact.sha256, artifact.sizeBytes);
      store.appendEvent("plan_submitted", sessionId, {
        proposalId: id, ...input, title, question,
        artifact: { relative_path: artifact.relativePath, sha256: artifact.sha256, size_bytes: artifact.sizeBytes },
      });
      return { status: "pending", proposal: planProposal(proposalById(store, id)) };
    });
  } catch (error) {
    // Preserve the published file if SQLite committed before a listener failed.
    if (!store.queryOne("SELECT 1 FROM plan_approvals WHERE request_id = ?", id)) discard();
    throw error;
  }
}

function resolution(row: DbRow) {
  const proposal = planProposal(row);
  return {
    ok: true, proposal, state: proposal.status === "approved" ? "inactive" : "planning",
    action: proposal.action, targetPermissionMode: proposal.targetPermissionMode, execution: planExecution(row),
  };
}

function resolvePlan(store: NodeHostStore, request: unknown) {
  const { sessionId, turnId, toolCallId } = planIdentity(request);
  const id = readStringField(request, "proposalId");
  const action = readStringField(request, "action");
  const version = readOptionalNumberField(request, "version");
  if (action !== "approve" && action !== "reject") throw new InvalidArgumentError("PLAN_INVALID_ACTION");
  expirePlanApprovals(store);
  return store.withImmediateTransaction(() => {
    const row = proposalById(store, id);
    const p = planProposal(row);
    if (p.sessionId !== sessionId || p.turnId !== turnId || p.toolCallId !== toolCallId) {
      throw new FailedPreconditionError("PLAN_APPROVAL_STALE");
    }
    if (p.status === "expired") throw new HostServiceError(grpcStatus.DEADLINE_EXCEEDED, "PLAN_APPROVAL_TIMEOUT");
    const approve = action === "approve";
    const selected = approve ? readStringField(request, "targetPermissionMode") : null;
    if (approve && !selected) throw new InvalidArgumentError("PLAN_PERMISSION_MODE_REQUIRED");
    if (selected !== null && !["ask", "accept-edits", "auto"].includes(selected)) {
      throw new InvalidArgumentError("PLAN_PERMISSION_MODE_INVALID");
    }
    if (p.status !== "pending") {
      if (p.action === action && (!approve || p.targetPermissionMode === selected)) return resolution(row);
      throw new AlreadyExistsError("PLAN_APPROVAL_CONFLICT");
    }
    if (version !== undefined && version !== p.version) throw new FailedPreconditionError("PLAN_APPROVAL_STALE");
    const session = planSession(store, sessionId);
    if (approve) {
      if (!p.artifact) throw new FailedPreconditionError("PLAN_ARTIFACT_NOT_READY");
      verifyPlanArtifact(workspaceOf(session), p.kind, p.artifact);
      if (hasActivePlanExecution(store, sessionId)) throw new FailedPreconditionError("PLAN_EXECUTION_ACTIVE");
    }
    const now = store.nowMs();
    const status = approve ? "approved" : "rejected";
    const executionId = approve ? randomUUID() : null;
    const executionState = approve ? "queued" : null;
    if (approve) {
      const changed = store.db.prepare("UPDATE sessions SET mode = 'agent', permission_mode = ?, updated_at_ms = ? WHERE id = ? AND mode = ?").run(selected, now, sessionId, p.kind);
      if (changed.changes !== 1) throw new FailedPreconditionError("PLAN_NOT_ACTIVE");
    }
    const changed = store.db.prepare(
      "UPDATE plan_approvals SET status = ?, action = ?, target_permission_mode = ?, resolved_at = ?, updated_at = ?, error_code = NULL, version = version + 1, execution_id = ?, execution_state = ? " +
      "WHERE request_id = ? AND status = 'pending' AND version = ? AND expires_at > ?",
    ).run(status, action, selected, now, now, executionId, executionState, id, p.version, now);
    if (changed.changes !== 1) throw new FailedPreconditionError("PLAN_APPROVAL_STALE");
    store.appendEvent("plan_approval_resolved", sessionId, {
      proposalId: id, sessionId, turnId, toolCallId, kind: p.kind, action, status,
      targetPermissionMode: selected, executionId, executionState,
    });
    return resolution(proposalById(store, id));
  });
}

function pendingPlans(store: NodeHostStore, sessionId: string) {
  expirePlanApprovals(store);
  const plans = store.queryAll(
    "SELECT * FROM plan_approvals WHERE status = 'pending' AND (? IS NULL OR session_id = ?) ORDER BY created_at DESC",
    sessionId || null, sessionId,
  ).map(planProposal);
  if (!sessionId) return { plans, state: "", kind: "" };
  const mode = readString(planSession(store, sessionId), "mode");
  return mode === "agent"
    ? { plans, state: "inactive", kind: "plan" }
    : { plans, state: plans.length ? "awaiting_approval" : "planning", kind: mode };
}

function abortPlan(store: NodeHostStore, sessionId: string) {
  expirePlanApprovals(store);
  return store.withImmediateTransaction(() => {
    const rows = store.queryAll("SELECT request_id FROM plan_approvals WHERE session_id = ? AND status = 'pending'", sessionId);
    const now = store.nowMs();
    store.db.prepare("UPDATE plan_approvals SET status = 'interrupted', resolved_at = ?, updated_at = ?, error_code = 'PLAN_APPROVAL_INTERRUPTED', version = version + 1 WHERE session_id = ? AND status = 'pending'").run(now, now, sessionId);
    for (const row of rows) {
      store.appendEvent("plan_approval_terminal", sessionId, {
        proposalId: row.request_id, status: "interrupted", errorCode: "PLAN_APPROVAL_INTERRUPTED",
      });
    }
    return { ok: true, changed: rows.length > 0, kind: "plan" };
  });
}

export const registerPlansModule: HostControlModule = (registry, { store }) => {
  registry.registerUnary("EnterPlan", (request) => enterPlan(store, request));
  registry.registerUnary("SubmitPlan", (request) => submitPlan(store, request));
  registry.registerUnary("GetPendingPlans", (request) => pendingPlans(store, readStringField(request, "sessionId")));
  registry.registerUnary("ResolvePlan", (request) => resolvePlan(store, request));
  registry.registerUnary("ClaimPlanExecution", (request) => claimPlanExecution(store, readStringField(request, "executionId")));
  registry.registerUnary("FinishPlanExecution", (request) => finishPlanExecution(
    store, readStringField(request, "executionId"), readStringField(request, "status"), readStringField(request, "errorCode"),
  ));
  registry.registerUnary("ListQueuedPlanExecutions", (request) => {
    const sessionId = readStringField(request, "sessionId");
    const rows = store.queryAll(
      "SELECT * FROM plan_approvals WHERE execution_state = 'queued' AND (? IS NULL OR session_id = ?) ORDER BY created_at ASC",
      sessionId || null, sessionId,
    );
    return { executions: rows.flatMap((row) => planExecution(row) ?? []) };
  });
  registry.registerUnary("AbortPlan", (request) => abortPlan(store, readStringField(request, "sessionId")));
};
