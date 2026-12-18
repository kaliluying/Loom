import { AlreadyExistsError, InvalidArgumentError, PermissionDeniedError } from "./errors.js";
import { compactJsonStringify, type JsonRecord, parseStoredJsonObject } from "./json.js";
import { readOwnField, readStringField } from "./rpc-fields.js";
import { readSessionRow } from "./sessions.js";
import { type DbRow, type NodeHostStore, readNumber, readNullableString, readString } from "./store.js";

export function collaborationField(params: JsonRecord, key: string, required = false, max = 256): string {
  const value = readOwnField(params, key);
  if (value !== undefined && typeof value !== "string") throw new InvalidArgumentError(`expected string: ${key}`);
  const text = readStringField(params, key).trim();
  if ((required && !text) || Array.from(text).length > max) throw new InvalidArgumentError(`invalid ${key}`);
  return text;
}

export function collaborationRow(row: DbRow): JsonRecord {
  const result: JsonRecord = {};
  for (const [key, column] of Object.entries({ id: "id", pluginId: "plugin_id", sourceSessionId: "source_session_id", sourceTitle: "source_title", targetSessionId: "target_session_id", targetTitle: "target_title", kind: "kind", content: "content", status: "status" })) {
    result[key] = readString(row, column);
  }
  result.notifyOnCompletion = readNumber(row, "notify_on_completion") !== 0;
  for (const [key, column] of Object.entries({ turnId: "turn_id", replyToMessageId: "reply_to_message_id", result: "result", error: "error" })) {
    const value = readNullableString(row, column);
    if (value !== null) result[key] = value;
  }
  result.createdAt = new Date(readNumber(row, "created_at")).toISOString();
  result.updatedAt = new Date(readNumber(row, "updated_at")).toISOString();
  return result;
}

export function collaborationPermission(store: NodeHostStore, sessionId: string): string {
  const row = readSessionRow(store, sessionId);
  let mode = readString(row, "permission_mode", "inherit");
  if (mode === "inherit") {
    const setting = store.queryOne("SELECT value_json FROM kv WHERE ns = 'settings' AND key = 'app'");
    mode = readStringField(parseStoredJsonObject(setting ? readString(setting, "value_json") : null), "defaultPermissionMode", "ask");
  }
  return ["ask", "accept-edits", "auto"].includes(mode) ? mode : "ask";
}

export function checkCollaborationTarget(store: NodeHostStore, sessionId: string, ceiling: string): void {
  const row = readSessionRow(store, sessionId);
  if (readString(row, "mode", "agent") !== "agent") throw new PermissionDeniedError("PERMISSION_DENIED: session communication requires Agent mode");
  const ranks = ["ask", "accept-edits", "auto"];
  if (ranks.indexOf(collaborationPermission(store, sessionId)) > ranks.indexOf(ceiling)) {
    throw new PermissionDeniedError("PERMISSION_DENIED: target permission mode exceeds the sending session's authorization");
  }
}

export function findCollaborationRetry(store: NodeHostStore, params: JsonRecord): DbRow | null {
  return store.queryOne("SELECT * FROM session_collaboration_messages WHERE plugin_id = ? AND source_session_id = ? AND idempotency_key = ?",
    collaborationField(params, "pluginId", true), collaborationField(params, "sourceSessionId", true), collaborationField(params, "idempotencyKey", true));
}

