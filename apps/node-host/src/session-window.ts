import { hydrateMessageCas } from "./cas.js";
import { ResourceExhaustedError } from "./errors.js";
import { parseStrictJson } from "./json.js";
import { readString, type DbRow, type NodeHostStore } from "./store.js";

const MAX_SESSION_WINDOW_BYTES = 4 * 1024 * 1024;
const TRUNCATED_SUFFIX = "… [truncated]";
const TEXT_CAP_KEYS = ["content", "thinking", "command"] as const;
const STRUCTURED_CAP_KEYS = [
  "toolArgs",
  "toolResult",
  "modelSystem",
  "hostedSearch",
  "error",
  "attachments",
  "sessionMessage",
  "voiceOrigin",
  "usage",
  "turnUsage",
  "planHistory",
  "skillMentions",
  "diagnostics",
] as const;

export type SessionWindowQueryResult = {
  count: number;
  pivot: number;
  focus: Record<string, unknown> | null;
  leftRows: DbRow[];
  rightRows: DbRow[];
  parent: Record<string, unknown> | null;
};

export type ProjectedSessionWindow = {
  messagesJson: string[];
  messageCount: number;
  compactionsJson: string[];
  messageStart: number;
  messageEnd: number;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  navigationParentJson: string;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function capText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return text.slice(0, Math.max(0, limit - TRUNCATED_SUFFIX.length)) + TRUNCATED_SUFFIX.slice(0, limit);
}

export function encodeDisplayMessage(
  rawMessage: Record<string, unknown>,
  limit: number | undefined,
  focused = false,
): string {
  if (limit === undefined) {
    return JSON.stringify(rawMessage);
  }
  const message: Record<string, unknown> = { ...rawMessage };
  const preserveText = focused && (message.role === "user" || message.role === "assistant");

  for (const key of TEXT_CAP_KEYS) {
    const val = message[key];
    if (typeof val === "string" && !preserveText) {
      message[key] = capText(val, limit);
    }
  }

  for (const key of STRUCTURED_CAP_KEYS) {
    const val = message[key];
    if (val === undefined || val === null) continue;
    const encoded = JSON.stringify(val);
    if (typeof val === "string") {
      message[key] = capText(val, limit);
    } else if (encoded.length > limit) {
      if (key === "toolArgs" || key === "toolResult") {
        message[key] = capText(encoded, limit);
      } else if (key === "error" && isPlainRecord(val)) {
        const nextError: Record<string, unknown> = {};
        if ("code" in val && val.code !== undefined) nextError.code = val.code;
        if ("retriable" in val && val.retriable !== undefined) nextError.retriable = val.retriable;
        nextError.message = capText(String(val.message ?? ""), limit);
        message[key] = nextError;
      } else {
        delete message[key];
      }
    }
  }

  return JSON.stringify(message);
}

function varintSize(value: number): number {
  let n = value >>> 0;
  let bytes = 1;
  while (n >= 0x80) {
    n >>>= 7;
    bytes += 1;
  }
  return bytes;
}

function fieldTagSize(fieldNumber: number): number {
  return fieldNumber <= 15 ? 1 : 2;
}

function stringWireSize(fieldNumber: number, text: string): number {
  if (!text) return 0;
  const len = Buffer.byteLength(text, "utf8");
  return fieldTagSize(fieldNumber) + varintSize(len) + len;
}

function uintVarintFieldSize(fieldNumber: number, value: number, includeZero = false): number {
  if (!includeZero && value === 0) return 0;
  return fieldTagSize(fieldNumber) + varintSize(value);
}

