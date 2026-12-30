import {
  externalizeMessageCas,
  readHydratedMessageRow,
  syncTurnMessageFts,
} from "./cas.js";
import { InvalidArgumentError, NotFoundError } from "./errors.js";
import {
  clonePlainRecord,
  type JsonRecord,
  parseStoredJsonObject,
} from "./json.js";
import { computeMessageSearchText } from "./migrations.js";
import { isPlainRecord, readOwnField } from "./rpc-fields.js";
import { ensureActiveSession } from "./sessions.js";
import { readNumber, readString, type NodeHostStore } from "./store.js";

export type AppendMessageResult = {
  ok: boolean;
  duplicate: boolean;
};

const VALID_MESSAGE_ROLES = new Set(["user", "assistant", "system", "tool"]);
const FORBIDDEN_NON_TOOL_FIELDS = ["toolCallId", "toolName", "tool_calls"] as const;
const ISO_DATETIME_WITH_ZONE_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i;

/** Return true when `value` parses as a valid ISO-8601 datetime with an explicit timezone offset. */
export function isIsoTimestampWithZone(value: string): boolean {
  if (!ISO_DATETIME_WITH_ZONE_RE.test(value)) {
    return false;
  }
  const normalized = value.replace(" ", "T");
  const datePart = normalized.slice(0, 10);
  const parsedMs = Date.parse(normalized);
  if (!Number.isFinite(parsedMs)) {
    return false;
  }
  // Reject calendar rollovers like 2026-02-31 that Date.parse coerces silently.
  const [y, m, d] = datePart.split("-").map((part) => Number(part));
  const check = new Date(Date.UTC(y, m - 1, d));
  return (
    check.getUTCFullYear() === y &&
    check.getUTCMonth() + 1 === m &&
    check.getUTCDate() === d
  );
}

/** Validate a transcript or inflight message shape matching legacy Host rules. */
export function validateTurnMessage(raw: unknown): JsonRecord {
  if (!isPlainRecord(raw)) {
    throw new InvalidArgumentError("turn message must be an object");
  }
  const role = readOwnField(raw, "role");
  if (typeof role !== "string" || !VALID_MESSAGE_ROLES.has(role)) {
    throw new InvalidArgumentError("invalid turn message role");
  }
  const messageId = readOwnField(raw, "id");
  if (typeof messageId !== "string" || messageId.length === 0) {
    throw new InvalidArgumentError("turn message requires id");
  }
  if (role === "tool") {
    const toolCallId = readOwnField(raw, "toolCallId");
    const toolName = readOwnField(raw, "toolName");
    if (
      typeof toolCallId !== "string" ||
      toolCallId.length === 0 ||
      typeof toolName !== "string" ||
      toolName.length === 0
    ) {
      throw new InvalidArgumentError("tool message requires toolCallId and toolName");
    }
  } else {
    for (const forbidden of FORBIDDEN_NON_TOOL_FIELDS) {
      if (Object.hasOwn(raw, forbidden)) {
        throw new InvalidArgumentError("non-tool message cannot carry tool metadata");
      }
    }
  }
  return clonePlainRecord(raw);
}

/** Look up an existing persisted message row across all turns in `sessionId`. */
export function findSessionMessageRow(
  store: NodeHostStore,
  sessionId: string,
  messageId: string,
): { turnId: string; sequence: number; status: string | null } | null {
  const row =
    store.queryOne(
      `SELECT tm.turn_id AS turn_id, tm.sequence AS sequence, tm.message_json AS message_json
       FROM turn_messages tm
       JOIN turns t ON t.id = tm.turn_id
       WHERE t.session_id = ?
         AND tm.message_id = ?
       LIMIT 1`,
      sessionId,
      messageId,
    ) ??
    store.queryOne(
      `SELECT tm.turn_id AS turn_id, tm.sequence AS sequence, tm.message_json AS message_json
       FROM turn_messages tm
       JOIN turns t ON t.id = tm.turn_id
       WHERE t.session_id = ?
         AND tm.message_id IS NULL
         AND json_extract(tm.message_json, '$.id') = ?
       LIMIT 1`,
      sessionId,
      messageId,
    );
  if (!row) return null;
  const parsed = parseStoredJsonObject(readString(row, "message_json"));
  const statusValue = parsed ? readOwnField(parsed, "status") : undefined;
  return {
    turnId: readString(row, "turn_id"),
    sequence: readNumber(row, "sequence"),
    status: typeof statusValue === "string" ? statusValue : null,
  };
}

