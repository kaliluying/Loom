import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { JsonRecord } from "./json.js";
import { parseStrictJson } from "./json.js";
import { isPlainRecord, readOwnField } from "./rpc-fields.js";
import { readNullableString, readString, type DbRow, type NodeHostStore } from "./store.js";

export type CasBlobKind = "model_system" | "tool_result" | "snapshot";

export const CAS_REF_KEY = "__loomCasRef";
export const CAS_MODEL_SYSTEM_MIN_BYTES = 64;
export const CAS_TOOL_RESULT_MIN_BYTES = 1024;

type CasRefObject = {
  __loomCasRef: string;
  kind: CasBlobKind;
  size: number;
  encoding: "json" | "string";
};

function isCasRef(value: unknown): value is CasRefObject {
  if (!isPlainRecord(value)) return false;
  const hash = readOwnField(value, CAS_REF_KEY);
  const kind = readOwnField(value, "kind");
  return (
    typeof hash === "string" &&
    hash.length === 64 &&
    (kind === "model_system" || kind === "tool_result" || kind === "snapshot")
  );
}

/** Insert a content-addressed blob once into `cas_blobs` using its SHA-256 hex digest. */
export function putCasBlobDb(
  db: DatabaseSync,
  content: Buffer | string,
  kind: CasBlobKind,
  createdAtMs = Date.now(),
): { sha256: string; size: number } {
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  db.prepare(
    "INSERT OR IGNORE INTO cas_blobs(sha256, kind, size, content, created_at_ms) VALUES (?, ?, ?, ?, ?)",
  ).run(sha256, kind, bytes.byteLength, bytes, createdAtMs);
  return { sha256, size: bytes.byteLength };
}

/** Insert a content-addressed blob once via `store`'s cached prepared statement. */
export function putCasBlob(
  store: NodeHostStore,
  content: Buffer | string,
  kind: CasBlobKind,
): { sha256: string; size: number } {
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  store
    .prepareCached(
      "INSERT OR IGNORE INTO cas_blobs(sha256, kind, size, content, created_at_ms) VALUES (?, ?, ?, ?, ?)",
    )
    .run(sha256, kind, bytes.byteLength, bytes, store.nowMs());
  return { sha256, size: bytes.byteLength };
}

/** Read raw bytes for a content-addressed blob digest, or `null` if absent. */
export function getCasBlob(store: NodeHostStore, sha256: string): Buffer | null {
  const row = store.queryOne("SELECT content FROM cas_blobs WHERE sha256 = ?", sha256);
  if (!row) return null;
  const raw = readOwnField(row, "content");
  if (raw instanceof Uint8Array) return Buffer.from(raw);
  if (typeof raw === "string") return Buffer.from(raw, "utf8");
  return null;
}

function maybeExternalizeFieldDb(
  db: DatabaseSync,
  value: unknown,
  kind: CasBlobKind,
  minBytes: number,
  createdAtMs: number,
  putFn: (content: string, blobKind: CasBlobKind) => { sha256: string; size: number },
): { changed: boolean; next: unknown } {
  if (value === undefined || value === null || isCasRef(value)) {
    return { changed: false, next: value };
  }
  const isStr = typeof value === "string";
  const encoded = isStr ? value : JSON.stringify(value);
  const size = Buffer.byteLength(encoded, "utf8");
  if (size < minBytes) {
    return { changed: false, next: value };
  }
  void db;
  const ref = putFn(encoded, kind);
  return {
    changed: true,
    next: {
      __loomCasRef: ref.sha256,
      kind,
      size: ref.size,
      encoding: isStr ? "string" : "json",
    } satisfies CasRefObject,
  };
}

/** Externalize repeated `modelSystem` and large `toolResult` fields in a message using `db`. */
export function externalizeMessageCasDb(
  db: DatabaseSync,
  message: JsonRecord,
  createdAtMs = Date.now(),
): { changed: boolean; message: JsonRecord } {
  const putFn = (content: string, kind: CasBlobKind) => putCasBlobDb(db, content, kind, createdAtMs);
  const modelSys = maybeExternalizeFieldDb(
    db,
    message.modelSystem,
    "model_system",
    CAS_MODEL_SYSTEM_MIN_BYTES,
    createdAtMs,
    putFn,
  );
  const toolRes = maybeExternalizeFieldDb(
    db,
    message.toolResult,
    "tool_result",
    CAS_TOOL_RESULT_MIN_BYTES,
    createdAtMs,
    putFn,
  );
  if (!modelSys.changed && !toolRes.changed) {
    return { changed: false, message };
  }
  const next: JsonRecord = { ...message };
  if (modelSys.changed) next.modelSystem = modelSys.next;
  if (toolRes.changed) next.toolResult = toolRes.next;
  return { changed: true, message: next };
}

