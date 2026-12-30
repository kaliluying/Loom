import { hydrateMessageCas } from "./cas.js";
import { InvalidArgumentError, NotFoundError } from "./errors.js";
import { parseStrictJson } from "./json.js";
import { projectSessionWindow, querySessionTranscriptWindow } from "./session-window.js";
import {
  readNullableNumber,
  readNullableString,
  readNumber,
  readString,
  type DbRow,
  type NodeHostStore,
  type StoredHostEvent,
} from "./store.js";
import { WorktreeError } from "./worktree-git.js";
import {
  createWorktreeForSession,
  startWorktreeSetup,
  type PendingWorktreeSetup,
} from "./worktrees.js";

const MAX_TITLE_LENGTH = 256;
const SNAPSHOT_PAGE_LIMIT = 256;
const MAX_CONFIG_STRING_LENGTH = 1024;

const ALLOWED_MODES = new Set(["agent", "plan", "goal"]);
const ALLOWED_PERMISSION_MODES = new Set(["inherit", "ask", "accept-edits", "auto"]);
const ALLOWED_THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "omit",
]);

export type ProtoSession = {
  id: string;
  projectRoot: string;
  title: string;
  status: string;
  createdAtMs: number;
  updatedAtMs: number;
  messagesJson: string[];
  messageCount: number;
  deletedAtMs: number;
  compactionsJson: string[];
  mode: string;
  permissionMode: string;
  scheduledRun: boolean;
  worktreeJson: string;
  messageStart?: number;
  messageEnd?: number;
  hasMoreBefore?: boolean;
  hasMoreAfter?: boolean;
  navigationParentJson?: string;
  activeTurnId: string;
  activeTurnStatus: string;
  configurationJson: string;
};

export type ProtoTurnState = {
  turnId: string;
  sessionId: string;
  taskId: string;
  status: string;
  runtimeGeneration: number;
  owner: string;
  leaseExpiresAtMs: number;
  errorCode: string;
  resultHash: string;
  queuePosition: number;
};

export type ProtoExecutionTask = {
  sessionId: string;
  turnId: string;
  taskId: string;
  parentToolCallId: string;
  runtimeGeneration: number;
  owner: string;
  leaseToken: string;
  leaseExpiresAtMs: number;
  status: string;
  report: string;
  errorCode: string;
};

export type ProtoSnapshot = {
  sessionId: string;
  eventRevision: number;
  session: ProtoSession;
  events: StoredHostEvent[];
  requiresFullRefresh: boolean;
  hasMore: boolean;
  nextRevision: number;
  turns: ProtoTurnState[];
  tasks: ProtoExecutionTask[];
};

const SESSION_META_SELECT = `
CASE WHEN EXISTS (SELECT 1 FROM session_collaboration_links l WHERE l.session_id = s.id)
THEN json_set(COALESCE((SELECT value_json FROM kv WHERE ns = 'session_meta' AND key = s.id), '{}'),
  '$.createdBySessionId', (SELECT l.created_by_session_id FROM session_collaboration_links l WHERE l.session_id = s.id))
ELSE (SELECT value_json FROM kv WHERE ns = 'session_meta' AND key = s.id) END AS configuration_json,
EXISTS (SELECT 1 FROM task_runs r WHERE r.session_id = s.id) AS scheduled_run,
(SELECT branch FROM worktrees w WHERE w.session_id = s.id AND w.delegation_id IS NULL) AS worktree_branch,
(SELECT status FROM worktrees w WHERE w.session_id = s.id AND w.delegation_id IS NULL) AS worktree_status,
(SELECT setup_status FROM worktrees w WHERE w.session_id = s.id AND w.delegation_id IS NULL) AS worktree_setup_status
`;

