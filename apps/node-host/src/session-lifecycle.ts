import { lstatSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { buildFtsTrigramQuery, hydrateMessageCas } from "./cas.js";
import { FailedPreconditionError, InvalidArgumentError } from "./errors.js";
import { extractRawSearchText } from "./migrations.js";
import { isRegularNonSymlinkDir } from "./path-safety.js";
import {
  isPlainRecord,
  msToIsoString,
  readBooleanField,
  readNumberField,
  readOwnField,
  readStringField,
} from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { type ProtoSession, readSessionRow, rowToProtoSession } from "./sessions.js";
import { type DbRow, type NodeHostStore, readNumber, readString } from "./store.js";
import { readWorktreeRow } from "./worktree-git.js";
import { cleanupDeletedSessionWorktree } from "./worktrees.js";
import { clearWorkspaceEditRegisters } from "./workspace-mutations.js";
import { withStoppedSessionBackgroundTasks } from "./background-tasks.js";
import { disposeSessionShellWorkers } from "./shell-worker-pool.js";

const DEFAULT_SEARCH_LIMIT = 30;
const MAX_SEARCH_LIMIT = 500;
const MAX_SEARCH_QUERY_LENGTH = 500;
const SNIPPET_BUDGET = 180;
const SNIPPET_LEAD_CONTEXT = Math.floor(SNIPPET_BUDGET / 3);
const MAX_SEARCH_MATCHES_PER_SESSION = 2;

export type DeleteSessionMode = "trash" | "permanent";
export type DeleteSessionResult = { ok: boolean; sessionId: string; mode: string };
export type SessionMessageMatch = { messageId: string; role: string; createdAt: string; snippet: string };
export type SessionSearchHit = {
  session: ProtoSession;
  projectName: string;
  metadataMatch: boolean;
  messageCount: number;
  matches: SessionMessageMatch[];
};
export type SearchSessionsResult = { hits: SessionSearchHit[]; nextOffset: number; hasMore: boolean };

function assertNoActiveTurn(store: NodeHostStore, sessionId: string, message: string): void {
  const activeTurn = store.queryOne(
    "SELECT id FROM turns WHERE session_id = ? AND status IN ('running', 'cancellation_requested') LIMIT 1",
    sessionId,
  );
  if (activeTurn) throw new FailedPreconditionError(message);
}

function buildSearchMatch(
  message: Record<string, unknown>,
  query: string,
  qLower: string,
): SessionMessageMatch | null {
  const text = extractRawSearchText(message);
  const pos = text.toLowerCase().indexOf(qLower);
  if (pos < 0) return null;

  const chars = Array.from(text);
  const cpPos = Array.from(text.slice(0, pos)).length;
  const cpQueryLen = Array.from(query).length;
  const start = Math.max(0, cpPos - SNIPPET_LEAD_CONTEXT);
  const end = Math.min(chars.length, Math.max(start + SNIPPET_BUDGET, cpPos + cpQueryLen));
  const rawId = readOwnField(message, "id");
  const rawRole = readOwnField(message, "role");
  const rawCreatedAt = readOwnField(message, "createdAt");
  return {
    messageId: typeof rawId === "string" ? rawId : rawId == null ? "" : String(rawId),
    role: typeof rawRole === "string" ? rawRole : "",
    createdAt: typeof rawCreatedAt === "string" ? rawCreatedAt : "",
    snippet: `${start > 0 ? "…" : ""}${chars.slice(start, end).join("")}${end < chars.length ? "…" : ""}`,
  };
}

function collectSafeArtifactFile(directory: string, artifactId: string, out: string[]): void {
  const candidate = join(directory, artifactId);
  try {
    const info = lstatSync(candidate);
    if (!info.isSymbolicLink() && info.isFile()) out.push(candidate);
  } catch {
    // Ignore files missing or removed concurrently before cleanup.
  }
}

function detachSessionArtifacts(store: NodeHostStore, sessionId: string): string[] {
  const rows = store.queryAll("SELECT id FROM artifacts WHERE session_id = ?", sessionId);
  const dbDir = dirname(store.dbPath);
  const primaryDir = join(dbDir, `${basename(store.dbPath)}.artifacts`);
  const legacyDir = join(dbDir, "artifacts");
  const safePrimaryDir = isRegularNonSymlinkDir(primaryDir);
  const safeLegacyDir = legacyDir !== primaryDir && isRegularNonSymlinkDir(legacyDir);
  const paths: string[] = [];

  for (const row of rows) {
    const artifactId = readString(row, "id");
    if (
      !artifactId ||
      artifactId === "." ||
      artifactId === ".." ||
      artifactId.includes("\0") ||
      artifactId.includes("/") ||
      artifactId.includes("\\")
    ) {
      continue;
    }
    if (safePrimaryDir) collectSafeArtifactFile(primaryDir, artifactId, paths);
    if (safeLegacyDir) collectSafeArtifactFile(legacyDir, artifactId, paths);
  }

  store.db.prepare("DELETE FROM artifacts WHERE session_id = ?").run(sessionId);
  return paths;
}

const PERMANENT_DELETE_SQL = [
  "DELETE FROM tasks WHERE session_id = ?",
  "DELETE FROM turn_messages WHERE turn_id IN (SELECT id FROM turns WHERE session_id = ?)",
  "DELETE FROM turn_usage WHERE turn_id IN (SELECT id FROM turns WHERE session_id = ?)",
  "DELETE FROM turn_notifications WHERE turn_id IN (SELECT id FROM turns WHERE session_id = ?)",
  "DELETE FROM session_compactions WHERE session_id = ?",
  "DELETE FROM turns WHERE session_id = ?",
  "DELETE FROM capability_grants WHERE session_id = ?",
  "DELETE FROM idempotency WHERE session_id = ?",
  "DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?",
  "DELETE FROM sessions WHERE id = ?",
] as const;

function deleteSessionDependents(store: NodeHostStore, sessionId: string): string[] {
  const artifactPaths = detachSessionArtifacts(store, sessionId);
  for (const sql of PERMANENT_DELETE_SQL) {
    store.db.prepare(sql).run(sessionId);
  }
  return artifactPaths;
}

function transitionSessionStatus(
  store: NodeHostStore,
  input: { sessionId: string; idempotencyKey?: string },
  spec: {
    operation: "ArchiveSession" | "RestoreSession";
    includeDeleted: boolean;
    sql: string;
    eventType: string;
    archived: boolean;
  },
): ProtoSession {
  const idempotencyKey = input.idempotencyKey ?? "";
  const requestHash = store.commandRequestHash(idempotencyKey, {
    operation: spec.operation,
    sessionId: input.sessionId,
  });
  const row = store.withImmediateTransaction(() => {
    const previous = store.readIdempotentResult(idempotencyKey, requestHash, input.sessionId);
    if (previous) return previous;

    readSessionRow(store, input.sessionId, spec.includeDeleted);
    store.db.prepare(spec.sql).run(store.nowMs(), input.sessionId);
    store.appendEvent(spec.eventType, input.sessionId, {
      sessionId: input.sessionId,
      archived: spec.archived,
    });
    const updated = readSessionRow(store, input.sessionId);
    store.writeIdempotentResult(idempotencyKey, requestHash, updated, input.sessionId);
    return updated;
  });
  if (spec.operation === "ArchiveSession") {
    void disposeSessionShellWorkers(store, input.sessionId);
  }
  return rowToProtoSession(row);
}

/** Archive an active session, recording `session.archived` with idempotent replay support. */
export function archiveSession(
  store: NodeHostStore,
  input: { sessionId: string; idempotencyKey?: string },
): ProtoSession {
  return transitionSessionStatus(store, input, {
    operation: "ArchiveSession",
    includeDeleted: false,
    sql: "UPDATE sessions SET status = 'archived', updated_at_ms = ? WHERE id = ?",
    eventType: "session.archived",
    archived: true,
  });
}

/** Restore an archived or soft-deleted session back to `active` status. */
export function restoreSession(
  store: NodeHostStore,
  input: { sessionId: string; idempotencyKey?: string },
): ProtoSession {
  return transitionSessionStatus(store, input, {
    operation: "RestoreSession",
    includeDeleted: true,
    sql: "UPDATE sessions SET status = 'active', deleted_at_ms = NULL, updated_at_ms = ? WHERE id = ?",
    eventType: "session.restored",
    archived: false,
  });
}

/**
 * Soft-delete (`trash`) or permanently purge (`permanent`) a session when no turn is active.
 * Artifact files on disk are unlinked only after the SQLite transaction commits.
 */
export async function deleteSession(
  store: NodeHostStore,
  input: { sessionId: string; mode?: string; idempotencyKey?: string },
): Promise<DeleteSessionResult> {
  const mode = input.mode || "trash";
  if (mode !== "trash" && mode !== "permanent") {
    throw new InvalidArgumentError(`Invalid deletion mode: ${mode}`);
  }
  const idempotencyKey = input.idempotencyKey ?? "";
  const requestHash = store.commandRequestHash(idempotencyKey, {
    operation: "DeleteSession",
    sessionId: input.sessionId,
    mode,
  });

  const previous = store.readIdempotentResult(idempotencyKey, requestHash, input.sessionId);
  if (previous) return { ok: Boolean(previous.ok), sessionId: readString(previous, "sessionId"), mode: readString(previous, "mode") };
  readSessionRow(store, input.sessionId, true);
  assertNoActiveTurn(store, input.sessionId, "Cannot delete session with active turn");
  await disposeSessionShellWorkers(store, input.sessionId);

  return withStoppedSessionBackgroundTasks(store, input.sessionId, () => {
  const { artifactPaths, worktreeRow, projectRoot, outcome } = store.withImmediateTransaction(() => {
    const previous = store.readIdempotentResult(idempotencyKey, requestHash, input.sessionId);
    if (previous) {
      return {
        artifactPaths: [] as string[],
        worktreeRow: null as DbRow | null,
        projectRoot: "",
        outcome: {
          ok: Boolean(previous.ok),
          sessionId: readString(previous, "sessionId"),
          mode: readString(previous, "mode"),
        },
      };
    }

    const sessionRow = readSessionRow(store, input.sessionId, true);
    assertNoActiveTurn(store, input.sessionId, "Cannot delete session with active turn");
    const worktree = readWorktreeRow(store, input.sessionId);
    const root = readString(sessionRow, "project_root");

    let unlinks: string[] = [];
    if (mode === "trash") {
      const now = store.nowMs();
      store.db
        .prepare("UPDATE turns SET status = 'cancelled' WHERE session_id = ? AND status = 'queued'")
        .run(input.sessionId);
      store.db
        .prepare("UPDATE capability_grants SET revoked = 1 WHERE session_id = ? AND revoked = 0")
        .run(input.sessionId);
      store.db
        .prepare(
          "UPDATE sessions SET status = 'soft_deleted', deleted_at_ms = ?, updated_at_ms = ? WHERE id = ?",
        )
        .run(now, now, input.sessionId);
      store.db
        .prepare("DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?")
        .run(input.sessionId);
      store.appendEvent("session.deleted", input.sessionId, {
        sessionId: input.sessionId,
        mode: "trash",
      });
    } else {
      unlinks = deleteSessionDependents(store, input.sessionId);
      store.appendEvent("session.deleted", input.sessionId, {
        sessionId: input.sessionId,
        mode: "permanent",
      });
    }

    const result: DeleteSessionResult = { ok: true, sessionId: input.sessionId, mode };
    const resultRow: DbRow = { ok: result.ok, sessionId: result.sessionId, mode: result.mode };
    store.writeIdempotentResult(idempotencyKey, requestHash, resultRow, input.sessionId);
    return { artifactPaths: unlinks, worktreeRow: worktree, projectRoot: root, outcome: result };
  });
  if (mode === "permanent") clearWorkspaceEditRegisters(input.sessionId);

  cleanupDeletedSessionWorktree(store, input.sessionId, worktreeRow, projectRoot);
  for (const filePath of artifactPaths) {
    try {
      const info = lstatSync(filePath);
      if (!info.isSymbolicLink() && info.isFile()) unlinkSync(filePath);
    } catch {
      // Deletion is committed; ignore filesystem cleanup errors just like legacy Host.
    }
  }
  return outcome;
  });
}

/** Move an idle session to a canonicalized `projectRoot`, revoking active capability grants. */
export function moveSessionProject(
  store: NodeHostStore,
  input: { sessionId: string; projectRoot: string; idempotencyKey?: string },
): ProtoSession {
  const canonicalRoot = store.canonicalProjectRoot(input.projectRoot);
  const idempotencyKey = input.idempotencyKey ?? "";
  const requestHash = store.commandRequestHash(idempotencyKey, {
    operation: "MoveSessionProject",
    sessionId: input.sessionId,
    projectRoot: canonicalRoot,
  });

  const row = store.withImmediateTransaction(() => {
    const previous = store.readIdempotentResult(idempotencyKey, requestHash, input.sessionId);
    if (previous) return previous;

    const current = readSessionRow(store, input.sessionId);
    assertNoActiveTurn(store, input.sessionId, "Cannot move a running session");
    store.db
      .prepare("UPDATE capability_grants SET revoked = 1 WHERE session_id = ? AND revoked = 0")
      .run(input.sessionId);
    store.db
      .prepare("UPDATE sessions SET project_root = ?, updated_at_ms = ? WHERE id = ?")
      .run(canonicalRoot, store.nowMs(), input.sessionId);
    store.appendEvent("session.moved", input.sessionId, {
      sessionId: input.sessionId,
      oldProjectRoot: readString(current, "project_root"),
      newProjectRoot: canonicalRoot,
    });
    const updated = readSessionRow(store, input.sessionId);
    store.writeIdempotentResult(idempotencyKey, requestHash, updated, input.sessionId);
    return updated;
  });

  void disposeSessionShellWorkers(store, input.sessionId);
  return rowToProtoSession(row);
}

function collectSearchMatches(
  store: NodeHostStore,
  sessionFilter: string,
  filterParams: string[],
  query: string,
  qLower: string,
): { matchCounts: Map<string, number>; matchSnippets: Map<string, SessionMessageMatch[]> } {
  const matchCounts = new Map<string, number>();
  const matchSnippets = new Map<string, SessionMessageMatch[]>();
  const ftsQuery = buildFtsTrigramQuery(qLower);
  const matchRows = ftsQuery !== null
    ? store.queryAll(
        `SELECT session_id, total, message_json FROM (
           SELECT t.session_id AS session_id,
                  COUNT(*) OVER (PARTITION BY t.session_id) AS total,
                  tm.message_json AS message_json,
                  ROW_NUMBER() OVER (PARTITION BY t.session_id ORDER BY t.created_at_ms ASC, t.rowid ASC, tm.sequence ASC) AS rank
           FROM turn_messages tm
           JOIN turns t ON t.id = tm.turn_id
           JOIN sessions s ON s.id = t.session_id
           WHERE ${sessionFilter}
             AND (
               tm.rowid IN (SELECT rowid FROM turn_messages_fts WHERE turn_messages_fts MATCH ?)
               OR (tm.search_text IS NULL AND instr(lower(tm.message_json), ?) > 0)
             )
         ) WHERE rank <= ?
         ORDER BY session_id ASC, rank ASC`,
        ...filterParams,
        ftsQuery,
        qLower,
        MAX_SEARCH_MATCHES_PER_SESSION,
      )
    : store.queryAll(
        `SELECT session_id, total, message_json FROM (
           SELECT t.session_id AS session_id,
                  COUNT(*) OVER (PARTITION BY t.session_id) AS total,
                  tm.message_json AS message_json,
                  ROW_NUMBER() OVER (PARTITION BY t.session_id ORDER BY t.created_at_ms ASC, t.rowid ASC, tm.sequence ASC) AS rank
           FROM turn_messages tm
           JOIN turns t ON t.id = tm.turn_id
           JOIN sessions s ON s.id = t.session_id
           WHERE ${sessionFilter}
             AND (
               (tm.search_text IS NOT NULL AND tm.search_text != '' AND instr(tm.search_text, ?) > 0)
               OR (instr(lower(tm.message_json), ?) > 0)
             )
         ) WHERE rank <= ?
         ORDER BY session_id ASC, rank ASC`,
        ...filterParams,
        qLower,
        qLower,
        MAX_SEARCH_MATCHES_PER_SESSION,
      );

  for (const row of matchRows) {
    const sid = readString(row, "session_id");
    matchCounts.set(sid, readNumber(row, "total", 0));
    let parsed: unknown;
    try {
      parsed = JSON.parse(readString(row, "message_json"));
    } catch {
      continue;
    }
    if (!isPlainRecord(parsed)) continue;
    const match = buildSearchMatch(hydrateMessageCas(store, parsed), query, qLower);
    if (!match) continue;
    const list = matchSnippets.get(sid);
    if (list) list.push(match);
    else matchSnippets.set(sid, [match]);
  }
  return { matchCounts, matchSnippets };
}

/** Search active (and optionally archived) sessions across titles, project names, and message text. */
export function searchSessions(
  store: NodeHostStore,
  input: {
    query: string;
    offset?: number;
    limit?: number;
    includeArchived?: boolean;
    projectRoot?: string;
  },
): SearchSessionsResult {
  const query = input.query.trim();
  if (query.length > MAX_SEARCH_QUERY_LENGTH) {
    throw new InvalidArgumentError("query exceeds 500 characters");
  }
  if (!query) return { hits: [], nextOffset: 0, hasMore: false };

  const offset = Math.max(0, Math.trunc(input.offset ?? 0));
  const rawLimit =
    input.limit === undefined ? DEFAULT_SEARCH_LIMIT : Math.trunc(input.limit) || DEFAULT_SEARCH_LIMIT;
  const limit = Math.max(1, Math.min(rawLimit, MAX_SEARCH_LIMIT));
  const includeArchived = input.includeArchived ?? true;
  const trimmedRoot = (input.projectRoot ?? "").trim();
  const canonicalRoot = trimmedRoot ? store.canonicalProjectRoot(trimmedRoot) : "";
  const qLower = query.toLowerCase();

  return store.withReadTransaction(() => {
    const filterClauses = [
      "s.status != 'soft_deleted'",
      "(s.deleted_at_ms IS NULL OR s.deleted_at_ms = 0)",
    ];
    if (!includeArchived) filterClauses.push("s.status != 'archived'");
    const filterParams: string[] = [];
    if (canonicalRoot) {
      filterClauses.push("s.project_root = ?");
      filterParams.push(canonicalRoot);
    }
    const sessionFilter = filterClauses.join(" AND ");

    const candidateSessions = store.queryAll(
      `SELECT s.*, EXISTS (SELECT 1 FROM task_runs r WHERE r.session_id = s.id) AS scheduled_run
       FROM sessions s WHERE ${sessionFilter}
       ORDER BY s.updated_at_ms DESC, s.created_at_ms DESC, s.id ASC`,
      ...filterParams,
    );
    if (candidateSessions.length === 0) return { hits: [], nextOffset: 0, hasMore: false };

    const { matchCounts, matchSnippets } = collectSearchMatches(
      store,
      sessionFilter,
      filterParams,
      query,
      qLower,
    );

    const hits: SessionSearchHit[] = [];
    for (const sessionRow of candidateSessions) {
      const sid = readString(sessionRow, "id");
      const title = readString(sessionRow, "title");
      const projectRoot = readString(sessionRow, "project_root");
      const projectName = projectRoot ? basename(projectRoot) || projectRoot : "";
      const metadataMatch =
        title.toLowerCase().includes(qLower) || projectName.toLowerCase().includes(qLower);
      const messageCount = matchCounts.get(sid) ?? 0;
      const fallbackCreatedAt = msToIsoString(readNumber(sessionRow, "created_at_ms"));
      const matches = (matchSnippets.get(sid) ?? [])
        .slice(0, MAX_SEARCH_MATCHES_PER_SESSION)
        .map((match) => ({ ...match, createdAt: match.createdAt || fallbackCreatedAt }));

      if (metadataMatch || messageCount > 0) {
        hits.push({
          session: rowToProtoSession(sessionRow),
          projectName,
          metadataMatch,
          messageCount,
          matches,
        });
      }
    }

    const pagedHits = hits.slice(offset, offset + limit);
    const hasMore = offset + limit < hits.length;
    return { hits: pagedHits, nextOffset: hasMore ? offset + limit : 0, hasMore };
  });
}

/** Register session archive, restore, delete, move, and search RPCs on `HostControlRegistry`. */
export const registerSessionLifecycleModule: HostControlModule = (registry, context) => {
  registry.registerUnary("ArchiveSession", async (request) => {
    const sessionId = readStringField(request, "sessionId");
    const result = archiveSession(context.store, {
      sessionId,
      idempotencyKey: readStringField(request, "idempotencyKey"),
    });
    await disposeSessionShellWorkers(context.store, sessionId);
    return result;
  });

  registry.registerUnary("RestoreSession", (request) =>
    restoreSession(context.store, {
      sessionId: readStringField(request, "sessionId"),
      idempotencyKey: readStringField(request, "idempotencyKey"),
    }),
  );

  registry.registerUnary("DeleteSession", (request) =>
    deleteSession(context.store, {
      sessionId: readStringField(request, "sessionId"),
      mode: readStringField(request, "mode") || "trash",
      idempotencyKey: readStringField(request, "idempotencyKey"),
    }),
  );

  registry.registerUnary("MoveSessionProject", async (request) => {
    const sessionId = readStringField(request, "sessionId");
    const result = moveSessionProject(context.store, {
      sessionId,
      projectRoot: readStringField(request, "projectRoot"),
      idempotencyKey: readStringField(request, "idempotencyKey"),
    });
    await disposeSessionShellWorkers(context.store, sessionId);
    return result;
  });

  registry.registerUnary("SearchSessions", (request) =>
    searchSessions(context.store, {
      query: readStringField(request, "query"),
      offset: readNumberField(request, "offset", 0),
      limit: readNumberField(request, "limit", 0) || DEFAULT_SEARCH_LIMIT,
      includeArchived: readBooleanField(request, "includeArchived", false),
    }),
  );
};