/** Clear `session_inflight` checkpoint if it tracks `messageId` (or is corrupt/empty). */
export function clearInflightIfMessage(
  store: NodeHostStore,
  sessionId: string,
  messageId: string,
): void {
  const row = store.queryOne(
    "SELECT value_json FROM kv WHERE ns = 'session_inflight' AND key = ?",
    sessionId,
  );
  if (!row) return;
  const checkpoint = parseStoredJsonObject(readString(row, "value_json"));
  const checkpointMessage = checkpoint ? readOwnField(checkpoint, "message") : undefined;
  if (!isPlainRecord(checkpointMessage) || readOwnField(checkpointMessage, "id") === messageId) {
    store.db
      .prepare("DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?")
      .run(sessionId);
  }
}

/** Read all canonical persisted messages for `turnId` with CAS fields hydrated. */
export function readTurnMessagesHydrated(
  store: NodeHostStore,
  turnId: string,
): JsonRecord[] {
  const rows = store.queryAll(
    "SELECT message_json FROM turn_messages WHERE turn_id = ? ORDER BY sequence ASC",
    turnId,
  );
  const out: JsonRecord[] = [];
  for (const row of rows) {
    const hydrated = readHydratedMessageRow(store, row);
    if (hydrated) out.push(hydrated);
  }
  return out;
}

/**
 * Insert or promote (`streaming` -> non-`streaming`) a turn message row.
 * Returns `true` if a new row was inserted, `false` if the message ID already existed.
 */
export function upsertTurnMessage(
  store: NodeHostStore,
  turnId: string,
  message: JsonRecord,
): boolean {
  const messageId = typeof message.id === "string" ? message.id : "";
  const storedMessage = externalizeMessageCas(store, message);
  const messageJson = JSON.stringify(storedMessage);
  const searchText = computeMessageSearchText(message);
  const existing =
    store.queryOne(
      `SELECT rowid, sequence, message_json
       FROM turn_messages
       WHERE turn_id = ?
         AND message_id = ?
       LIMIT 1`,
      turnId,
      messageId,
    ) ??
    store.queryOne(
      `SELECT rowid, sequence, message_json
       FROM turn_messages
       WHERE turn_id = ?
         AND message_id IS NULL
         AND json_extract(message_json, '$.id') = ?
       LIMIT 1`,
      turnId,
      messageId,
    );
  if (existing) {
    const previous = parseStoredJsonObject(readString(existing, "message_json"));
    const prevStatus = previous ? readOwnField(previous, "status") : undefined;
    if (prevStatus === "streaming" && message.status !== "streaming") {
      store
        .prepareCached(
          `UPDATE turn_messages
           SET message_json = ?, search_text = '', message_id = ?
           WHERE turn_id = ? AND sequence = ?`,
        )
        .run(messageJson, messageId, turnId, readNumber(existing, "sequence"));
      const existingRowid = existing.rowid;
      if (typeof existingRowid === "number" || typeof existingRowid === "bigint") {
        syncTurnMessageFts(store, existingRowid, searchText);
      }
    }
    return false;
  }

  const nextSeqRow = store.queryOne(
    "SELECT COALESCE(MAX(sequence), -1) + 1 AS next_seq FROM turn_messages WHERE turn_id = ?",
    turnId,
  );
  const nextSeq = nextSeqRow ? readNumber(nextSeqRow, "next_seq") : 0;
  const turnRow = store.queryOne("SELECT session_id FROM turns WHERE id = ?", turnId);
  const sessionId = turnRow ? readString(turnRow, "session_id") : "";
  const nextSessionSeqRow = store.queryOne(
    "SELECT COALESCE(MAX(session_seq), -1) + 1 AS next_seq FROM turn_messages WHERE session_id = ?",
    sessionId,
  );
  const nextSessionSeq = nextSessionSeqRow ? readNumber(nextSessionSeqRow, "next_seq") : 0;
  const outcome = store
    .prepareCached(
      `INSERT INTO turn_messages(turn_id, sequence, message_json, search_text, message_id, session_id, session_seq)
       VALUES (?, ?, ?, '', ?, ?, ?)`,
    )
    .run(turnId, nextSeq, messageJson, messageId, sessionId, nextSessionSeq);
  syncTurnMessageFts(store, outcome.lastInsertRowid, searchText);
  return true;
}

