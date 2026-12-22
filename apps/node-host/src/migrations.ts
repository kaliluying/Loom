import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readlinkSync, realpathSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parseStrictJson } from "./json.js";
import { SCHEMA_VERSION, V22_INDEXES_SQL, V22_TABLES_SQL } from "./schema.js";

const DEFAULT_MEMORY_JSON = '{"content": "", "entries": [], "updatedAt": 0}';
const ARTIFACT_ID_PATTERN = /^artifact_[0-9a-f]{32}$/;
const PARTIAL_ARTIFACT_PATTERN = /^\.partial-[0-9a-f]{32}$/;
const MAX_SYMLINK_DEPTH = 40;

/** Expand leading `~` or `~/` home prefixes consistently across Host path operations. */
export function expandTilde(rawPath: string): string {
  if (rawPath === "~") return homedir();
  if (rawPath.startsWith("~/")) return join(homedir(), rawPath.slice(2));
  return rawPath;
}

/**
 * Resolve `rawPath` matching Python's `Path(raw).expanduser().resolve(strict=False)`:
 * walk segment by segment, dereferencing real and dangling symlinks before `..` collapse.
 */
export function resolvePathStrictFalse(rawPath: string): string {
  if (!rawPath || rawPath.includes("\0")) {
    throw new Error("project group root must be a non-empty path");
  }
  const expanded = expandTilde(rawPath);
  const resolved: string[] = expanded.startsWith("/")
    ? []
    : realpathSync(process.cwd()).split("/").filter(Boolean);
  const remaining = expanded.split("/").filter(Boolean);
  let linkResolutions = 0;

  while (remaining.length > 0) {
    const part = remaining.shift();
    if (!part || part === ".") continue;
    if (part === "..") {
      resolved.pop();
      continue;
    }

    const candidate = `/${[...resolved, part].join("/")}`;
    let info: ReturnType<typeof lstatSync> | null = null;
    try {
      info = lstatSync(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw error;
      }
    }

    if (info?.isSymbolicLink()) {
      linkResolutions += 1;
      if (linkResolutions > MAX_SYMLINK_DEPTH) {
        throw new Error(`ELOOP: too many levels of symbolic links while resolving ${rawPath}`);
      }
      const target = readlinkSync(candidate);
      if (target.startsWith("/")) {
        resolved.length = 0;
      }
      remaining.unshift(...target.split("/").filter(Boolean));
      continue;
    }

    resolved.push(part);
  }

  return `/${resolved.join("/")}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Extract searchable un-lowercased text from a message payload matching `HostStore._raw_search_text`. */
export function extractRawSearchText(message: Record<string, unknown>): string {
  const content = Object.getOwnPropertyDescriptor(message, "content")?.value;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (!isPlainRecord(part)) continue;
      if (!Object.prototype.hasOwnProperty.call(part, "text")) continue;
      const textVal = Object.getOwnPropertyDescriptor(part, "text")?.value;
      parts.push(typeof textVal === "string" ? textVal : String(textVal ?? ""));
    }
    return parts.join(" ");
  }
  return "";
}

/** Compute lowercased searchable message text matching `HostStore._search_text`. */
export function computeMessageSearchText(message: Record<string, unknown>): string {
  return extractRawSearchText(message).toLowerCase();
}

function listTableColumns(db: DatabaseSync, tableName: string): Set<string> {
  const cols = new Set<string>();
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const name = Object.getOwnPropertyDescriptor(row, "name")?.value;
    if (typeof name === "string") cols.add(name);
  }
  return cols;
}

function ensureColumn(
  db: DatabaseSync,
  tableName: string,
  columnName: string,
  columnDefinition: string,
): boolean {
  const cols = listTableColumns(db, tableName);
  if (cols.has(columnName)) return false;
  db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDefinition}`);
  return true;
}

function readRowField(row: unknown, key: string): unknown {
  if (!row || typeof row !== "object") return undefined;
  return Object.getOwnPropertyDescriptor(row, key)?.value;
}

function backfillTurnMessageMetadata(
  db: DatabaseSync,
  missingSearchText: boolean,
  missingMessageId: boolean,
): void {
  if (!missingSearchText && !missingMessageId) return;

  const rows = db
    .prepare("SELECT rowid, message_json, search_text, message_id FROM turn_messages")
    .all();
  const updateStmt = db.prepare(
    "UPDATE turn_messages SET search_text = ?, message_id = ? WHERE rowid = ?",
  );

  for (const row of rows) {
    const rawJson = readRowField(row, "message_json");
    if (typeof rawJson !== "string") continue;

    let parsed: unknown;
    try {
      parsed = parseStrictJson(rawJson);
    } catch {
      continue;
    }
    if (!isPlainRecord(parsed)) continue;

    const rowid = readRowField(row, "rowid");
    const existingSearch = readRowField(row, "search_text");
    const existingMsgId = readRowField(row, "message_id");

    const nextSearch = missingSearchText
      ? computeMessageSearchText(parsed)
      : typeof existingSearch === "string"
        ? existingSearch
        : null;

    const rawMsgId = Object.getOwnPropertyDescriptor(parsed, "id")?.value;
    const nextMsgId =
      missingMessageId && typeof rawMsgId === "string"
        ? rawMsgId
        : typeof existingMsgId === "string"
          ? existingMsgId
          : null;

    if (typeof rowid === "number" || typeof rowid === "bigint") {
      updateStmt.run(nextSearch, nextMsgId, rowid);
    }
  }
}

