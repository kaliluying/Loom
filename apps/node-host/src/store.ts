import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import {
  AlreadyExistsError,
  InvalidArgumentError,
  ResourceExhaustedError,
} from "./errors.js";
import {
  HostEventBus,
  type EventPushSubscription,
  type EventSubscriptionOptions,
} from "./event-ring.js";
import { canonicalJsonStringify, eventPayloadJsonStringify, parseStrictJson } from "./json.js";
import { assertPrivateNonSymlinkDirectory } from "./locks.js";
import { expandTilde, migrateDatabaseToV22, sweepOrphanedArtifacts } from "./migrations.js";
import { recoverPlanApprovals } from "./plan-state.js";
import { initializeFreshV22Schema, validateDatabaseSchema } from "./schema.js";

const MAX_IDEMPOTENCY_KEY_LENGTH = 256;
const MAX_PENDING_EVENTS = 512;
const EVENT_STREAM_BATCH = 128;
const MAX_CACHED_STATEMENTS = 256;

export type DbRow = Record<string, unknown>;

export type StoredHostEvent = {
  eventId: string;
  revision: number;
  type: string;
  sessionId: string;
  payloadJson: string;
  terminal: boolean;
};

const TERMINAL_EVENT_TYPES = new Set([
  "turn.completed",
  "turn.failed",
  "turn.interrupted",
  "turn.cancelled",
  "task.completed",
  "task.failed",
  "task.cancelled",
  "task.interrupted",
]);

function isTerminalEventType(eventType: string): boolean {
  return TERMINAL_EVENT_TYPES.has(eventType) || eventType.endsWith("succeeded");
}

export function readString(row: DbRow, key: string, fallback = ""): string {
  const value = row[key];
  return typeof value === "string" ? value : fallback;
}

export function readNullableString(row: DbRow, key: string): string | null {
  const value = row[key];
  return typeof value === "string" ? value : null;
}

