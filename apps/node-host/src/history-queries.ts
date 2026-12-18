import { InvalidArgumentError, NotFoundError } from "./errors.js";
import { type JsonRecord, parseStoredJsonObject } from "./json.js";
import { isPlainRecord, readStringField } from "./rpc-fields.js";
import { historyMessages, requiredHistoryString } from "./session-history.js";
import { type NodeHostStore, readNumber, readString } from "./store.js";

function pythonQuoted(value: string): string {
  return "'" + value.replaceAll("\\", "\\\\").replaceAll("'", "\\'") + "'";
}

function pythonRepr(value: unknown): string {
  if (value === null) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "string") return pythonQuoted(value);
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return "[" + value.map(pythonRepr).join(", " ) + "]";
  if (isPlainRecord(value)) {
    return "{" + Object.entries(value).map(([key, item]) => pythonQuoted(key) + ": " + pythonRepr(item)).join(", " ) + "}";
  }
  return String(value);
}

function pythonString(value: unknown): string {
  return typeof value === "string" ? value : pythonRepr(value);
}

export function historyContext(store: NodeHostStore, params: JsonRecord): JsonRecord {
  const sessionId = requiredHistoryString(params, "sessionId");
  const messageId = requiredHistoryString(params, "messageId");
  const query = readStringField(params, "query");
  const direction = readStringField(params, "direction") || "around";
  if (!["around", "before", "after"].includes(direction) || query.length > 500) throw new InvalidArgumentError("invalid search context");
  const messages = historyMessages(store, sessionId).map(({ message }) => message);
  const index = messages.findIndex((message) => message.id === messageId);
  if (index < 0) throw new NotFoundError("message not found");
  const start = direction === "after" ? 0 : Math.max(0, index - 10);
  const end = direction === "before" ? messages.length : Math.min(messages.length, index + 11);
  const matches = messages.map((message, i) => ({ message, i })).filter(({ message }) =>
    pythonString(message.content || "").toLowerCase().includes(query.toLowerCase()));
  return { messages: messages.slice(start, end), hasMoreBefore: start > 0, hasMoreAfter: end < messages.length,
    previousMatchId: matches.filter(({ i }) => i < index).at(-1)?.message.id ?? null,
    nextMatchId: matches.find(({ i }) => i > index)?.message.id ?? null };
}

const TOKEN_FIELDS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const;
function emptyUsage(): Record<string, number> {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, turnCount: 0 };
}

function bucketKey(timestamp: number, bucket: string): string {
  const date = new Date(timestamp);
  if (bucket !== "week") return date.toISOString().slice(0, bucket === "month" ? 7 : 10);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7) + 3);
  const year = date.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(year, 0, 4));
  firstThursday.setUTCDate(firstThursday.getUTCDate() - ((firstThursday.getUTCDay() + 6) % 7) + 3);
  const week = 1 + Math.round((date.getTime() - firstThursday.getTime()) / (7 * 86400000));
  return String(year) + "-W" + String(week).padStart(2, "0");
}

export function historyUsage(store: NodeHostStore, params: JsonRecord): JsonRecord {
  const raw = readStringField(params, "bucket");
  const bucket = ["day", "week", "month"].includes(raw) ? raw : "day";
  const totals = emptyUsage();
  const grouped = new Map<string, JsonRecord>();
  for (const row of store.queryAll("SELECT updated_at_ms, usage_json FROM turns WHERE status = 'completed' ORDER BY updated_at_ms")) {
    const usage = parseStoredJsonObject(readString(row, "usage_json")) ?? {};
    const records = Array.isArray(usage.operations) ? usage.operations.filter(isPlainRecord) : [usage];
    const timestamp = readNumber(row, "updated_at_ms");
    const key = bucketKey(timestamp, bucket);
    const item = grouped.get(key) ?? { date: key, timestamp, ...emptyUsage() };
    for (const field of TOKEN_FIELDS) {
      const value = records.reduce((sum, record) => {
        const raw = record[field] || 0;
        const token = typeof raw === "number" ? Math.trunc(raw) : typeof raw === "string" && /^[-+]?\d+$/.test(raw) ? Number(raw) : NaN;
        return sum + (Number.isSafeInteger(token) ? token : 0);
      }, 0);
      item[field] = Number(item[field]) + value;
      totals[field] += value;
    }
    item.turnCount = Number(item.turnCount) + 1;
    totals.turnCount += 1;
    grouped.set(key, item);
  }
  return { bucket, items: [...grouped.values()], totals };
}