function validateInitialConfiguration(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new InvalidArgumentError("session configuration must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if ("mode" in obj && (typeof obj.mode !== "string" || !ALLOWED_MODES.has(obj.mode))) {
    throw new InvalidArgumentError("invalid session mode");
  }
  if (
    "permissionMode" in obj &&
    (typeof obj.permissionMode !== "string" || !ALLOWED_PERMISSION_MODES.has(obj.permissionMode))
  ) {
    throw new InvalidArgumentError("invalid session permissionMode");
  }
  if (
    "thinkingLevel" in obj &&
    (typeof obj.thinkingLevel !== "string" || !ALLOWED_THINKING_LEVELS.has(obj.thinkingLevel))
  ) {
    throw new InvalidArgumentError("invalid session thinkingLevel");
  }
  for (const key of ["providerId", "modelId"] as const) {
    if (key in obj && obj[key] !== null) {
      const value = obj[key];
      if (typeof value !== "string" || value.length > MAX_CONFIG_STRING_LENGTH) {
        throw new InvalidArgumentError(`invalid session ${key}`);
      }
    }
  }
  if ("fastMode" in obj && typeof obj.fastMode !== "boolean") {
    throw new InvalidArgumentError("invalid session fastMode");
  }
  const out: Record<string, unknown> = {};
  for (const key of [
    "mode",
    "permissionMode",
    "thinkingLevel",
    "providerId",
    "modelId",
    "fastMode",
  ] as const) {
    if (key in obj) {
      out[key] = obj[key];
    }
  }
  return out;
}

export function rowToProtoSession(
  row: DbRow,
  messagesJson: string[] = [],
  compactionsJson: string[] = [],
  activeTurn: { id: string; status: string } | null = null,
): ProtoSession {
  const worktreeBranch = readNullableString(row, "worktree_branch");
  const worktreeJson = worktreeBranch
    ? JSON.stringify({
        branch: worktreeBranch,
        status: readNullableString(row, "worktree_status") ?? "active",
        setupStatus: readNullableString(row, "worktree_setup_status") ?? "none",
      })
    : "";
  const messageCount =
    "message_count" in row && typeof row.message_count === "number"
      ? row.message_count
      : messagesJson.length;
  return {
    id: readString(row, "id"),
    projectRoot: readString(row, "project_root"),
    title: readString(row, "title"),
    status: readString(row, "status"),
    createdAtMs: readNumber(row, "created_at_ms"),
    updatedAtMs: readNumber(row, "updated_at_ms"),
    messagesJson,
    messageCount,
    deletedAtMs: readNullableNumber(row, "deleted_at_ms") ?? 0,
    compactionsJson,
    mode: readNullableString(row, "mode") ?? "agent",
    permissionMode: readNullableString(row, "permission_mode") ?? "inherit",
    scheduledRun: readNumber(row, "scheduled_run") !== 0,
    worktreeJson,
    activeTurnId: activeTurn?.id ?? "",
    activeTurnStatus: activeTurn?.status ?? "",
    configurationJson: readNullableString(row, "configuration_json") ?? "",
  };
}

export function readSessionRow(store: NodeHostStore, sessionId: string, includeDeleted = false): DbRow {
  const row = store.queryOne(
    `SELECT s.*, ${SESSION_META_SELECT} FROM sessions s WHERE s.id = ?`,
    sessionId,
  );
  if (!row) {
    throw new NotFoundError("session not found");
  }
  const deletedAt = readNullableNumber(row, "deleted_at_ms");
  if (!includeDeleted && (readString(row, "status") === "soft_deleted" || (deletedAt !== null && deletedAt > 0))) {
    throw new NotFoundError("session not found");
  }
  return row;
}

function readActiveTurn(store: NodeHostStore, sessionId: string): { id: string; status: string } | null {
  const active = store.queryOne(
    "SELECT id, status FROM turns WHERE session_id = ? AND status IN ('running', 'cancellation_requested') LIMIT 1",
    sessionId,
  );
  if (!active) return null;
  return {
    id: readString(active, "id"),
    status: readString(active, "status"),
  };
}