export function sendCollaborationLocked(store: NodeHostStore, params: JsonRecord, target: string, kind: string): JsonRecord {
  const source = collaborationField(params, "sourceSessionId", true);
  const plugin = collaborationField(params, "pluginId", true);
  const key = collaborationField(params, "idempotencyKey", true);
  const rawContent = readOwnField(params, "content");
  if (typeof rawContent !== "string" || !rawContent || Array.from(rawContent).length > 65_536) throw new InvalidArgumentError("invalid content");
  const notify = readOwnField(params, "notifyOnCompletion") ?? true;
  if (typeof notify !== "boolean") throw new InvalidArgumentError("notifyOnCompletion must be a boolean");
  if (!target || !["task", "message"].includes(kind)) throw new InvalidArgumentError("invalid target or message kind");
  const previous = findCollaborationRetry(store, params);
  if (previous) {
    if (readString(previous, "target_session_id") !== target || readString(previous, "content") !== rawContent || readString(previous, "kind") !== kind || (readNumber(previous, "notify_on_completion") !== 0) !== notify) throw new AlreadyExistsError("IDEMPOTENCY_CONFLICT");
    return collaborationRow(previous);
  }
  if (source === target) throw new InvalidArgumentError("cannot send a session message to itself");
  const ceiling = collaborationPermission(store, source);
  checkCollaborationTarget(store, source, ceiling);
  checkCollaborationTarget(store, target, ceiling);
  const pending = store.queryOne("SELECT COUNT(*) AS count FROM session_collaboration_messages WHERE target_session_id = ? AND status = 'queued'", target);
  if (pending && readNumber(pending, "count") >= 8) throw new AlreadyExistsError("AGENT_BUSY: target session inbox is full");
  const sourceTurn = collaborationField(params, "sourceTurnId");
  let remaining = 9;
  if (sourceTurn) {
    const turn = store.queryOne("SELECT status FROM turns WHERE id = ? AND session_id = ?", sourceTurn, source);
    if (!turn || readString(turn, "status") !== "running") throw new PermissionDeniedError("PERMISSION_DENIED: sending turn is no longer active");
    const message = store.queryOne("SELECT remaining_hops FROM session_collaboration_messages WHERE turn_id = ?", sourceTurn);
    if (message) remaining = readNumber(message, "remaining_hops");
  }
  if (--remaining < 1) throw new InvalidArgumentError("LIMIT_EXCEEDED: autonomous communication limit reached; await user input");
  const now = store.nowMs();
  const id = store.generateId("session_message");
  store.db.prepare(`INSERT INTO session_collaboration_messages(id, plugin_id, source_session_id, source_title, target_session_id, target_title, kind, content, status, notify_on_completion, idempotency_key, remaining_hops, permission_ceiling, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)`).run(id, plugin, source, readString(readSessionRow(store, source), "title") || source, target, readString(readSessionRow(store, target), "title") || target, kind, rawContent, Number(notify), key, remaining, ceiling, now, now);
  const row = store.queryOne("SELECT * FROM session_collaboration_messages WHERE id = ?", id);
  if (!row) throw new Error("inserted collaboration message missing");
  return collaborationRow(row);
}

export function insertCollaborationCallbackLocked(store: NodeHostStore, messageId: string, now = store.nowMs()): JsonRecord | null {
  const row = store.queryOne("SELECT * FROM session_collaboration_messages WHERE id = ?", messageId);
  if (!row || readNumber(row, "notify_on_completion") === 0 || readString(row, "kind") === "completion") return null;
  const previous = store.queryOne("SELECT * FROM session_collaboration_messages WHERE reply_to_message_id = ? AND kind = 'completion'", messageId);
  if (previous) return collaborationRow(previous);
  const source = readString(row, "source_session_id");
  if (!store.queryOne("SELECT 1 AS present FROM sessions WHERE id = ? AND status != 'soft_deleted' AND (deleted_at_ms IS NULL OR deleted_at_ms = 0)", source)) return null;
  const target = readString(row, "target_session_id");
  store.db.prepare(`INSERT INTO session_collaboration_messages(id, plugin_id, source_session_id, source_title, target_session_id, target_title, kind, content, status, notify_on_completion, reply_to_message_id, idempotency_key, remaining_hops, permission_ceiling, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'completion', ?, 'queued', 0, ?, ?, ?, ?, ?, ?)`).run(store.generateId("session_message"), readString(row, "plugin_id"), target, readString(row, "target_title"), source, readString(row, "source_title"), compactJsonStringify({ sessionId: target, messageId, turnId: readNullableString(row, "turn_id"), status: readString(row, "status"), result: readNullableString(row, "result"), error: readNullableString(row, "error") }), messageId, `completion:${messageId}`, Math.max(0, readNumber(row, "remaining_hops") - 1), readString(row, "permission_ceiling"), now, now);
  const callback = store.queryOne("SELECT * FROM session_collaboration_messages WHERE reply_to_message_id = ? AND kind = 'completion'", messageId);
  return callback ? collaborationRow(callback) : null;
}
