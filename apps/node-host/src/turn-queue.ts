import { AlreadyExistsError, InvalidArgumentError, NotFoundError, ResourceExhaustedError } from "./errors.js";
import { canonicalJsonStringify, compactJsonStringify, type JsonRecord, parseStrictJson, tryParseJson } from "./json.js";
import { sha256Hex } from "./path-safety.js";
import { msToIsoString, readStringField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { ensureActiveSession } from "./sessions.js";
import { type DbRow, type NodeHostStore, readNumber, readString } from "./store.js";

const MAX_PENDING_PROMPTS = 8;

function parseOptionalJson(raw: string): unknown {
  if (!raw) return undefined;
  const parsed = parseStrictJson(raw);
  canonicalJsonStringify(parsed);
  return parsed === null ? undefined : parsed;
}

function queueEntry(row: DbRow): JsonRecord {
  const attachments = row.attachments_json ? tryParseJson(readString(row, "attachments_json")) : undefined;
  const voiceOrigin = row.voice_origin_json ? tryParseJson(readString(row, "voice_origin_json")) : undefined;
  const createdAt = msToIsoString(readNumber(row, "created_at"));
  return {
    id: readString(row, "id"),
    sessionId: readString(row, "session_id"),
    principal: readString(row, "principal"),
    idempotencyKey: readString(row, "idempotency_key"),
    inputHash: readString(row, "input_hash"),
    content: readString(row, "content"),
    attachmentsJson:
      attachments === undefined || attachments === null ? "" : canonicalJsonStringify(attachments),
    sessionMessageId: readString(row, "session_message_id"),
    userMessageId: readString(row, "user_message_id"),
    voiceOriginJson:
      voiceOrigin === undefined || voiceOrigin === null ? "" : canonicalJsonStringify(voiceOrigin),
    permissionMode: readString(row, "permission_mode"),
    position: readNumber(row, "position"),
    priority: row.priority === null ? 0 : readNumber(row, "priority") + 1,
    createdAt:
      createdAt.endsWith(".000Z")
        ? createdAt.slice(0, -5) + "+00:00"
        : createdAt.slice(0, -1) + "000+00:00",
  };
}

function readQueueEntry(store: NodeHostStore, id: string): DbRow {
  const row = store.queryOne("SELECT * FROM turn_queue WHERE id = ?", id);
  if (!row) throw new NotFoundError("queue entry not found");
  return row;
}

function queuePush(store: NodeHostStore, request: unknown): JsonRecord {
  const sessionId = readStringField(request, "sessionId");
  const content = readStringField(request, "content");
  if (!sessionId || !content) throw new InvalidArgumentError("sessionId and content are required");
  const principal = readStringField(request, "principal") || "user";
  const idempotencyKey = readStringField(request, "idempotencyKey");
  const inputHash = readStringField(request, "inputHash") || sha256Hex(content);
  const attachments = parseOptionalJson(readStringField(request, "attachmentsJson"));
  const voiceOrigin = parseOptionalJson(readStringField(request, "voiceOriginJson"));
  return store.withImmediateTransaction(() => {
    ensureActiveSession(store, sessionId);
    if (idempotencyKey) {
      const existing = store.queryOne("SELECT * FROM turn_queue WHERE session_id = ? AND principal = ? AND idempotency_key = ?", sessionId, principal, idempotencyKey);
      if (existing) {
        if (readString(existing, "input_hash") !== inputHash) throw new AlreadyExistsError("IDEMPOTENCY_CONFLICT");
        return queueEntry(existing);
      }
    }
    const count = store.queryOne("SELECT COUNT(*) AS count FROM turn_queue WHERE session_id = ?", sessionId);
    if (count && readNumber(count, "count") >= MAX_PENDING_PROMPTS) throw new ResourceExhaustedError("QUEUE_FULL");
    const position = store.queryOne("SELECT COALESCE(MAX(position), -1) + 1 AS position FROM turn_queue WHERE session_id = ?", sessionId);
    const id = readStringField(request, "id") || store.generateId("queue");
    const createdAt = store.nowMs();
    store.db.prepare(`INSERT INTO turn_queue (id, session_id, principal, idempotency_key, input_hash, content,
      attachments_json, session_message_id, user_message_id, permission_mode, position, priority, voice_origin_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`).run(
      id, sessionId, principal, idempotencyKey || null, inputHash, content,
      attachments === undefined ? null : compactJsonStringify(attachments),
      readStringField(request, "sessionMessageId") || null, readStringField(request, "userMessageId") || null,
      readStringField(request, "permissionMode") || "ask", position ? readNumber(position, "position") : 0,
      voiceOrigin === undefined ? null : compactJsonStringify(voiceOrigin), createdAt,
    );
    return queueEntry(readQueueEntry(store, id));
  });
}

function queueList(store: NodeHostStore, sessionId: string): JsonRecord {
  const rows = sessionId
    ? store.queryAll("SELECT * FROM turn_queue WHERE session_id = ? ORDER BY (priority IS NULL), priority, position", sessionId)
    : store.queryAll("SELECT * FROM turn_queue ORDER BY session_id, (priority IS NULL), priority, position");
  return { entries: rows.map(queueEntry) };
}

function queueRemove(store: NodeHostStore, id: string): JsonRecord {
  return { removed: Number(store.db.prepare("DELETE FROM turn_queue WHERE id = ?").run(id).changes) > 0 };
}

function queuePrioritize(store: NodeHostStore, id: string): JsonRecord {
  return store.withImmediateTransaction(() => {
    const row = readQueueEntry(store, id);
    if (row.priority === null || row.priority === undefined) {
      const next = store.queryOne("SELECT COALESCE(MAX(priority), -1) + 1 AS priority FROM turn_queue WHERE session_id = ?", readString(row, "session_id"));
      store.db.prepare("UPDATE turn_queue SET priority = ? WHERE id = ?").run(next ? readNumber(next, "priority") : 0, id);
    }
    return queueEntry(readQueueEntry(store, id));
  });
}

function queueReorder(store: NodeHostStore, id: string, direction: string): JsonRecord {
  if (direction !== "up" && direction !== "down") throw new InvalidArgumentError("direction must be up or down");
  return store.withImmediateTransaction(() => {
    const row = readQueueEntry(store, id);
    if (row.priority !== null) return { moved: false };
    const sessionId = readString(row, "session_id");
    const position = readNumber(row, "position");
    const sibling = store.queryOne(
      `SELECT * FROM turn_queue WHERE session_id = ? AND priority IS NULL AND position ${direction === "up" ? "<" : ">"} ?
       ORDER BY position ${direction === "up" ? "DESC" : "ASC"} LIMIT 1`, sessionId, position,
    );
    if (!sibling) return { moved: false };
    store.db.prepare("UPDATE turn_queue SET position = ? WHERE id = ?").run(readNumber(sibling, "position"), id);
    store.db.prepare("UPDATE turn_queue SET position = ? WHERE id = ?").run(position, readString(sibling, "id"));
    return { moved: true };
  });
}

export const registerTurnQueueModule: HostControlModule = (registry, { store }) => {
  registry.registerUnary("QueuePush", (request) => queuePush(store, request));
  registry.registerUnary("QueueList", (request) => queueList(store, readStringField(request, "sessionId")));
  registry.registerUnary("QueueRemove", (request) => queueRemove(store, readStringField(request, "id")));
  registry.registerUnary("QueuePrioritize", (request) => queuePrioritize(store, readStringField(request, "id")));
  registry.registerUnary("QueueReorder", (request) => queueReorder(store, readStringField(request, "id"), readStringField(request, "direction")));
};