function readSessionTranscriptJson(
  store: NodeHostStore,
  sessionId: string,
  excludeTurnId = "",
  excludeUserMessageId = "",
): string[] {
  const rows = store.queryAll(
    `SELECT m.turn_id, m.message_json FROM turn_messages m
     JOIN turns t ON t.id = m.turn_id
     WHERE t.session_id = ?
     ORDER BY t.created_at_ms ASC, t.rowid ASC, m.sequence ASC`,
    sessionId,
  );
  const messagesJson: string[] = [];
  for (const row of rows) {
    const rawJson = readString(row, "message_json");
    const parsed = parseStrictJson(rawJson);
    if (
      excludeTurnId &&
      excludeUserMessageId &&
      readString(row, "turn_id") === excludeTurnId &&
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      Object.getOwnPropertyDescriptor(parsed, "role")?.value === "user" &&
      Object.getOwnPropertyDescriptor(parsed, "id")?.value === excludeUserMessageId
    ) {
      continue;
    }
    const hydrated =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? hydrateMessageCas(store, parsed as Record<string, unknown>)
        : parsed;
    messagesJson.push(JSON.stringify(hydrated));
  }
  return messagesJson;
}

function readSessionCompactionRecords(
  store: NodeHostStore,
  sessionId: string,
  display = false,
): Array<Record<string, unknown>> {
  const columns = display
    ? "id, session_id, summary, through_message_id, tokens_before, created_at_ms, first_kept_message_id, NULL AS usage_json, NULL AS retained_tail_json, details_json, provider_id, model_id"
    : "*";
  const rows = store.queryAll(
    `SELECT ${columns} FROM session_compactions WHERE session_id = ? ORDER BY sequence ASC`,
    sessionId,
  );
  return rows.map((row) => {
    const createdAtIso = new Date(readNumber(row, "created_at_ms")).toISOString();
    const record: Record<string, unknown> = {
      id: readString(row, "id"),
      sessionId: readString(row, "session_id"),
      summary: readString(row, "summary"),
      throughMessageId: readString(row, "through_message_id"),
      tokensBefore: readNumber(row, "tokens_before"),
      createdAt: createdAtIso,
    };
    const firstKept = readNullableString(row, "first_kept_message_id");
    if (firstKept) record.firstKeptMessageId = firstKept;
    const usageRaw = readNullableString(row, "usage_json");
    if (usageRaw) record.usage = parseStrictJson(usageRaw);
    const retainedRaw = readNullableString(row, "retained_tail_json");
    if (retainedRaw) record.retainedTail = parseStrictJson(retainedRaw);
    const detailsRaw = readNullableString(row, "details_json");
    if (detailsRaw) record.details = parseStrictJson(detailsRaw);
    const providerId = readNullableString(row, "provider_id");
    if (providerId) record.providerId = providerId;
    const modelId = readNullableString(row, "model_id");
    if (modelId) record.modelId = modelId;
    return record;
  });
}

function readSessionCompactionsJson(store: NodeHostStore, sessionId: string): string[] {
  return readSessionCompactionRecords(store, sessionId, false).map((record) =>
    JSON.stringify(record),
  );
}

export function ensureActiveSession(store: NodeHostStore, sessionId: string): void {
  readSessionRow(store, sessionId);
}

