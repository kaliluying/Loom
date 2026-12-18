import { AlreadyExistsError, InvalidArgumentError, NotFoundError, PermissionDeniedError } from "./errors.js";
import { compactJsonStringify, parseStoredJsonObject, tryParseJson, type JsonRecord } from "./json.js";
import { readOwnField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { readSessionRow } from "./sessions.js";
import { type DbRow, type NodeHostStore, readNumber, readNullableString, readString } from "./store.js";
import { collaborationBindLocked, collaborationSettleLocked } from "./turn-leases.js";
import { collaborationField, collaborationRow, findCollaborationRetry, insertCollaborationCallbackLocked, sendCollaborationLocked } from "./task-collaboration-messages.js";

function messageRow(store: NodeHostStore, messageId: string): DbRow {
  const row = store.queryOne("SELECT * FROM session_collaboration_messages WHERE id = ?", messageId);
  if (!row) throw new NotFoundError("session message not found");
  return row;
}

function sessionTitle(store: NodeHostStore, sessionId: string): string {
  const row = readSessionRow(store, sessionId);
  return readString(row, "title") || sessionId;
}

function sessionMeta(store: NodeHostStore, sessionId: string): JsonRecord {
  const row = store.queryOne("SELECT value_json FROM kv WHERE ns = 'session_meta' AND key = ?", sessionId);
  return parseStoredJsonObject(row ? readString(row, "value_json") : null) ?? {};
}

function modelSummary(store: NodeHostStore, sessionId: string): JsonRecord {
  const meta = sessionMeta(store, sessionId);
  const providerId = typeof meta.providerId === "string" ? meta.providerId.trim() : "";
  const modelId = typeof meta.modelId === "string" ? meta.modelId.trim() : "";
  const thinkingLevel = typeof meta.thinkingLevel === "string" ? meta.thinkingLevel.trim() : "";
  const summary: JsonRecord = {};
  if (providerId && modelId) summary.modelKey = `${providerId}/${modelId}`;
  if (providerId) {
    const provider = store.queryOne("SELECT name FROM providers WHERE id = ?", providerId);
    if (provider) summary.providerName = readString(provider, "name");
  }
  if (modelId) {
    let modelName = modelId;
    if (providerId) {
      const provider = store.queryOne("SELECT models_json FROM providers WHERE id = ?", providerId);
      const models = provider ? tryParseJson(readString(provider, "models_json")) : null;
      if (Array.isArray(models)) {
        const model = models.find((entry) => {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
          const value = entry as Record<string, unknown>;
          return (value.modelId ?? value.id) === modelId;
        });
        if (model && typeof model === "object" && !Array.isArray(model)) {
          const value = model as Record<string, unknown>;
          if (typeof (value.displayName ?? value.name) === "string") modelName = String(value.displayName ?? value.name);
        }
      }
    }
    summary.modelName = modelName;
  }
  if (thinkingLevel) summary.thinkingLevel = thinkingLevel;
  return summary;
}

function collaborationStatus(store: NodeHostStore, sessionId: string): JsonRecord {
  const title = sessionTitle(store, sessionId);
  const turn = store.queryOne("SELECT id, status FROM turns WHERE session_id = ? ORDER BY created_at_ms DESC, rowid DESC LIMIT 1", sessionId);
  const current = store.queryOne(`SELECT * FROM session_collaboration_messages WHERE target_session_id = ?
    ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, created_at DESC, rowid DESC LIMIT 1`, sessionId);
  const turnStatus = turn ? readString(turn, "status") : "";
  let status = ({ running: "running", completed: "completed", error: "failed", aborted: "cancelled" } as Record<string, string>)[turnStatus] ?? "idle";
  const turnId = turn ? readString(turn, "id") : "";
  if (current && (status !== "running" || !turn || ["queued", "running"].includes(readString(current, "status")) || readNullableString(current, "turn_id") === turnId)) {
    status = readString(current, "status");
  }
  const result: JsonRecord = { sessionId, title, status, observedAt: new Date(store.nowMs()).toISOString(), ...modelSummary(store, sessionId), recentExchanges: [] };
  const link = store.queryOne(`SELECT l.created_by_session_id, COALESCE(NULLIF(s.title, ''), l.created_by_session_id) AS title,
    s.id IS NOT NULL AND s.deleted_at_ms IS NULL AS available FROM session_collaboration_links l
    LEFT JOIN sessions s ON s.id = l.created_by_session_id WHERE l.session_id = ?`, sessionId);
  if (link) result.createdBySession = { sessionId: readString(link, "created_by_session_id"), title: readString(link, "title"), available: readNumber(link, "available") !== 0 };
  const created = store.queryAll(`SELECT s.id, COALESCE(NULLIF(s.title, ''), s.id) AS title FROM session_collaboration_links l
    JOIN sessions s ON s.id = l.session_id WHERE l.created_by_session_id = ? AND s.deleted_at_ms IS NULL
    ORDER BY l.created_at DESC, l.session_id DESC LIMIT 8`, sessionId);
  if (created.length) result.createdSessions = created.map((row) => ({ sessionId: readString(row, "id"), title: readString(row, "title"), available: true }));
  const exchanges = store.queryAll("SELECT * FROM session_collaboration_messages WHERE source_session_id = ? OR target_session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 4", sessionId, sessionId);
  const peerIds = [...new Set(exchanges.map((row) => readString(row, "target_session_id") === sessionId ? readString(row, "source_session_id") : readString(row, "target_session_id")))];
  const available = new Set<string>();
  if (peerIds.length) {
    const placeholders = peerIds.map(() => "?").join(",");
    for (const row of store.queryAll(`SELECT id FROM sessions WHERE id IN (${placeholders}) AND deleted_at_ms IS NULL`, ...peerIds)) available.add(readString(row, "id"));
  }
  const recent = result.recentExchanges as JsonRecord[];
  for (const row of exchanges) {
    const incoming = readString(row, "target_session_id") === sessionId;
    const peer = incoming ? readString(row, "source_session_id") : readString(row, "target_session_id");
    recent.push({ messageId: readString(row, "id"), direction: incoming ? "incoming" : "outgoing", peer: { sessionId: peer, title: incoming ? readString(row, "source_title") : readString(row, "target_title"), available: available.has(peer) }, kind: readString(row, "kind"), status: readString(row, "status"), preview: readString(row, "content").slice(0, 240), createdAt: new Date(readNumber(row, "created_at")).toISOString() });
  }
  if (current && (["queued", "running"].includes(readString(current, "status")) || !turn || readNullableString(current, "turn_id") === turnId)) {
    const task: JsonRecord = { messageId: readString(current, "id"), senderSession: { sessionId: readString(current, "source_session_id"), title: readString(current, "source_title"), available: available.has(readString(current, "source_session_id")) }, text: readString(current, "content").slice(0, 512), status: readString(current, "status"), createdAt: new Date(readNumber(current, "created_at")).toISOString() };
    const currentTurnId = readNullableString(current, "turn_id");
    if (currentTurnId) task.turnId = currentTurnId;
    result.currentTask = task;
    if (!["queued", "running"].includes(readString(current, "status"))) result.result = { messageId: readString(current, "id"), turnId: currentTurnId, status: readString(current, "status"), text: readNullableString(current, "result"), error: readNullableString(current, "error") };
  }
  return result;
}

function spawnLocked(store: NodeHostStore, params: JsonRecord): JsonRecord {
  const source = collaborationField(params, "sourceSessionId", true);
  const plugin = collaborationField(params, "pluginId", true);
  collaborationField(params, "idempotencyKey", true);
  const rawContent = readOwnField(params, "content");
  if (typeof rawContent !== "string" || !rawContent || Array.from(rawContent).length > 65_536) throw new InvalidArgumentError("invalid content");
  const content = rawContent;
  let providerId = collaborationField(params, "providerId");
  let modelId = collaborationField(params, "modelId");
  const modelKey = collaborationField(params, "modelKey");
  if (!providerId && !modelId && modelKey) {
    const separator = modelKey.indexOf("/");
    if (separator <= 0 || separator === modelKey.length - 1 || modelKey.indexOf("/", separator + 1) !== -1) {
      throw new InvalidArgumentError("invalid modelKey");
    }
    providerId = modelKey.slice(0, separator).trim();
    modelId = modelKey.slice(separator + 1).trim();
  }
  const thinkingLevel = collaborationField(params, "thinkingLevel");
  const existing = findCollaborationRetry(store, params);
  if (existing) {
    if (readString(existing, "kind") !== "task" || readString(existing, "content") !== content) throw new AlreadyExistsError("IDEMPOTENCY_CONFLICT");
    const previousSpawn = store.queryOne("SELECT value_json FROM kv WHERE ns = 'session_collaboration_spawn' AND key = ?", readString(existing, "target_session_id"));
    if (previousSpawn) {
      const previousMeta = parseStoredJsonObject(readString(previousSpawn, "value_json")) ?? {};
      if (providerId !== String(previousMeta.providerId ?? "") || modelId !== String(previousMeta.modelId ?? "") || thinkingLevel !== String(previousMeta.thinkingLevel ?? "")) throw new AlreadyExistsError("IDEMPOTENCY_CONFLICT");
    }
    return { sessionId: readString(existing, "target_session_id"), message: collaborationRow(existing) };
  }
  if (store.queryOne("SELECT 1 AS present FROM session_collaboration_links WHERE session_id = ?", source)) throw new PermissionDeniedError("PERMISSION_DENIED: workers cannot create further workers");
  const active = store.queryOne(`SELECT COUNT(*) AS count FROM session_collaboration_links l WHERE l.created_by_session_id = ? AND l.plugin_id = ?
    AND (EXISTS(SELECT 1 FROM turns t WHERE t.session_id = l.session_id AND t.status = 'running')
      OR EXISTS(SELECT 1 FROM session_collaboration_messages m WHERE m.target_session_id = l.session_id AND m.status IN ('queued','running')))`, source, plugin);
  if (active && readNumber(active, "count") >= 4) throw new InvalidArgumentError("LIMIT_EXCEEDED: active worker limit reached");
  const parent = readSessionRow(store, source);
  const projectRoot = readString(parent, "project_root");
  const titleRaw = collaborationField(params, "title");
  const title = Array.from((titleRaw || content).trim()).slice(0, 80).join("") || "Delegated task";
  const childId = store.generateId("sess");
  const now = store.nowMs();
  const permissionMode = readString(parent, "permission_mode", "inherit");
  store.db.prepare("INSERT INTO sessions(id, project_root, title, status, created_at_ms, updated_at_ms, mode, permission_mode) VALUES (?, ?, ?, 'active', ?, ?, 'agent', ?)").run(childId, projectRoot, title, now, now, permissionMode);
  const meta: JsonRecord = {};
  if (providerId) meta.providerId = providerId;
  if (modelId) meta.modelId = modelId;
  if (thinkingLevel) meta.thinkingLevel = thinkingLevel;
  if (Object.keys(meta).length) store.db.prepare("INSERT INTO kv(ns, key, value_json, updated_at) VALUES ('session_meta', ?, ?, ?)").run(childId, compactJsonStringify(meta), now);
  store.appendEvent("session.created", childId, { projectRoot, title, isolated: false });
  store.db.prepare("INSERT INTO session_collaboration_links(session_id, created_by_session_id, plugin_id, created_at) VALUES (?, ?, ?, ?)").run(childId, source, plugin, now);
  store.db.prepare("INSERT INTO kv(ns, key, value_json, updated_at) VALUES ('session_collaboration_spawn', ?, ?, ?)").run(childId, compactJsonStringify(meta), now);
  const message = sendCollaborationLocked(store, { ...params, sourceSessionId: source }, childId, "task");
  return { sessionId: childId, message };
}

function listCollaboration(store: NodeHostStore): JsonRecord {
  const rows = store.queryAll("SELECT id, title, updated_at_ms FROM sessions WHERE deleted_at_ms IS NULL AND mode = 'agent' ORDER BY updated_at_ms DESC, id DESC LIMIT 100");
  return { sessions: rows.map((row) => {
    const summary = collaborationStatus(store, readString(row, "id"));
    return { sessionId: readString(row, "id"), title: readString(row, "title"), status: summary.status, updatedAt: new Date(readNumber(row, "updated_at_ms")).toISOString(), ...Object.fromEntries(["modelKey", "providerName", "modelName", "thinkingLevel", "createdBySession", "createdSessions"].filter((key) => key in summary).map((key) => [key, summary[key]])) };
  }) };
}

function cancelCollaborationLocked(store: NodeHostStore, params: JsonRecord): JsonRecord {
  const sessionId = collaborationField(params, "sessionId", true);
  sessionTitle(store, sessionId);
  const selected = collaborationField(params, "messageId");
  const plugin = collaborationField(params, "pluginId");
  const source = collaborationField(params, "sourceSessionId");
  if (selected) {
    const row = messageRow(store, selected);
    if (readString(row, "target_session_id") !== sessionId) throw new PermissionDeniedError("PERMISSION_DENIED: message belongs to another session");
  }
  const rows = store.queryAll(`SELECT * FROM session_collaboration_messages WHERE target_session_id = ? AND status IN ('queued', 'running') AND (? = '' OR id = ?)`, sessionId, selected, selected);
  const messageIds: string[] = [];
  const runningTurnIds: string[] = [];
  for (const row of rows) {
    if ((plugin && plugin !== readString(row, "plugin_id")) || (source && source !== readString(row, "source_session_id"))) {
      if (selected) throw new PermissionDeniedError("PERMISSION_DENIED: cannot cancel another sender's message");
      continue;
    }
    if (readString(row, "status") === "running") {
      const turnId = readNullableString(row, "turn_id");
      if (turnId) runningTurnIds.push(turnId);
      continue;
    }
    const id = readString(row, "id");
    store.db.prepare("DELETE FROM turn_queue WHERE session_message_id = ?").run(id);
    store.db.prepare("UPDATE session_collaboration_messages SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'queued'").run(store.nowMs(), id);
    insertCollaborationCallbackLocked(store, id);
    messageIds.push(id);
  }
  return { sessionId, cancelled: true, sessionRetained: true, messageIds, runningTurnIds };
}

export const registerTaskCollaborationModule: HostControlModule = (registry, { store }) => {
  registry.registerDesktopMethod("session.collaboration.spawn", (params) => store.withImmediateTransaction(() => spawnLocked(store, params)));
  registry.registerDesktopMethod("session.collaboration.send", (params) => store.withImmediateTransaction(() => ({ message: sendCollaborationLocked(store, params, collaborationField(params, "sessionId", true), collaborationField(params, "kind") || "message") })));
  registry.registerDesktopMethod("session.collaboration.message", (params) => ({ message: collaborationRow(messageRow(store, collaborationField(params, "messageId", true))) }));
  registry.registerDesktopMethod("session.collaboration.status", (params) => collaborationStatus(store, collaborationField(params, "sessionId", true)));
  registry.registerDesktopMethod("session.collaboration.list", () => listCollaboration(store));
  registry.registerDesktopMethod("session.collaboration.result", (params) => {
    const sessionId = collaborationField(params, "sessionId", true);
    sessionTitle(store, sessionId);
    const messageId = collaborationField(params, "messageId");
    const turnId = collaborationField(params, "turnId");
    const row = messageId ? store.queryOne("SELECT * FROM session_collaboration_messages WHERE id = ?", messageId) : store.queryOne("SELECT * FROM session_collaboration_messages WHERE target_session_id = ? AND (? = '' OR turn_id = ?) ORDER BY created_at DESC LIMIT 1", sessionId, turnId, turnId);
    if (row && readString(row, "target_session_id") !== sessionId) throw new NotFoundError("message for session not found");
    return { ready: Boolean(row && !["queued", "running"].includes(readString(row, "status"))), message: row ? collaborationRow(row) : null };
  });
  registry.registerDesktopMethod("session.collaboration.pending", (params) => {
    const sessionId = collaborationField(params, "sessionId");
    const rows = store.queryAll("SELECT * FROM session_collaboration_messages WHERE kind = 'completion' AND status = 'queued' AND (? = '' OR target_session_id = ?) ORDER BY created_at LIMIT 64", sessionId, sessionId);
    return { messages: rows.map(collaborationRow) };
  });
  registry.registerDesktopMethod("session.collaboration.fail", (params) => store.withImmediateTransaction(() => {
    const id = collaborationField(params, "messageId", true);
    const error = Array.from(collaborationField(params, "error") || "FAILED").slice(0, 2000).join("");
    messageRow(store, id);
    store.db.prepare("UPDATE session_collaboration_messages SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status = 'queued'").run(error, store.nowMs(), id);
    insertCollaborationCallbackLocked(store, id);
    return { ok: true };
  }));
  registry.registerDesktopMethod("session.collaboration.bind", (params) => store.withImmediateTransaction(() => {
    const messageId = collaborationField(params, "messageId", true);
    const turnId = collaborationField(params, "turnId", true);
    const turn = store.queryOne("SELECT session_id FROM turns WHERE id = ?", turnId);
    if (!turn) throw new NotFoundError("session collaboration turn not found");
    collaborationBindLocked(store, messageId, turnId, readString(turn, "session_id"), store.nowMs());
    return { message: collaborationRow(messageRow(store, messageId)) };
  }));
  registry.registerDesktopMethod("session.collaboration.settle", (params) => store.withImmediateTransaction(() => {
    const turnId = collaborationField(params, "turnId", true);
    const turn = store.queryOne("SELECT status, error_code FROM turns WHERE id = ?", turnId);
    if (!turn) throw new NotFoundError("turn not found");
    collaborationSettleLocked(store, turnId, readString(turn, "status"), store.nowMs(), readNullableString(turn, "error_code"));
    const message = store.queryOne("SELECT id FROM session_collaboration_messages WHERE turn_id = ?", turnId);
    const callback = message ? store.queryOne("SELECT * FROM session_collaboration_messages WHERE reply_to_message_id = ? AND kind = 'completion'", readString(message, "id")) : null;
    return { callback: callback ? collaborationRow(callback) : null };
  }));
  registry.registerDesktopMethod("session.collaboration.cancel", (params) => store.withImmediateTransaction(() => cancelCollaborationLocked(store, params)));
};
