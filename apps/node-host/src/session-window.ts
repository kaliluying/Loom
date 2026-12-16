import { ResourceExhaustedError } from "./errors.js";
import { canonicalJsonStringify, parseStrictJson } from "./json.js";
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
    return canonicalJsonStringify(rawMessage);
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

  return canonicalJsonStringify(message);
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
  const source = "FROM turn_messages m JOIN turns t ON t.id = m.turn_id WHERE t.session_id = ?";
  const order = "t.created_at_ms, t.rowid, m.sequence";
  const reverse = "t.created_at_ms DESC, t.rowid DESC, m.sequence DESC";

  const countRow = store.queryOne(`SELECT COUNT(*) AS count ${source}`, sessionId);
  const count = countRow && typeof countRow.count === "number" ? countRow.count : 0;

  let focus: Record<string, unknown> | null = null;
  let pivot: number;
  let start: number;
  let end: number;

  if (around) {
    const target = store.queryOne(
      `SELECT position, message_json FROM (
         SELECT ROW_NUMBER() OVER (ORDER BY ${order}) - 1 AS position, m.message_json, m.message_id
         ${source}
       ) WHERE message_id = ? OR (message_id IS NULL AND json_extract(message_json, '$.id') = ?)
       ORDER BY position DESC LIMIT 1`,
      sessionId,
      around,
      around,
    );
    if (!target) {
      return null;
    }
    pivot = typeof target.position === "number" ? target.position : 0;
    const parsedFocus = parseStrictJson(readString(target, "message_json"));
    focus = isPlainRecord(parsedFocus) ? parsedFocus : {};
    start = Math.max(0, pivot - Math.floor(limit / 2));
    end = Math.min(count, start + limit);
  } else {
    end = before !== undefined ? Math.min(count, before) : count;
    start = Math.max(0, end - limit);
    pivot = end;
  }

  const leftRows = store.queryAll(
    `SELECT m.message_json ${source} ORDER BY ${reverse} LIMIT ? OFFSET ?`,
    sessionId,
    pivot - start,
    count - pivot,
  );

  const rightRows =
    focus !== null
      ? store.queryAll(
          `SELECT m.message_json ${source} ORDER BY ${order} LIMIT ? OFFSET ?`,
          sessionId,
          Math.max(0, end - pivot - 1),
          pivot + 1,
        )
      : [];

  let parent: Record<string, unknown> | null = null;
  const parentToolCallId = focus?.parentToolCallId;
  if (typeof parentToolCallId === "string" && parentToolCallId) {
    const parentRow = store.queryOne(
      `SELECT m.message_json ${source}
       AND json_extract(m.message_json, '$.toolCallId') = ?
       AND json_extract(m.message_json, '$.role') = 'tool'
       ORDER BY ${reverse} LIMIT 1`,
      sessionId,
      parentToolCallId,
    );
    if (parentRow) {
      const parsedParent = parseStrictJson(readString(parentRow, "message_json"));
      if (isPlainRecord(parsedParent)) parent = parsedParent;
    }
  }

  return { count, pivot, focus, leftRows, rightRows, parent };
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
    const encoded = canonicalJsonStringify(nextRecord);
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