export function createSession(
  store: NodeHostStore,
  input: {
    projectRoot: string;
    title: string;
    idempotencyKey: string;
    isolated: boolean;
    configurationJson: string;
  },
): ProtoSession {
  if (input.title.length > MAX_TITLE_LENGTH) {
    throw new InvalidArgumentError("session title must not exceed 256 characters");
  }
  const rawRoot = input.projectRoot.trim();
  const storedRoot = rawRoot ? store.canonicalProjectRoot(rawRoot) : "";
  if (!storedRoot && input.isolated) {
    throw new InvalidArgumentError("isolated sessions require a project root");
  }
  const title = input.title || "Untitled session";
  const parsedConfig = input.configurationJson ? parseStrictJson(input.configurationJson) : null;
  const configuration = validateInitialConfiguration(parsedConfig);

  const hashPayload: Record<string, unknown> = {
    operation: "CreateSession",
    projectRoot: storedRoot,
    title,
    isolated: input.isolated,
  };
  if (Object.keys(configuration).length > 0) {
    hashPayload.configuration = configuration;
  }
  const requestHash = store.commandRequestHash(input.idempotencyKey, hashPayload);

  const { row, pendingSetup } = store.withImmediateTransaction(() => {
    const previous = store.readIdempotentResult(input.idempotencyKey, requestHash);
    if (previous) return { row: previous, pendingSetup: null as PendingWorktreeSetup | null };

    const now = store.nowMs();
    const sessionId = store.generateId("sess");
    const mode = typeof configuration.mode === "string" ? configuration.mode : "agent";
    const permissionMode =
      typeof configuration.permissionMode === "string" ? configuration.permissionMode : "inherit";

    store.db
      .prepare(
        "INSERT INTO sessions(id, project_root, title, status, created_at_ms, updated_at_ms, mode, permission_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(sessionId, storedRoot, title, "active", now, now, mode, permissionMode);

    const meta: Record<string, unknown> = {};
    for (const key of ["providerId", "modelId", "thinkingLevel", "fastMode"] as const) {
      if (key in configuration) {
        meta[key] = configuration[key];
      }
    }
    if (Object.keys(meta).length > 0) {
      store.db
        .prepare("INSERT INTO kv (ns, key, value_json, updated_at) VALUES ('session_meta', ?, ?, ?)")
        .run(sessionId, JSON.stringify(meta), now);
    }

    store.appendEvent("session.created", sessionId, {
      projectRoot: storedRoot,
      title,
      isolated: input.isolated,
    });

    let setup: PendingWorktreeSetup | null = null;
    if (input.isolated) {
      try {
        setup = createWorktreeForSession(store, sessionId, storedRoot);
      } catch (error) {
        if (error instanceof WorktreeError) {
          throw new InvalidArgumentError(`${error.code}: ${error.message}`);
        }
        throw error;
      }
    }

    const created = readSessionRow(store, sessionId);
    store.writeIdempotentResult(input.idempotencyKey, requestHash, created);
    return { row: created, pendingSetup: setup };
  });

  if (pendingSetup) {
    startWorktreeSetup(store, pendingSetup);
  }

  return rowToProtoSession(row);
}

export function getSession(
  store: NodeHostStore,
  input: {
    sessionId: string;
    metadataOnly: boolean;
    runtimeHistoryTurnId: string;
    runtimeHistoryUserMessageId: string;
    window?: {
      messageBefore?: number;
      messageAround?: string;
      messageLimit?: number;
      contentLimit?: number;
    } | null;
  },
): ProtoSession {
  if (input.metadataOnly) {
    const row = readSessionRow(store, input.sessionId);
    const activeTurn = readActiveTurn(store, input.sessionId);
    return rowToProtoSession(row, [], [], activeTurn);
  }
  if (!input.window) {
    const row = readSessionRow(store, input.sessionId);
    const messagesJson = readSessionTranscriptJson(
      store,
      input.sessionId,
      input.runtimeHistoryTurnId,
      input.runtimeHistoryUserMessageId,
    );
    const compactionsJson = readSessionCompactionsJson(store, input.sessionId);
    return rowToProtoSession(row, messagesJson, compactionsJson);
  }

  const around = (input.window.messageAround ?? "").trim();
  const before = input.window.messageBefore;
  const limit = input.window.messageLimit ?? 100;
  const contentLimit = input.window.contentLimit ?? (around ? 65_536 : undefined);
  if (
    !limit ||
    contentLimit === 0 ||
    (around && (before !== undefined || input.window.messageLimit === undefined))
  ) {
    throw new InvalidArgumentError("invalid session history window");
  }

  return store.withReadTransaction(() => {
    const row = readSessionRow(store, input.sessionId);
    const windowResult = querySessionTranscriptWindow(
      store,
      input.sessionId,
      before,
      around,
      limit,
    );
    if (!windowResult) {
      return {
        id: "",
        projectRoot: "",
        title: "",
        status: "",
        createdAtMs: 0,
        updatedAtMs: 0,
        messagesJson: [],
        messageCount: 0,
        deletedAtMs: 0,
        compactionsJson: [],
        mode: "",
        permissionMode: "",
        scheduledRun: false,
        worktreeJson: "",
        activeTurnId: "",
        activeTurnStatus: "",
        configurationJson: "",
      };
    }

    const activeTurn = readActiveTurn(store, input.sessionId);
    const base = rowToProtoSession(row, [], [], activeTurn);
    const displayCompactions = readSessionCompactionRecords(store, input.sessionId, true);
    const projected = projectSessionWindow(base, windowResult, contentLimit, displayCompactions);
    return {
      ...base,
      messagesJson: projected.messagesJson,
      messageCount: projected.messageCount,
      compactionsJson: projected.compactionsJson,
      messageStart: projected.messageStart,
      messageEnd: projected.messageEnd,
      hasMoreBefore: projected.hasMoreBefore,
      hasMoreAfter: projected.hasMoreAfter,
      navigationParentJson: projected.navigationParentJson,
    };
  });
}

export function listSessions(
  store: NodeHostStore,
  input: {
    includeArchived: boolean;
    includeDeleted: boolean;
    projectRoot: string;
  },
): ProtoSession[] {
  let query = `
    SELECT s.*, ${SESSION_META_SELECT},
    (SELECT COUNT(*) FROM turn_messages m JOIN turns t ON t.id = m.turn_id WHERE t.session_id = s.id) AS message_count
    FROM sessions s WHERE 1=1
  `;
  const params: string[] = [];
  if (!input.includeDeleted) {
    query += " AND (s.deleted_at_ms IS NULL OR s.deleted_at_ms = 0) AND s.status != 'soft_deleted'";
  }
  if (!input.includeArchived) {
    query += " AND s.status != 'archived'";
  }
  if (input.projectRoot) {
    params.push(store.canonicalProjectRoot(input.projectRoot));
    query += " AND s.project_root = ?";
  }
  query += " ORDER BY s.updated_at_ms DESC, s.created_at_ms DESC, s.id ASC";
  return store.queryAll(query, ...params).map((row) => rowToProtoSession(row));
}

export function renameSession(
  store: NodeHostStore,
  input: {
    sessionId: string;
    title: string;
    idempotencyKey: string;
  },
): ProtoSession {
  const title = input.title.trim();
  if (!title) {
    throw new InvalidArgumentError("session title must not be empty");
  }
  if (title.length > MAX_TITLE_LENGTH) {
    throw new InvalidArgumentError("session title must not exceed 256 characters");
  }
  const requestHash = store.commandRequestHash(input.idempotencyKey, {
    operation: "RenameSession",
    sessionId: input.sessionId,
    title,
  });

  const row = store.withImmediateTransaction(() => {
    const previous = store.readIdempotentResult(input.idempotencyKey, requestHash, input.sessionId);
    if (previous) return previous;

    const current = readSessionRow(store, input.sessionId);
    const now = store.nowMs();
    store.db
      .prepare("UPDATE sessions SET title = ?, updated_at_ms = ? WHERE id = ?")
      .run(title, now, input.sessionId);
    store.appendEvent("session.renamed", input.sessionId, {
      sessionId: input.sessionId,
      title,
      previousTitle: readString(current, "title"),
    });
    const updated = readSessionRow(store, input.sessionId);
    store.writeIdempotentResult(input.idempotencyKey, requestHash, updated, input.sessionId);
    return updated;
  });

  return rowToProtoSession(row);
}

export function getSnapshot(
  store: NodeHostStore,
  input: {
    sessionId: string;
    lastSeenRevision: number;
    snapshotRevision: number;
  },
): ProtoSnapshot {
  return store.withReadTransaction(() => {
    const row = readSessionRow(store, input.sessionId);
    const messagesJson = readSessionTranscriptJson(store, input.sessionId);
    const compactionsJson = readSessionCompactionsJson(store, input.sessionId);
    const current = store.syncRevisionFromDb();
    const target = input.snapshotRevision || current;
    if (
      !Number.isInteger(input.lastSeenRevision) ||
      !Number.isInteger(target) ||
      input.lastSeenRevision < 0 ||
      input.lastSeenRevision > target ||
      target > current
    ) {
      throw new InvalidArgumentError("event revision is outside the available history");
    }

    const eventRows = store.queryAll(
      "SELECT event_id, revision, type, session_id, payload_json, terminal FROM events WHERE session_id = ? AND revision > ? AND revision <= ? ORDER BY revision ASC LIMIT ?",
      input.sessionId,
      input.lastSeenRevision,
      target,
      SNAPSHOT_PAGE_LIMIT + 1,
    );
    const hasMore = eventRows.length > SNAPSHOT_PAGE_LIMIT;
    const slicedEvents = eventRows.slice(0, SNAPSHOT_PAGE_LIMIT).map((eventRow) => ({
      eventId: readString(eventRow, "event_id"),
      revision: readNumber(eventRow, "revision"),
      type: readString(eventRow, "type"),
      sessionId: readString(eventRow, "session_id"),
      payloadJson: readString(eventRow, "payload_json"),
      terminal: readNumber(eventRow, "terminal") !== 0,
    }));

    const turnRows = store.queryAll(
      `SELECT id, session_id, task_id, status, runtime_generation, owner,
              lease_expires_at_ms, error_code, result_json,
              CASE WHEN status = 'queued' THEN (
                SELECT COUNT(*) FROM turns queued
                WHERE queued.session_id = turns.session_id
                  AND queued.status = 'queued'
                  AND (queued.created_at_ms < turns.created_at_ms
                    OR (queued.created_at_ms = turns.created_at_ms AND queued.id <= turns.id))
              ) ELSE 0 END AS queue_position
       FROM turns WHERE session_id = ? ORDER BY created_at_ms ASC`,
      input.sessionId,
    );
    const turns: ProtoTurnState[] = turnRows.map((turnRow) => {
      const rawResult = readNullableString(turnRow, "result_json");
      let resultHash = "";
      if (rawResult) {
        const parsed = parseStrictJson(rawResult);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const val = Object.getOwnPropertyDescriptor(parsed, "resultHash")?.value;
          if (typeof val === "string") resultHash = val;
        }
      }
      return {
        turnId: readString(turnRow, "id"),
        sessionId: readString(turnRow, "session_id"),
        taskId: readNullableString(turnRow, "task_id") ?? "",
        status: readString(turnRow, "status"),
        runtimeGeneration: readNumber(turnRow, "runtime_generation"),
        owner: readString(turnRow, "owner"),
        leaseExpiresAtMs: readNumber(turnRow, "lease_expires_at_ms"),
        errorCode: readNullableString(turnRow, "error_code") ?? "",
        resultHash,
        queuePosition: readNumber(turnRow, "queue_position"),
      };
    });

    const taskRows = store.queryAll(
      "SELECT * FROM tasks WHERE session_id = ? ORDER BY rowid ASC",
      input.sessionId,
    );
    const tasks: ProtoExecutionTask[] = taskRows.map((taskRow) => ({
      sessionId: readString(taskRow, "session_id"),
      turnId: readString(taskRow, "turn_id"),
      taskId: readString(taskRow, "id"),
      parentToolCallId: readString(taskRow, "parent_tool_call_id"),
      runtimeGeneration: readNumber(taskRow, "runtime_generation"),
      owner: readString(taskRow, "owner"),
      leaseToken: "",
      leaseExpiresAtMs: readNumber(taskRow, "lease_expires_at_ms"),
      status: readString(taskRow, "status"),
      report: readString(taskRow, "report"),
      errorCode: readString(taskRow, "error_code"),
    }));

    const nextRevision =
      hasMore && slicedEvents.length > 0 ? slicedEvents[slicedEvents.length - 1].revision : target;

    return {
      sessionId: input.sessionId,
      eventRevision: target,
      session: rowToProtoSession(row, messagesJson, compactionsJson),
      events: slicedEvents,
      requiresFullRefresh: false,
      hasMore,
      nextRevision,
      turns,
      tasks,
    };
  });
}