function baseSessionWireSize(
  meta: {
    id: string;
    projectRoot: string;
    title: string;
    status: string;
    createdAtMs: number;
    updatedAtMs: number;
    deletedAtMs: number;
    messageCount: number;
    mode: string;
    permissionMode: string;
    scheduledRun: boolean;
    worktreeJson: string;
    activeTurnId: string;
    activeTurnStatus: string;
    configurationJson: string;
  },
  navigationParentJson: string,
): number {
  return (
    stringWireSize(1, meta.id) +
    stringWireSize(2, meta.projectRoot) +
    stringWireSize(3, meta.title) +
    stringWireSize(4, meta.status) +
    (meta.createdAtMs ? 1 + 8 : 0) +
    (meta.updatedAtMs ? 1 + 8 : 0) +
    uintVarintFieldSize(8, meta.messageCount) +
    (meta.deletedAtMs ? 1 + 8 : 0) +
    stringWireSize(11, meta.mode) +
    stringWireSize(12, meta.permissionMode) +
    (meta.scheduledRun ? 2 : 0) +
    stringWireSize(14, meta.worktreeJson) +
    uintVarintFieldSize(15, meta.messageCount, true) +
    uintVarintFieldSize(16, meta.messageCount, true) +
    fieldTagSize(17) + 1 +
    fieldTagSize(18) + 1 +
    stringWireSize(19, navigationParentJson) +
    stringWireSize(20, meta.activeTurnId) +
    stringWireSize(21, meta.activeTurnStatus) +
    stringWireSize(22, meta.configurationJson)
  );
}

export function querySessionTranscriptWindow(
  store: NodeHostStore,
  sessionId: string,
  before: number | undefined,
  around: string,
  limit: number,
): SessionWindowQueryResult | null {
  const countRow = store.queryOne(
    "SELECT COUNT(*) AS count FROM turn_messages WHERE session_id = ?",
    sessionId,
  );
  const count = countRow && typeof countRow.count === "number" ? countRow.count : 0;

  let focus: Record<string, unknown> | null = null;
  let pivot: number;
  let start: number;
  let end: number;
  let leftRows: DbRow[];
  let rightRows: DbRow[];

  if (around) {
    const target = store.queryOne(
      `SELECT session_seq, message_json
       FROM turn_messages
       WHERE session_id = ? AND message_id = ?
       ORDER BY session_seq DESC
       LIMIT 1`,
      sessionId,
      around,
    );
    if (!target) {
      return null;
    }
    const targetSeq = typeof target.session_seq === "number" ? target.session_seq : 0;
    const parsedFocus = parseStrictJson(readString(target, "message_json"));
    focus = isPlainRecord(parsedFocus) ? hydrateMessageCas(store, parsedFocus) : {};
    // Compute dense 0-based position before target so gaps in session_seq after
    // deletions or rollbacks never skew window slicing or pagination flags.
    const beforeCountRow = store.queryOne(
      "SELECT COUNT(*) AS count FROM turn_messages WHERE session_id = ? AND session_seq < ?",
      sessionId,
      targetSeq,
    );
    pivot =
      beforeCountRow && typeof beforeCountRow.count === "number"
        ? beforeCountRow.count
        : 0;
    start = Math.max(0, pivot - Math.floor(limit / 2));
    end = Math.min(count, start + limit);
    leftRows = store.queryAll(
      `SELECT message_json
       FROM turn_messages
       WHERE session_id = ? AND session_seq < ?
       ORDER BY session_seq DESC
       LIMIT ?`,
      sessionId,
      targetSeq,
      Math.max(0, pivot - start),
    );
    rightRows = store.queryAll(
      `SELECT message_json
       FROM turn_messages
       WHERE session_id = ? AND session_seq > ?
       ORDER BY session_seq ASC
       LIMIT ?`,
      sessionId,
      targetSeq,
      Math.max(0, end - pivot - 1),
    );
  } else {
    end = before !== undefined ? Math.min(count, before) : count;
    start = Math.max(0, end - limit);
    pivot = end;
    const skipAfter = Math.max(0, count - end);
    leftRows = store.queryAll(
      `SELECT message_json
       FROM turn_messages
       WHERE session_id = ?
       ORDER BY session_seq DESC
       LIMIT ? OFFSET ?`,
      sessionId,
      Math.max(0, end - start),
      skipAfter,
    );
    rightRows = [];
  }

  let parent: Record<string, unknown> | null = null;
  const parentToolCallId = focus?.parentToolCallId;
  if (typeof parentToolCallId === "string" && parentToolCallId) {
    const parentRow = store.queryOne(
      `SELECT message_json
       FROM turn_messages
       WHERE session_id = ?
         AND session_seq IS NOT NULL
         AND json_extract(message_json, '$.toolCallId') = ?
         AND json_extract(message_json, '$.role') = 'tool'
       ORDER BY session_seq DESC
       LIMIT 1`,
      sessionId,
      parentToolCallId,
    );
    if (parentRow) {
      const parsedParent = parseStrictJson(readString(parentRow, "message_json"));
      if (isPlainRecord(parsedParent)) parent = hydrateMessageCas(store, parsedParent);
    }
  }

  const hydrateRow = (row: DbRow): DbRow => {
    const parsed = parseStrictJson(readString(row, "message_json"));
    if (!isPlainRecord(parsed)) return row;
    const hydrated = hydrateMessageCas(store, parsed);
    return hydrated === parsed ? row : { ...row, message_json: JSON.stringify(hydrated) };
  };

  return {
    count,
    pivot,
    focus,
    leftRows: leftRows.map(hydrateRow),
    rightRows: rightRows.map(hydrateRow),
    parent,
  };
}