/** Append or promote a validated message onto `turnId` in `sessionId`. */
export function appendMessage(
  store: NodeHostStore,
  sessionId: string,
  message: JsonRecord,
  turnId: string,
): AppendMessageResult {
  const validated = validateTurnMessage(message);
  const trimmedSessionId = sessionId.trim();
  if (!trimmedSessionId) {
    throw new InvalidArgumentError("session_id is required");
  }
  const messageId = typeof validated.id === "string" ? validated.id.trim() : "";
  if (!messageId) {
    throw new InvalidArgumentError("message.id is required");
  }
  const trimmedTurnId = turnId.trim();
  if (!trimmedTurnId) {
    throw new InvalidArgumentError("turn_id is required for transcript messages");
  }

  return store.withImmediateTransaction(() => {
    ensureActiveSession(store, trimmedSessionId);
    const turnRow = store.queryOne(
      "SELECT id FROM turns WHERE id = ? AND session_id = ?",
      trimmedTurnId,
      trimmedSessionId,
    );
    if (!turnRow) {
      throw new NotFoundError("turn not found");
    }
    const existing = findSessionMessageRow(store, trimmedSessionId, messageId);
    if (existing && existing.turnId !== trimmedTurnId) {
      return { ok: true, duplicate: true };
    }
    const inserted = upsertTurnMessage(store, trimmedTurnId, validated);
    if (validated.role === "assistant" && validated.status !== "streaming") {
      clearInflightIfMessage(store, trimmedSessionId, messageId);
    }
    return { ok: true, duplicate: !inserted };
  });
}

