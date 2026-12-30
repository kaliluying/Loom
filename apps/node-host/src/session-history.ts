import {
  externalizeMessageCas,
  hydrateMessageCas,
  syncTurnMessageFts,
} from "./cas.js";
import { InvalidArgumentError, NotFoundError } from "./errors.js";
import { compactJsonStringify, type JsonRecord, parseStoredJsonObject, parseStrictJson } from "./json.js";
import { computeMessageSearchText } from "./migrations.js";
import { isPlainRecord, readStringField } from "./rpc-fields.js";
import { readSessionRow } from "./sessions.js";
import { type NodeHostStore, readNullableString, readNumber, readString } from "./store.js";
import { AbortedError } from "./turn-leases.js";
import { findSessionMessageRow, upsertTurnMessage, validateTurnMessage } from "./turn-messages.js";

export function historyMessages(store: NodeHostStore, sessionId: string): Array<{ message: JsonRecord; turnId: string }> {
  readSessionRow(store, sessionId);
  return store.queryAll(
    `SELECT m.message_json, m.turn_id FROM turn_messages m JOIN turns t ON t.id = m.turn_id
     WHERE t.session_id = ? ORDER BY t.created_at_ms, t.rowid, m.sequence`,
    sessionId,
  ).flatMap((row) => {
    const message = parseStoredJsonObject(readString(row, "message_json"));
    return message ? [{ message: hydrateMessageCas(store, message), turnId: readString(row, "turn_id") }] : [];
  });
}

export function validateHistoryMessages(raw: unknown): JsonRecord[] {
  if (!Array.isArray(raw)) throw new InvalidArgumentError("messages must be an array");
  return raw.map(validateTurnMessage);
}

export function syntheticHistoryTurn(
  store: NodeHostStore, sessionId: string, owner: "import" | "electron-main", createdAt: number, updatedAt: number,
): string {
  const id = store.generateId(owner === "import" ? "import" : "rewrite");
  store.db.prepare(
    `INSERT INTO turns(id, session_id, task_id, runtime_generation, owner, lease_token,
       lease_expires_at_ms, status, created_at_ms, updated_at_ms)
     VALUES (?, ?, ?, 1, ?, ?, 0, 'completed', ?, ?)`,
  ).run(id, sessionId, owner === "import" ? null : "", owner,
    owner === "import" ? store.generateId("lease") : "migrated_" + id, createdAt, updatedAt);
  return id;
}

export function rewriteHistoryLocked(store: NodeHostStore, sessionId: string, messages: JsonRecord[]): void {
  const previous = historyMessages(store, sessionId);
  const turn = store.queryOne("SELECT id FROM turns WHERE session_id = ? ORDER BY created_at_ms, rowid LIMIT 1", sessionId);
  const fallback = turn ? readString(turn, "id") : syntheticHistoryTurn(store, sessionId, "electron-main", store.nowMs(), store.nowMs());
  const previousTurnByMessage = new Map<string, string>();
  for (const entry of previous) {
    if (typeof entry.message.id === "string" && !previousTurnByMessage.has(entry.message.id)) {
      previousTurnByMessage.set(entry.message.id, entry.turnId);
    }
  }
  const turnOrder = [...new Set(previous.map(({ turnId }) => turnId))];
  if (!turnOrder.includes(fallback)) turnOrder.push(fallback);
  const turnRank = new Map(turnOrder.map((turnId, index) => [turnId, index]));
  store.db.prepare("DELETE FROM turn_messages WHERE turn_id IN (SELECT id FROM turns WHERE session_id = ?)").run(sessionId);
  const nextSequence = new Map<string, number>();
  let lastTurnId = fallback;
  let lastTurnRank = -1;
  for (const [index, message] of messages.entries()) {
    const messageId = readStringField(message, "id");
    let turnId = previousTurnByMessage.get(messageId) ?? previous[index]?.turnId ??
      previous[Math.min(index - 1, previous.length - 1)]?.turnId ?? previous[0]?.turnId ?? fallback;
    let rank = turnRank.get(turnId) ?? 0;
    if (rank < lastTurnRank) {
      turnId = lastTurnId;
      rank = lastTurnRank;
    }
    lastTurnId = turnId;
    lastTurnRank = rank;
    const sequence = nextSequence.get(turnId) ?? 0;
    nextSequence.set(turnId, sequence + 1);
    const storedMessage = externalizeMessageCas(store, message);
    const searchText = computeMessageSearchText(message);
    const outcome = store.db.prepare(
      "INSERT INTO turn_messages(turn_id, sequence, message_json, search_text, message_id, session_id, session_seq) VALUES (?, ?, ?, '', ?, ?, ?)",
    ).run(turnId, sequence, compactJsonStringify(storedMessage), messageId, sessionId, index);
    syncTurnMessageFts(store, outcome.lastInsertRowid, searchText);
  }
  invalidateHistoryCompactions(store, sessionId, previous.map(({ message }) => message), messages);
  store.db.prepare("UPDATE sessions SET updated_at_ms = ? WHERE id = ?").run(store.nowMs(), sessionId);
}