export function projectSessionWindow(
  meta: Parameters<typeof baseSessionWireSize>[0],
  windowResult: SessionWindowQueryResult,
  contentLimit: number | undefined,
  compactions: Array<Record<string, unknown>>,
): ProjectedSessionWindow {
  const { count, pivot, focus, leftRows, rightRows, parent } = windowResult;
  const navigationParentJson = parent ? encodeDisplayMessage(parent, contentLimit) : "";
  let remaining =
    MAX_SESSION_WINDOW_BYTES -
    baseSessionWireSize({ ...meta, messageCount: count }, navigationParentJson);

  const messages: string[] = [];
  let start = pivot;
  let end = pivot;

  const take = (msg: Record<string, unknown>, focused: boolean, prepend: boolean): boolean => {
    const encoded = encodeDisplayMessage(msg, contentLimit, focused);
    const size = stringWireSize(7, encoded);
    if (size > remaining) return false;
    remaining -= size;
    if (prepend) messages.unshift(encoded);
    else messages.push(encoded);
    return true;
  };

  if (remaining < 0 || (focus !== null && !take(focus, true, false))) {
    throw new ResourceExhaustedError(
      "Session history focus or metadata exceeds the gRPC response limit",
    );
  }
  if (focus !== null) {
    end += 1;
  }

  let leftIdx = 0;
  let rightIdx = 0;
  const sides: Array<{ prepend: boolean }> = focus !== null ? [{ prepend: true }, { prepend: false }] : [{ prepend: true }];
  let active = sides;
  while (active.length > 0) {
    const nextActive: Array<{ prepend: boolean }> = [];
    for (const side of active) {
      const row = side.prepend ? leftRows[leftIdx++] : rightRows[rightIdx++];
      if (!row) continue;
      const parsed = parseStrictJson(readString(row, "message_json"));
      const msg = isPlainRecord(parsed) ? parsed : {};
      if (!take(msg, false, side.prepend)) {
        if (messages.length === 0) {
          throw new ResourceExhaustedError(
            "Session history row exceeds the gRPC response limit",
          );
        }
        continue;
      }
      if (side.prepend) start -= 1;
      else end += 1;
      nextActive.push(side);
    }
    active = nextActive;
  }

  const checkpoints: string[] = [];
  for (let i = compactions.length - 1; i >= 0; i -= 1) {
    const record = compactions[i];
    const nextRecord =
      contentLimit !== undefined
        ? { ...record, summary: capText(String(record.summary ?? ""), contentLimit) }
        : record;
    const encoded = JSON.stringify(nextRecord);
    const size = stringWireSize(10, encoded);
    if (size > remaining) break;
    checkpoints.push(encoded);
    remaining -= size;
  }
  checkpoints.reverse();

  return {
    messagesJson: messages,
    messageCount: count,
    compactionsJson: checkpoints,
    messageStart: start,
    messageEnd: end,
    hasMoreBefore: start > 0,
    hasMoreAfter: end < count,
    navigationParentJson,
  };
}
