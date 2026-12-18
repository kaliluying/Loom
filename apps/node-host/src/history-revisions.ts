import { InvalidArgumentError, NotFoundError, PermissionDeniedError } from "./errors.js";
import { compactJsonStringify, type JsonRecord, parseStrictJson } from "./json.js";
import { readStringField } from "./rpc-fields.js";
import { historyMessages, requiredHistoryString, rewriteHistoryLocked, validateHistoryMessages } from "./session-history.js";
import { readSessionRow } from "./sessions.js";
import { type NodeHostStore, readNumber, readString } from "./store.js";
import { endTurnCompatLocked } from "./turn-desktop.js";

function revisionIndex(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    throw new InvalidArgumentError("invalid revision index");
  }
  return raw;
}

function saveRevisionLocked(
  store: NodeHostStore, sessionId: string, root: string, messages: JsonRecord[], active: boolean,
): JsonRecord {
  const row = store.queryOne(
    "SELECT COALESCE(MAX(revision_index), 0) + 1 AS next FROM message_revisions WHERE session_id = ? AND root_user_id = ?",
    sessionId, root,
  );
  const index = row ? readNumber(row, "next") : 1;
  if (active) store.db.prepare("UPDATE message_revisions SET is_active = 0 WHERE session_id = ? AND root_user_id = ?").run(sessionId, root);
  const id = store.generateId("revision");
  store.db.prepare(
    `INSERT INTO message_revisions(id, session_id, root_user_id, revision_index, is_active,
     messages_json, message_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, sessionId, root, index, Number(active), compactJsonStringify(messages), messages.length, store.nowMs());
  return { id, revisionIndex: index, messageCount: messages.length };
}

function refreshCurrentRevisionLocked(
  store: NodeHostStore,
  sessionId: string,
  rootUserId: string,
): void {
  const current = historyMessages(store, sessionId).map(({ message }) => message);
  const root = current.find((message) =>
    message.role === "user" &&
    (message.id === rootUserId || message.revisionRootId === rootUserId),
  );
  if (!root) return;

  const activeIndex = revisionIndex(root.activeRevision, 0);
  const rows = store.queryAll(
    `SELECT revision_index, is_active FROM message_revisions
     WHERE session_id = ? AND root_user_id = ? ORDER BY revision_index`,
    sessionId,
    rootUserId,
  );
  const currentRevision = activeIndex > 0
    ? rows.find((row) => readNumber(row, "revision_index") === activeIndex)
    : rows.find((row) => readNumber(row, "is_active") !== 0);
  if (currentRevision) {
    store.db.prepare(
      `UPDATE message_revisions
       SET messages_json = ?, message_count = ?
       WHERE session_id = ? AND root_user_id = ? AND revision_index = ?`,
    ).run(
      compactJsonStringify(current),
      current.length,
      sessionId,
      rootUserId,
      readNumber(currentRevision, "revision_index"),
    );
    return;
  }

  saveRevisionLocked(store, sessionId, rootUserId, current, false);
}

export function historyRevision(store: NodeHostStore, method: string, params: JsonRecord): JsonRecord {
  const sessionId = requiredHistoryString(params, "sessionId");
  let root = method === "session.saveActiveRevision" ? "" : requiredHistoryString(params, "rootUserId");
  return store.withImmediateTransaction(() => {
    readSessionRow(store, sessionId);
    if (method === "session.listRevisions") {
      return { revisions: store.queryAll(
        `SELECT revision_index, is_active, message_count, created_at FROM message_revisions
         WHERE session_id = ? AND root_user_id = ? ORDER BY revision_index`, sessionId, root,
      ) };
    }
    if (method === "session.activateRevision") {
      const index = revisionIndex(params.revisionIndex, 1);
      let row = store.queryOne("SELECT messages_json FROM message_revisions WHERE session_id = ? AND root_user_id = ? AND revision_index = ?", sessionId, root, index);
      if (!row) throw new NotFoundError("message revision not found");
      let selectedMessages = validateHistoryMessages(parseStrictJson(readString(row, "messages_json")));
      if (!selectedMessages.some((message) => message.role === "user" && (message.id === root || message.revisionRootId === root))) {
        throw new InvalidArgumentError("revision root is missing from selected history");
      }
      const currentMessages = historyMessages(store, sessionId).map(({ message }) => message);
      refreshCurrentRevisionLocked(store, sessionId, root);
      row = store.queryOne("SELECT messages_json FROM message_revisions WHERE session_id = ? AND root_user_id = ? AND revision_index = ?", sessionId, root, index);
      if (!row) throw new NotFoundError("message revision not found");
      selectedMessages = validateHistoryMessages(parseStrictJson(readString(row, "messages_json")));
      const currentRootIndex = currentMessages.findIndex((message) =>
        message.role === "user" && (message.id === root || message.revisionRootId === root),
      );
      const selectedRootIndex = selectedMessages.findIndex((message) =>
        message.role === "user" && (message.id === root || message.revisionRootId === root),
      );
      if (selectedRootIndex < 0) throw new InvalidArgumentError("revision root is missing from selected history");
      const currentPrefixEnd = currentRootIndex < 0 ? currentMessages.length : currentRootIndex;
      const activatedMessages = [
        ...currentMessages.slice(0, currentPrefixEnd),
        ...selectedMessages.slice(selectedRootIndex),
      ];
      store.db.prepare("UPDATE message_revisions SET is_active = 0 WHERE session_id = ? AND root_user_id = ?").run(sessionId, root);
      store.db.prepare("UPDATE message_revisions SET is_active = 1 WHERE session_id = ? AND root_user_id = ? AND revision_index = ?").run(sessionId, root, index);
      rewriteHistoryLocked(store, sessionId, activatedMessages);
      return { messages: activatedMessages };
    }
    let messages: JsonRecord[];
    if (method === "session.saveActiveRevision") {
      messages = historyMessages(store, sessionId).map(({ message }) => message);
      const id = messages.find((message) => message.role === "user")?.id;
      if (typeof id !== "string" || !id) return { saved: null };
      root = id;
      messages = validateHistoryMessages(messages);
    } else {
      messages = validateHistoryMessages(params.messages);
      if (!messages.some((message) => message.role === "user" && (message.id === root || message.revisionRootId === root))) {
        throw new InvalidArgumentError("revision root is missing from snapshot");
      }
    }
    if (params.makeActive !== undefined && typeof params.makeActive !== "boolean") throw new InvalidArgumentError("makeActive must be a boolean");
    return { revision: saveRevisionLocked(store, sessionId, root, messages, params.makeActive === true) };
  });
}

export function truncateHistory(store: NodeHostStore, params: JsonRecord): JsonRecord {
  const sessionId = requiredHistoryString(params, "sessionId");
  const from = readStringField(params, "fromMessageId").trim();
  const before = params.truncateBefore;
  if (!from && (typeof before !== "number" || !Number.isSafeInteger(before) || before < 0)) {
    throw new InvalidArgumentError("fromMessageId or non-negative truncateBefore required");
  }
  return store.withImmediateTransaction(() => {
    const messages = historyMessages(store, sessionId).map(({ message }) => message);
    const cut = from ? messages.findIndex((message) => message.id === from) : Math.min(Number(before), messages.length);
    if (cut < 0) throw new NotFoundError("truncateFromMessageId is not in this session");
    const discarded = messages.slice(cut);
    if (discarded[0]?.sessionMessage != null) throw new PermissionDeniedError("session messages cannot be edited or regenerated");
    const root = discarded.find((message) => message.role === "user" && typeof message.id === "string" && message.id.trim());
    let revision: JsonRecord | null = null;
    if (root) {
      const rootId = typeof root.revisionRootId === "string" && root.revisionRootId ? root.revisionRootId : String(root.id);
      const rows = store.queryAll("SELECT revision_index, is_active FROM message_revisions WHERE session_id = ? AND root_user_id = ? ORDER BY revision_index", sessionId, rootId);
      const stamped = revisionIndex(root.activeRevision, 0);
      const target = stamped > 0 ? rows.find((row) => row.revision_index === stamped) : rows.find((row) => row.is_active);
      if (target) {
        store.db.prepare("UPDATE message_revisions SET messages_json = ?, message_count = ? WHERE session_id = ? AND root_user_id = ? AND revision_index = ?")
          .run(compactJsonStringify(discarded), discarded.length, sessionId, rootId, readNumber(target, "revision_index"));
      } else {
        saveRevisionLocked(store, sessionId, rootId, validateHistoryMessages(discarded), false);
      }
      const count = rows.length + (target ? 1 : 2);
      revision = { rootUserId: rootId, revisionCount: count, activeRevision: count };
    }
    const active = store.queryOne("SELECT id FROM turns WHERE session_id = ? AND status IN ('running', 'cancellation_requested') ORDER BY created_at_ms, rowid LIMIT 1", sessionId);
    const abortedTurnId = active ? readString(active, "id") : null;
    if (abortedTurnId) endTurnCompatLocked(store, abortedTurnId, { status: "aborted", errorCode: "TURN_ABORTED", createNotification: false });
    rewriteHistoryLocked(store, sessionId, validateHistoryMessages(messages.slice(0, cut)));
    store.db.prepare("DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?").run(sessionId);
    return { ok: true, keptCount: cut, discardedCount: discarded.length, abortedTurnId, revision };
  });
}