/** Persist an inflight assistant streaming checkpoint into `kv(ns='session_inflight')`. */
export function saveInflightMessage(
  store: NodeHostStore,
  sessionId: string,
  turnId: string,
  message: JsonRecord,
): boolean {
  const validated = validateTurnMessage(message);
  if (validated.role !== "assistant") {
    throw new InvalidArgumentError("inflight messages must belong to an assistant");
  }
  const content = readOwnField(validated, "content");
  const thinking = readOwnField(validated, "thinking");
  const hasContent = typeof content === "string" && content.trim().length > 0;
  const hasThinking = typeof thinking === "string" && thinking.trim().length > 0;
  if (!hasContent && !hasThinking) {
    return false;
  }

  const trimmedSessionId = sessionId.trim();
  const trimmedTurnId = turnId.trim();
  const messageId = typeof validated.id === "string" ? validated.id : "";
  if (!trimmedSessionId) {
    throw new InvalidArgumentError("sessionId is required");
  }
  if (!messageId.trim()) {
    throw new InvalidArgumentError("message id is required");
  }

  return store.withImmediateTransaction(() => {
    ensureActiveSession(store, trimmedSessionId);
    if (trimmedTurnId) {
      const turnRow = store.queryOne(
        "SELECT id FROM turns WHERE id = ? AND session_id = ?",
        trimmedTurnId,
        trimmedSessionId,
      );
      if (!turnRow) {
        throw new NotFoundError("turn not found");
      }
    }
    const existing = findSessionMessageRow(store, trimmedSessionId, messageId);
    if (existing && existing.status !== "streaming") {
      clearInflightIfMessage(store, trimmedSessionId, messageId);
      return false;
    }

    const now = store.nowMs();
    const checkpoint = JSON.stringify({
      turnId: trimmedTurnId,
      message: validated,
      savedAt: now,
    });
    store
      .prepareCached(
        `INSERT INTO kv(ns, key, value_json, updated_at)
         VALUES ('session_inflight', ?, ?, ?)
         ON CONFLICT(ns, key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run(trimmedSessionId, checkpoint, now);
    return true;
  });
}

/** Promote an inflight checkpoint for `(sessionId, turnId)` inside an active transaction. */
export function recoverInflightForTurnLocked(
  store: NodeHostStore,
  sessionId: string,
  turnId: string,
  turnStatus: string,
): JsonRecord | null {
  const row = store.queryOne(
    "SELECT value_json FROM kv WHERE ns = 'session_inflight' AND key = ?",
    sessionId,
  );
  if (!row) return null;

  const checkpoint = parseStoredJsonObject(readString(row, "value_json"));
  const checkpointTurnId = checkpoint ? readOwnField(checkpoint, "turnId") : undefined;
  if (typeof checkpointTurnId !== "string" || checkpointTurnId !== turnId) {
    return null;
  }

  const rawMessage = checkpoint ? readOwnField(checkpoint, "message") : undefined;
  let validated: JsonRecord;
  try {
    validated = validateTurnMessage(rawMessage);
  } catch {
    store.db
      .prepare("DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?")
      .run(sessionId);
    return null;
  }

  const messageId = typeof validated.id === "string" ? validated.id : "";
  const existing = findSessionMessageRow(store, sessionId, messageId);
  if (existing && existing.status !== "streaming") {
    store.db
      .prepare("DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?")
      .run(sessionId);
    return null;
  }

  const recovered: JsonRecord = {
    ...validated,
    status: turnStatus === "completed" ? "complete" : "aborted",
  };
  upsertTurnMessage(store, turnId, recovered);
  store.db
    .prepare("DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?")
    .run(sessionId);
  return recovered;
}

/** Recover all valid `session_inflight` checkpoints into durable `turn_messages`. */
export function recoverInflightMessages(store: NodeHostStore, sessionId?: string): number {
  return store.withImmediateTransaction(() => {
    const rows =
      sessionId === undefined
        ? store.queryAll("SELECT key, value_json FROM kv WHERE ns = 'session_inflight'")
        : store.queryAll(
            "SELECT key, value_json FROM kv WHERE ns = 'session_inflight' AND key = ?",
            sessionId,
          );

    let recoveredCount = 0;
    for (const row of rows) {
      const rowSessionId = readString(row, "key");
      const checkpoint = parseStoredJsonObject(readString(row, "value_json"));
      const turnId = checkpoint ? readOwnField(checkpoint, "turnId") : undefined;
      const rawMessage = checkpoint ? readOwnField(checkpoint, "message") : undefined;

      let validated: JsonRecord | null = null;
      if (typeof turnId === "string" && turnId.length > 0 && rawMessage !== undefined) {
        try {
          validated = validateTurnMessage(rawMessage);
        } catch {
          validated = null;
        }
      }

      if (!validated || typeof turnId !== "string") {
        store.db
          .prepare("DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?")
          .run(rowSessionId);
        continue;
      }

      const activeSession = store.queryOne(
        "SELECT 1 AS present FROM sessions WHERE id = ? AND status != 'soft_deleted' AND (deleted_at_ms IS NULL OR deleted_at_ms = 0)",
        rowSessionId,
      );
      const turnRow = store.queryOne(
        "SELECT status FROM turns WHERE id = ? AND session_id = ?",
        turnId,
        rowSessionId,
      );
      if (!activeSession || !turnRow) {
        store.db
          .prepare("DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?")
          .run(rowSessionId);
        continue;
      }

      const turnStatus = readString(turnRow, "status");
      if (recoverInflightForTurnLocked(store, rowSessionId, turnId, turnStatus) !== null) {
        recoveredCount += 1;
      }
    }
    return recoveredCount;
  });
}