function migrateV1ProjectGroups(db: DatabaseSync): void {
  const rows = db
    .prepare(
      "SELECT project_root, MIN(created_at_ms) AS created_at, MAX(updated_at_ms) AS updated_at FROM sessions GROUP BY project_root",
    )
    .all();

  const insertGroup = db.prepare(
    "INSERT OR IGNORE INTO project_groups(id, name, primary_path, created_at_ms, updated_at_ms, last_opened_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const insertRoot = db.prepare(
    "INSERT OR IGNORE INTO project_group_roots(group_id, path, name, position) VALUES (?, ?, ?, 0)",
  );
  const insertSettings = db.prepare(
    "INSERT OR IGNORE INTO project_group_settings(group_id, memory_json, instructions, updated_at_ms) VALUES (?, ?, '', 0)",
  );

  for (const row of rows) {
    const rawRoot = readRowField(row, "project_root");
    if (typeof rawRoot !== "string") continue;
    if (!rawRoot) continue;
    const resolvedPath = resolvePathStrictFalse(rawRoot);
    const displayName = basename(resolvedPath) || resolvedPath;
    const groupId = `group_${createHash("sha256").update(resolvedPath, "utf8").digest("hex").slice(0, 32)}`;
    const createdAt = Number(readRowField(row, "created_at") ?? 0);
    const updatedAt = Number(readRowField(row, "updated_at") ?? createdAt);

    insertGroup.run(groupId, displayName, resolvedPath, createdAt, updatedAt, updatedAt);
    insertRoot.run(groupId, resolvedPath, displayName);
    insertSettings.run(groupId, DEFAULT_MEMORY_JSON);
  }
}

/**
 * Upgrade a validated pre-v22 database in place to SQLite v22 inside one transaction.
 * Mirrors the prior Local Host schema while dropping retired migration tables.
 */
export function migrateDatabaseToV22(db: DatabaseSync, fromVersion: number): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(V22_TABLES_SQL);

    ensureColumn(db, "turns", "task_id", "TEXT");

    const addedSearchText = ensureColumn(db, "turn_messages", "search_text", "TEXT");
    const addedMessageId = ensureColumn(db, "turn_messages", "message_id", "TEXT");
    backfillTurnMessageMetadata(db, addedSearchText, addedMessageId);

    ensureColumn(db, "providers", "owner_plugin_id", "TEXT");
    if (listTableColumns(db, "providers").has("default_model_id")) {
      db.exec("ALTER TABLE providers DROP COLUMN default_model_id");
    }
    ensureColumn(db, "turn_notifications", "read_at", "INTEGER");

    if (fromVersion === 1 || fromVersion === 2) {
      migrateV1ProjectGroups(db);
    }

    ensureColumn(db, "workspace_snapshots", "seen_lines_json", "TEXT");
    ensureColumn(db, "sessions", "deleted_at_ms", "INTEGER DEFAULT NULL");
    ensureColumn(db, "sessions", "mode", "TEXT NOT NULL DEFAULT 'agent'");
    ensureColumn(db, "sessions", "permission_mode", "TEXT NOT NULL DEFAULT 'inherit'");

    db.exec(V22_INDEXES_SQL);
    db.exec("DROP TABLE IF EXISTS host_migrations");
    db.exec("DROP TABLE IF EXISTS migration_checkpoints");
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors if SQLite already rolled back the failed transaction.
    }
    throw error;
  }
}

/**
 * Remove incomplete `.partial-*` and unreferenced `artifact_*` regular files left in
 * `<db>.artifacts` after a crash, leaving unrelated files and symlinks untouched.
 */
export function sweepOrphanedArtifacts(db: DatabaseSync, artifactsDir: string): void {
  const dirInfo = lstatSync(artifactsDir);
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error(`Private directory cannot be a symlink or non-directory: ${artifactsDir}`);
  }
  let knownIds: Set<string> | null = null;
  for (const name of readdirSync(artifactsDir)) {
    const isPartial = PARTIAL_ARTIFACT_PATTERN.test(name);
    const isArtifact = ARTIFACT_ID_PATTERN.test(name);
    if (!isPartial && !isArtifact) continue;

    if (isArtifact && knownIds === null) {
      knownIds = new Set<string>();
      for (const row of db.prepare("SELECT id FROM artifacts").all()) {
        const id = readRowField(row, "id");
        if (typeof id === "string") knownIds.add(id);
      }
    }

    const orphan = isArtifact && knownIds !== null && !knownIds.has(name);
    if (!isPartial && !orphan) continue;

    const fullPath = join(artifactsDir, name);
    const info = lstatSync(fullPath);
    if (!info.isSymbolicLink() && info.isFile()) {
      unlinkSync(fullPath);
    }
  }
}