/** Externalize repeated `modelSystem` and large `toolResult` fields in a message using `store`. */
export function externalizeMessageCas(store: NodeHostStore, message: JsonRecord): JsonRecord {
  const putFn = (content: string, kind: CasBlobKind) => putCasBlob(store, content, kind);
  const modelSys = maybeExternalizeFieldDb(
    store.db,
    message.modelSystem,
    "model_system",
    CAS_MODEL_SYSTEM_MIN_BYTES,
    store.nowMs(),
    putFn,
  );
  const toolRes = maybeExternalizeFieldDb(
    store.db,
    message.toolResult,
    "tool_result",
    CAS_TOOL_RESULT_MIN_BYTES,
    store.nowMs(),
    putFn,
  );
  if (!modelSys.changed && !toolRes.changed) {
    return message;
  }
  const next: JsonRecord = { ...message };
  if (modelSys.changed) next.modelSystem = modelSys.next;
  if (toolRes.changed) next.toolResult = toolRes.next;
  return next;
}

/** Hydrate any CAS reference markers (`modelSystem`, `toolResult`) back to their original values. */
export function hydrateMessageCas(store: NodeHostStore, message: JsonRecord): JsonRecord {
  let next: JsonRecord | null = null;
  for (const key of ["modelSystem", "toolResult"] as const) {
    const val = message[key];
    if (!isCasRef(val)) continue;
    const blob = getCasBlob(store, val.__loomCasRef);
    if (!blob) continue;
    const rawText = blob.toString("utf8");
    const restored = val.encoding === "json" ? parseStrictJson(rawText) : rawText;
    if (!next) next = { ...message };
    next[key] = restored;
  }
  return next ?? message;
}

/** Read snapshot bytes from inline legacy `content` or deduplicated `cas_blobs` by `sha256`. */
export function readSnapshotBytes(store: NodeHostStore, row: DbRow): Buffer {
  const rawContent = readOwnField(row, "content");
  if (rawContent instanceof Uint8Array && rawContent.byteLength > 0) {
    return Buffer.from(rawContent);
  }
  const sha = readNullableString(row, "sha256");
  if (sha) {
    const blob = getCasBlob(store, sha);
    if (blob) return blob;
  }
  return Buffer.alloc(0);
}

/** Persist a workspace snapshot deduplicated via `cas_blobs`, keeping inline `content` empty. */
export function writeWorkspaceSnapshotCas(
  store: NodeHostStore,
  sessionId: string,
  path: string,
  tag: string,
  data: Buffer,
  seenLinesJson: string,
  createdAtMs: number,
): void {
  const { sha256 } = putCasBlob(store, data, "snapshot");
  store
    .prepareCached(
      `INSERT OR REPLACE INTO workspace_snapshots(session_id, path, tag, content, sha256, seen_lines_json, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(sessionId, path, tag, Buffer.alloc(0), sha256, seenLinesJson, createdAtMs);
}

/** Synchronize a single `turn_messages` row in the `turn_messages_fts` contentless trigram index. */
export function syncTurnMessageFts(
  store: NodeHostStore,
  rowid: number | bigint,
  searchText: string,
): void {
  store.prepareCached("DELETE FROM turn_messages_fts WHERE rowid = ?").run(rowid);
  if (searchText.length > 0) {
    store
      .prepareCached("INSERT INTO turn_messages_fts(rowid, body) VALUES (?, ?)")
      .run(rowid, searchText);
  }
}

/** Remove a `turn_messages` row from `turn_messages_fts`. */
export function deleteTurnMessageFts(store: NodeHostStore, rowid: number | bigint): void {
  store.prepareCached("DELETE FROM turn_messages_fts WHERE rowid = ?").run(rowid);
}

/**
 * Build a literal quoted FTS5 trigram MATCH query for strings with at least 3 Unicode code points.
 * Returns `null` for shorter queries that must fall back to substring matching.
 */
export function buildFtsTrigramQuery(qLower: string): string | null {
  if (Array.from(qLower).length < 3) return null;
  return `"${qLower.replaceAll('"', '""')}"`;
}

/** Read a row field safely as a string from a `turn_messages` row. */
export function readHydratedMessageJson(store: NodeHostStore, rawJson: string): JsonRecord | null {
  const parsed = parseStrictJson(rawJson);
  if (!isPlainRecord(parsed)) return null;
  return hydrateMessageCas(store, parsed);
}

/** Convenience helper to serialize a hydrated message JSON row from a DB row. */
export function readHydratedMessageRow(store: NodeHostStore, row: DbRow): JsonRecord | null {
  return readHydratedMessageJson(store, readString(row, "message_json"));
}
