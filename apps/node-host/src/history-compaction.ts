import { AlreadyExistsError, InvalidArgumentError } from "./errors.js";
import { compactJsonStringify, type JsonRecord, parseStrictJson } from "./json.js";
import { isPlainRecord, readStringField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { historyTimestamp } from "./session-history.js";
import { readSessionRow } from "./sessions.js";
import { type NodeHostStore, readNumber } from "./store.js";

function field(record: JsonRecord, camel: string, snake: string): unknown {
  return record[camel] ?? record[snake];
}

function optionalString(raw: unknown): string | null {
  if (raw == null || raw === "") return null;
  if (typeof raw !== "string") throw new InvalidArgumentError("invalid compaction string");
  return raw.trim() || null;
}

export function appendHistoryCompaction(store: NodeHostStore, sessionId: string, raw: unknown, key: string): JsonRecord {
  if (!isPlainRecord(raw)) throw new InvalidArgumentError("compaction must be an object");
  const id = optionalString(raw.id);
  const summary = optionalString(raw.summary);
  const through = optionalString(field(raw, "throughMessageId", "through_message_id"));
  const tokens = field(raw, "tokensBefore", "tokens_before");
  if (!id || !summary || !through || typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens < 0) {
    throw new InvalidArgumentError("invalid compaction record");
  }
  const firstKept = optionalString(field(raw, "firstKeptMessageId", "first_kept_message_id"));
  const provider = optionalString(field(raw, "providerId", "provider_id"));
  const model = optionalString(field(raw, "modelId", "model_id"));
  const tail = field(raw, "retainedTail", "retained_tail");
  if (tail != null && (!Array.isArray(tail) || tail.some((item) => !isPlainRecord(item) || typeof item.role !== "string"))) {
    throw new InvalidArgumentError("retainedTail must contain message objects");
  }
  const hash = store.commandRequestHash(key, { operation: "AppendCompaction", sessionId, compaction: raw });
  return store.withImmediateTransaction(() => {
    const previous = store.readIdempotentResult(key, hash, sessionId);
    if (previous) return previous;
    readSessionRow(store, sessionId);
    if (store.queryOne("SELECT id FROM session_compactions WHERE id = ?", id)) throw new AlreadyExistsError("compaction already exists");
    let createdAt = store.nowMs();
    const date = field(raw, "createdAt", "created_at");
    if (typeof date === "string" && date.trim()) {
      try { createdAt = historyTimestamp(date, createdAt); } catch (error) {
        if (!(error instanceof InvalidArgumentError)) throw error;
      }
    } else if (raw.createdAtMs !== undefined) {
      if (typeof raw.createdAtMs !== "number" || !Number.isSafeInteger(raw.createdAtMs) || !Number.isFinite(new Date(raw.createdAtMs).getTime())) {
        throw new InvalidArgumentError("invalid compaction createdAtMs");
      }
      createdAt = raw.createdAtMs;
    }
    const row = store.queryOne("SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM session_compactions WHERE session_id = ?", sessionId);
    const json = (value: unknown) => value == null ? null : compactJsonStringify(value);
    store.db.prepare(
      `INSERT INTO session_compactions(id, session_id, summary, first_kept_message_id, through_message_id,
       tokens_before, usage_json, retained_tail_json, details_json, provider_id, model_id, created_at_ms, sequence)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, sessionId, summary, firstKept, through, tokens, json(raw.usage), json(tail), json(raw.details), provider, model,
      createdAt, row ? readNumber(row, "next") : 1);
    const result: JsonRecord = { id, sessionId, summary, throughMessageId: through, tokensBefore: tokens, createdAt: new Date(createdAt).toISOString() };
    if (firstKept) result.firstKeptMessageId = firstKept;
    if (raw.usage != null) result.usage = raw.usage;
    if (tail != null) result.retainedTail = tail;
    if (raw.details != null) result.details = raw.details;
    if (provider) result.providerId = provider;
    if (model) result.modelId = model;
    store.writeIdempotentResult(key, hash, result, sessionId);
    return result;
  });
}

export const registerHistoryCompactionModule: HostControlModule = (registry, { store }) => {
  registry.registerUnary("AppendCompaction", (request) => ({
    compactionJson: compactJsonStringify(appendHistoryCompaction(store, readStringField(request, "sessionId"),
      parseStrictJson(readStringField(request, "compactionJson")), readStringField(request, "idempotencyKey"))),
  }));
};