export function readNumber(row: DbRow, key: string, fallback = 0): number {
  const value = row[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function readNullableNumber(row: DbRow, key: string): number | null {
  const value = row[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Owns SQLite v22 persistence, atomic transactions, idempotency records, and bounded event logs.
 */
export class NodeHostStore {
  readonly dbPath: string;
  readonly db: DatabaseSync;
  private readonly eventBus = new HostEventBus(MAX_PENDING_EVENTS);
  private readonly closeHooks = new Set<() => void | Promise<void>>();
  private readonly statementCache = new Map<string, StatementSync>();
  private pendingEvents: StoredHostEvent[] | null = null;
  private pendingRevision: number | null = null;
  private latestRevision = 0;
  private lastDataVersion = 0;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = resolve(dbPath);
    const db = new DatabaseSync(this.dbPath);
    let initialized = false;
    try {
      const check = validateDatabaseSchema(db);
      const artifactsDir = join(dirname(this.dbPath), `${basename(this.dbPath)}.artifacts`);
      assertPrivateNonSymlinkDirectory(artifactsDir);
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        PRAGMA synchronous = NORMAL;
        PRAGMA cache_size = -32000;
        PRAGMA temp_store = MEMORY;
        PRAGMA mmap_size = 268435456;
        PRAGMA busy_timeout = 5000;
      `);
      if (check.needsInit) {
        initializeFreshV22Schema(db);
      } else if (check.needsMigration) {
        migrateDatabaseToV22(db, check.version);
      }
      sweepOrphanedArtifacts(db, artifactsDir);
      this.db = db;
      this.recoverRunningTurns();
      recoverPlanApprovals(this);
      this.latestRevision = this.readMaxRevisionFromDb();
      this.lastDataVersion = this.readDataVersion();
      initialized = true;
    } finally {
      if (!initialized) {
        db.close();
      }
    }
  }

  nowMs(): number {
    return Date.now();
  }

  generateId(prefix: string): string {
    return `${prefix}_${randomUUID().replaceAll("-", "")}`;
  }

  canonicalProjectRoot(rawPath: string): string {
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.includes("\0")) {
      throw new InvalidArgumentError("invalid project root");
    }
    const expanded = expandTilde(trimmed);
    let resolved: string;
    try {
      resolved = realpathSync(expanded);
    } catch {
      throw new InvalidArgumentError("project root does not exist");
    }
    if (!statSync(resolved).isDirectory()) {
      throw new InvalidArgumentError("project root must be a directory");
    }
    return resolved;
  }

  subscribeSessionEvents(sessionId: string, listener: () => void): () => void {
    return this.eventBus.subscribeWake(sessionId, listener);
  }

  openEventSubscription(
    sessionId: string,
    options: EventSubscriptionOptions = {},
  ): EventPushSubscription {
    return this.eventBus.openSubscription(sessionId, options);
  }

  eventListenerCount(sessionId?: string): number {
    return this.eventBus.listenerCount(sessionId);
  }

  recentBufferedEvents(sessionId: string): StoredHostEvent[] {
    return this.eventBus.recentEvents(sessionId);
  }

  withImmediateTransaction<T>(fn: () => T): T {
    this.pendingEvents = [];
    this.pendingRevision = null;
    this.db.exec("BEGIN IMMEDIATE");
    let committed = false;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      committed = true;
      if (this.pendingRevision !== null && this.pendingRevision > this.latestRevision) {
        this.latestRevision = this.pendingRevision;
      }
      this.pendingRevision = null;
      const committedEvents = this.pendingEvents;
      this.pendingEvents = null;
      if (committedEvents.length > 0) {
        this.eventBus.publish(committedEvents);
      }
      return result;
    } finally {
      const orphanedEvents = this.pendingEvents;
      this.pendingEvents = null;
      this.pendingRevision = null;
      if (!committed && orphanedEvents) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Connection may already be outside an active transaction after an error.
        }
      }
    }
  }

  withReadTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure when transaction already ended.
      }
      throw error;
    }
  }

  private closeStatement(statement: StatementSync): void {
    const closable = statement as StatementSync & { close?: () => void };
    if (typeof closable.close !== "function") return;
    try {
      closable.close();
    } catch {
      // Ignore already-finalized statements during eviction or shutdown.
    }
  }

  private clearStatementCache(): void {
    for (const statement of this.statementCache.values()) {
      this.closeStatement(statement);
    }
    this.statementCache.clear();
  }

  /** Return a cached prepared statement using a bounded LRU cache. */
  prepareCached(sql: string): StatementSync {
    const cached = this.statementCache.get(sql);
    if (cached) {
      this.statementCache.delete(sql);
      this.statementCache.set(sql, cached);
      return cached;
    }
    const statement = this.db.prepare(sql);
    if (this.statementCache.size >= MAX_CACHED_STATEMENTS) {
      const oldestKey = this.statementCache.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = this.statementCache.get(oldestKey);
        this.statementCache.delete(oldestKey);
        if (evicted) {
          this.closeStatement(evicted);
        }
      }
    }
    this.statementCache.set(sql, statement);
    return statement;
  }

  queryOne(sql: string, ...params: SQLInputValue[]): DbRow | null {
    const row = this.prepareCached(sql).get(...params);
    return row ? (row as DbRow) : null;
  }

  queryAll(sql: string, ...params: SQLInputValue[]): DbRow[] {
    return this.prepareCached(sql).all(...params) as DbRow[];
  }

  commandRequestHash(idempotencyKey: string, request: Record<string, unknown>): string {
    if (idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
      throw new InvalidArgumentError("idempotency_key must not exceed 256 characters");
    }
    return createHash("sha256").update(canonicalJsonStringify(request), "utf8").digest("hex");
  }

  readIdempotentResult(
    idempotencyKey: string,
    requestHash: string,
    sessionId = "",
  ): DbRow | null {
    if (!idempotencyKey) return null;
    const previous = this.queryOne(
      "SELECT request_hash, result_json FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
      sessionId,
      idempotencyKey,
    );
    if (!previous) return null;
    if (readString(previous, "request_hash") !== requestHash) {
      throw new AlreadyExistsError("IDEMPOTENCY_CONFLICT");
    }
    const parsed = parseStrictJson(readString(previous, "result_json"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as DbRow;
  }

  writeIdempotentResult(
    idempotencyKey: string,
    requestHash: string,
    result: DbRow,
    sessionId = "",
  ): void {
    if (!idempotencyKey) return;
    this.prepareCached(
      "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES (?, ?, ?, ?)",
    ).run(sessionId, idempotencyKey, requestHash, JSON.stringify(result));
  }

  private readDataVersion(): number {
    const row = this.prepareCached("PRAGMA data_version").get() as DbRow | undefined;
    return row ? readNumber(row, "data_version", 0) : 0;
  }

  private readMaxRevisionFromDb(): number {
    const row = this.queryOne("SELECT COALESCE(MAX(revision), 0) AS value FROM events");
    return row ? readNumber(row, "value", 0) : 0;
  }

  /** Refresh the cached monotonic event revision from SQLite (used at snapshot/recovery boundaries). */
  syncRevisionFromDb(): number {
    const persisted = this.readMaxRevisionFromDb();
    if (persisted > this.latestRevision) {
      this.latestRevision = persisted;
    }
    this.lastDataVersion = this.readDataVersion();
    return this.latestRevision;
  }

  appendEvent(eventType: string, sessionId: string, payload: Record<string, unknown>): number {
    const eventId = this.generateId("evt");
    const payloadJson = eventPayloadJsonStringify(payload);
    const terminal = isTerminalEventType(eventType);
    const outcome = this.prepareCached(
      "INSERT INTO events(event_id, type, session_id, payload_json, terminal) VALUES (?, ?, ?, ?, ?)",
    ).run(eventId, eventType, sessionId, payloadJson, terminal ? 1 : 0);
    const revision = Number(outcome.lastInsertRowid);
    const storedEvent: StoredHostEvent = {
      eventId,
      revision,
      type: eventType,
      sessionId,
      payloadJson,
      terminal,
    };
    if (this.pendingEvents) {
      this.pendingEvents.push(storedEvent);
      if (this.pendingRevision === null || revision > this.pendingRevision) {
        this.pendingRevision = revision;
      }
    } else {
      if (revision > this.latestRevision) {
        this.latestRevision = revision;
      }
      this.eventBus.publish([storedEvent]);
    }
    return revision;
  }

  currentRevision(): number {
    return this.latestRevision;
  }

  readEventsAfter(
    sessionId: string,
    afterRevision: number,
    ensureSessionExists: (id: string) => void,
  ): StoredHostEvent[] {
    ensureSessionExists(sessionId);
    if (!Number.isInteger(afterRevision) || afterRevision < 0) {
      throw new InvalidArgumentError("event revision is outside the available history");
    }
    const dataVersion = this.readDataVersion();
    if (dataVersion !== this.lastDataVersion) {
      this.syncRevisionFromDb();
    }
    const current = this.latestRevision;
    if (afterRevision > current) {
      throw new InvalidArgumentError("event revision is outside the available history");
    }
    if (afterRevision === current) {
      return [];
    }
    const overflowRow = this.queryOne(
      "SELECT revision FROM events WHERE session_id = ? AND revision > ? ORDER BY revision LIMIT 1 OFFSET ?",
      sessionId,
      afterRevision,
      MAX_PENDING_EVENTS,
    );
    if (overflowRow) {
      throw new ResourceExhaustedError("subscription fell behind; recover with GetSnapshot pagination");
    }
    const rows = this.queryAll(
      "SELECT event_id, revision, type, session_id, payload_json, terminal FROM events WHERE session_id = ? AND revision > ? ORDER BY revision ASC LIMIT ?",
      sessionId,
      afterRevision,
      EVENT_STREAM_BATCH,
    );
    return rows.map((row) => ({
      eventId: readString(row, "event_id"),
      revision: readNumber(row, "revision"),
      type: readString(row, "type"),
      sessionId: readString(row, "session_id"),
      payloadJson: readString(row, "payload_json"),
      terminal: readNumber(row, "terminal") !== 0,
    }));
  }

  private recoverRunningTurns(): void {
    this.withImmediateTransaction(() => {
      const activeTurns = this.queryAll(
        "SELECT id, session_id, task_id, runtime_generation FROM turns WHERE status IN ('running', 'cancellation_requested') ORDER BY created_at_ms ASC",
      );
      const now = this.nowMs();
      for (const turn of activeTurns) {
        const turnId = readString(turn, "id");
        const sessionId = readString(turn, "session_id");
        const taskId = readNullableString(turn, "task_id");
        const generation = readNumber(turn, "runtime_generation");

        this.db
          .prepare(
            "UPDATE turns SET status = 'interrupted', error_code = 'host_restart', updated_at_ms = ? WHERE id = ?",
          )
          .run(now, turnId);

        const activeTasks = this.queryAll(
          "SELECT id, parent_tool_call_id, runtime_generation FROM tasks WHERE turn_id = ? AND status IN ('running', 'cancellation_requested') ORDER BY rowid ASC",
          turnId,
        );
        for (const task of activeTasks) {
          const id = readString(task, "id");
          this.db
            .prepare("UPDATE tasks SET status = 'interrupted', error_code = 'host_restart' WHERE id = ?")
            .run(id);
          this.appendEvent("task.interrupted", sessionId, {
            taskId: id,
            turnId,
            parentToolCallId: readString(task, "parent_tool_call_id"),
            status: "interrupted",
            runtimeGeneration: readNumber(task, "runtime_generation"),
          });
        }

        const payload: Record<string, unknown> = {
          turnId,
          status: "interrupted",
          reason: "host_restart",
          runtimeGeneration: generation,
        };
        if (taskId) {
          payload.taskId = taskId;
        }
        this.appendEvent("turn.interrupted", sessionId, payload);
      }

      this.db.prepare("UPDATE session_collaboration_messages SET status = 'interrupted', error = 'Execution interrupted by application restart', updated_at = ? WHERE status = 'running' OR (status = 'queued' AND NOT EXISTS (SELECT 1 FROM turn_queue q WHERE q.session_message_id = session_collaboration_messages.id))").run(now);
    });
  }

  isClosed(): boolean {
    return this.closed;
  }

  registerCloseHook(hook: () => void | Promise<void>): () => void {
    this.closeHooks.add(hook);
    return () => {
      this.closeHooks.delete(hook);
    };
  }

  async closeAsync(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const errors: unknown[] = [];
    for (const hook of [...this.closeHooks]) {
      try {
        await hook();
      } catch (error) {
        errors.push(error);
      }
    }
    this.closeHooks.clear();
    this.eventBus.clear();
    this.clearStatementCache();
    this.db.close();
    if (errors.length > 0) throw errors[0];
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const hook of [...this.closeHooks]) {
      try {
        void hook();
      } catch {
        // Ignore cleanup errors during legacy synchronous shutdown.
      }
    }
    this.closeHooks.clear();
    this.eventBus.clear();
    this.clearStatementCache();
    this.db.close();
  }
}