export function invalidateHistoryCompactions(
  store: NodeHostStore, sessionId: string, before: JsonRecord[], after: JsonRecord[],
): void {
  const records = store.queryAll("SELECT id, through_message_id FROM session_compactions WHERE session_id = ?", sessionId);
  for (const record of records) {
    const through = readString(record, "through_message_id");
    const oldEnd = before.findIndex((message) => message.id === through);
    const newEnd = after.findIndex((message) => message.id === through);
    const samePrefix = oldEnd >= 0 && newEnd >= 0 &&
      compactJsonStringify(before.slice(0, oldEnd + 1)) === compactJsonStringify(after.slice(0, newEnd + 1));
    if (!samePrefix) store.db.prepare("DELETE FROM session_compactions WHERE id = ?").run(readString(record, "id"));
  }
}

export function historyTimestamp(raw: unknown, fallback: number): number {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  const value = raw.trim();
  const withZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : value + (/^\d{4}-\d{2}-\d{2}$/.test(value) ? "T00:00:00Z" : "Z");
  const timestamp = Date.parse(withZone);
  const datePart = value.slice(0, 10);
  const date = new Date(datePart + "T00:00:00Z");
  if (!Number.isSafeInteger(timestamp) || !/^\d{4}-\d{2}-\d{2}(?:[T ]|$)/.test(value) ||
      !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== datePart) {
    throw new InvalidArgumentError("invalid imported session timestamp");
  }
  return timestamp;
}

export function requiredHistoryString(params: JsonRecord, field: string): string {
  const value = readStringField(params, field);
  if (!value) throw new InvalidArgumentError(field + " is required");
  return value;
}

export function importHistory(store: NodeHostStore, params: JsonRecord): JsonRecord {
  if (!isPlainRecord(params.session)) throw new InvalidArgumentError("session is required");
  const summary = params.session;
  const sessionId = requiredHistoryString(summary, "id");
  const title = readStringField(summary, "title") || "Untitled session";
  if (sessionId.length > 256 || title.length > 256) throw new InvalidArgumentError("invalid imported session identity");
  const messages = validateHistoryMessages(params.messages);
  if (new Set(messages.map((message) => message.id)).size !== messages.length) {
    throw new InvalidArgumentError("duplicate message id");
  }
  const mode = ["agent", "plan", "goal"].includes(readStringField(summary, "mode")) ? summary.mode : "agent";
  const permission = ["inherit", "ask", "accept-edits", "auto"].includes(readStringField(summary, "permissionMode")) ? summary.permissionMode : "inherit";
  const createdAt = historyTimestamp(summary.createdAt, store.nowMs());
  const updatedAt = historyTimestamp(summary.updatedAt, createdAt);
  const root = readStringField(summary, "projectPath").trim();
  return store.withImmediateTransaction(() => {
    if (store.queryOne("SELECT id FROM sessions WHERE id = ?", sessionId)) return { ok: true, imported: false, skipped: true };
    store.db.prepare(
      `INSERT INTO sessions(id, project_root, title, status, mode, permission_mode, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, 'active', ?, ?, ?, ?)`,
    ).run(sessionId, root, title, String(mode), String(permission), createdAt, updatedAt);
    if (messages.length) {
      const turnId = syntheticHistoryTurn(store, sessionId, "import", createdAt, updatedAt);
      for (const message of messages) upsertTurnMessage(store, turnId, message);
    }
    store.appendEvent("session.imported", sessionId, { sessionId, messageCount: messages.length });
    return { ok: true, imported: true, skipped: false };
  });
}

export function forkHistory(store: NodeHostStore, params: JsonRecord): JsonRecord {
  const sourceId = readStringField(params, "id") || requiredHistoryString(params, "sessionId");
  return store.withImmediateTransaction(() => {
    const source = readSessionRow(store, sourceId);
    const history = historyMessages(store, sourceId);
    let messages = history.map(({ message }) => message);
    const through = readStringField(params, "throughMessageId");
    let anchorIndex = -1;
    if (through) {
      anchorIndex = messages.findIndex((message) => message.id === through);
      if (anchorIndex < 0) throw new NotFoundError("message not found");
      const anchor = messages[anchorIndex];
      if (anchor.role !== "assistant" || (anchor.status !== undefined && anchor.status !== "complete")) {
        throw new AbortedError("CONFLICT");
      }
      messages = messages.slice(0, anchorIndex + 1);
    }
    const running = store.queryOne("SELECT id FROM turns WHERE session_id = ? AND status IN ('running', 'cancellation_requested') LIMIT 1", sourceId);
    const blocked = store.queryOne(`SELECT 1 AS present WHERE
      EXISTS (SELECT 1 FROM turns WHERE session_id = ? AND status = 'queued') OR
      EXISTS (SELECT 1 FROM turn_queue WHERE session_id = ?) OR
      EXISTS (SELECT 1 FROM plan_approvals WHERE session_id = ? AND (status = 'pending' OR execution_state IN ('queued', 'running')))`,
      sourceId, sourceId, sourceId);
    if (blocked || (running && (!through || history.slice(0, anchorIndex + 1).some(({ turnId }) => turnId === readString(running, "id"))))) {
      throw new AbortedError("CONFLICT");
    }
    const title = readStringField(params, "title") || "Fork of " + readString(source, "title");
    if (title.length > 256) throw new InvalidArgumentError("session title must not exceed 256 characters");
    const root = readString(source, "project_root");
    const projectRoot = root ? store.canonicalProjectRoot(root) : "";
    const id = store.generateId("sess");
    const now = store.nowMs();
    const config = parseStoredJsonObject(readString(source, "configuration_json")) ?? {};
    const inheritedConfig = Object.fromEntries(["providerId", "modelId", "thinkingLevel", "fastMode"]
      .filter((key) => Object.hasOwn(config, key)).map((key) => [key, config[key]]));
    store.db.prepare(
      `INSERT INTO sessions(id, project_root, title, status, mode, permission_mode, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, 'active', ?, ?, ?, ?)`,
    ).run(id, projectRoot, title, readString(source, "mode"), readString(source, "permission_mode"), now, now);
    if (Object.keys(inheritedConfig).length) {
      store.db.prepare("INSERT INTO kv(ns, key, value_json, updated_at) VALUES ('session_meta', ?, ?, ?)")
        .run(id, compactJsonStringify(inheritedConfig), now);
    }
    store.appendEvent("session.created", id, { projectRoot, title, isolated: false });
    const messageIds = new Map(messages.map((message) => [String(message.id), store.generateId("msg")]));
    const toolCallIds = new Map<string, string>();
    const collectToolCalls = (value: unknown): void => {
      if (Array.isArray(value)) { for (const item of value) collectToolCalls(item); return; }
      if (!isPlainRecord(value)) return;
      if (value.type === "toolCall" && typeof value.id === "string" && !toolCallIds.has(value.id)) {
        toolCallIds.set(value.id, store.generateId("call"));
      }
      for (const child of Object.values(value)) collectToolCalls(child);
    };
    messages.forEach(collectToolCalls);
    const remap = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(remap);
      if (!isPlainRecord(value)) return value;
      const result: JsonRecord = {};
      for (const [key, child] of Object.entries(value)) {
        if (key === "toolCallId" && typeof child === "string") result[key] = toolCallIds.get(child) ?? child;
        else if ((key === "revisionRootId" || key === "messageId") && typeof child === "string") result[key] = messageIds.get(child) ?? child;
        else if (key === "id" && value.type === "toolCall" && typeof child === "string") result[key] = toolCallIds.get(child) ?? child;
        else result[key] = remap(child);
      }
      return result;
    };
    const copiedMessages = messages.map((message) => ({
      ...remap(message) as JsonRecord, id: messageIds.get(String(message.id))!,
    }));
    rewriteHistoryLocked(store, id, validateHistoryMessages(copiedMessages));
    const compactions = store.queryAll("SELECT * FROM session_compactions WHERE session_id = ? ORDER BY sequence", sourceId);
    let compactionSequence = 0;
    for (const checkpoint of compactions) {
      const throughId = readString(checkpoint, "through_message_id");
      if (!messageIds.has(throughId)) continue;
      const rawTail = checkpoint.retained_tail_json ? parseStrictJson(readString(checkpoint, "retained_tail_json")) : [];
      const tail = Array.isArray(rawTail) ? rawTail.filter((item) => isPlainRecord(item) && typeof item.id === "string" && messageIds.has(item.id)).map(remap) : [];
      store.db.prepare(`INSERT INTO session_compactions(id, session_id, summary, first_kept_message_id, through_message_id,
        tokens_before, usage_json, retained_tail_json, details_json, provider_id, model_id, created_at_ms, sequence)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        store.generateId("compact"), id, readString(checkpoint, "summary"),
        messageIds.get(readString(checkpoint, "first_kept_message_id")) ?? null, messageIds.get(throughId)!,
        readNumber(checkpoint, "tokens_before"), readNullableString(checkpoint, "usage_json"),
        checkpoint.retained_tail_json == null ? null : compactJsonStringify(tail), readNullableString(checkpoint, "details_json"),
        readNullableString(checkpoint, "provider_id"), readNullableString(checkpoint, "model_id"), readNumber(checkpoint, "created_at_ms"), compactionSequence++,
      );
    }
    const created = readSessionRow(store, id);
    return { session: { id, title, projectPath: projectRoot, mode: readString(source, "mode"), permissionMode: readString(source, "permission_mode"),
      createdAt: new Date(readNumber(created, "created_at_ms")).toISOString(),
      updatedAt: new Date(readNumber(created, "updated_at_ms")).toISOString(), messageCount: copiedMessages.length, messages: copiedMessages } };
  });
}

export function deleteHistoryMessage(store: NodeHostStore, params: JsonRecord, retract: boolean): JsonRecord {
  const sessionId = requiredHistoryString(params, "sessionId");
  const id = requiredHistoryString(params, retract ? "userMessageId" : "messageId");
  return store.withImmediateTransaction(() => {
    readSessionRow(store, sessionId);
    const before = historyMessages(store, sessionId).map(({ message }) => message);
    const row = findSessionMessageRow(store, sessionId, id);
    if (row) store.db.prepare("DELETE FROM turn_messages WHERE turn_id = ? AND sequence = ?").run(row.turnId, row.sequence);
    if (row) invalidateHistoryCompactions(store, sessionId, before, historyMessages(store, sessionId).map(({ message }) => message));
    return { [retract ? "retracted" : "deleted"]: row !== null };
  });
}

const DEFAULT_TITLES = new Set([
  "", "untitled session", "new session", "新建会话", "new task", "new chat",
  "新建任务", "新对话", "新建任務", "新對話", "새 작업", "새 채팅",
  "tarefa sem título", "nova conversa", "yeni görev", "yeni sohbet", "neue aufgabe",
  "nouvelle tâche", "nueva tarea", "neuer chat", "nuevo chat", "nouvelle discussion",
]);

export function deriveHistoryTitle(store: NodeHostStore, params: JsonRecord): JsonRecord {
  const sessionId = requiredHistoryString(params, "id");
  const title = requiredHistoryString(params, "title").trim();
  if (title.length > 256) throw new InvalidArgumentError("id and title are required");
  return store.withImmediateTransaction(() => {
    const session = readSessionRow(store, sessionId);
    if (!DEFAULT_TITLES.has(readString(session, "title").trim().toLowerCase())) return { updated: false };
    store.db.prepare("UPDATE sessions SET title = ?, updated_at_ms = ? WHERE id = ?").run(title, store.nowMs(), sessionId);
    return { updated: true };
  });
}
