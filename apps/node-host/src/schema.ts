import type { DatabaseSync } from "node:sqlite";

export const SCHEMA_VERSION = 23;

export const ALLOWED_V22_TABLES = new Set([
  "sessions",
  "capability_grants",
  "worktrees",
  "worktree_setup_commands",
  "events",
  "idempotency",
  "project_groups",
  "project_group_roots",
  "project_group_settings",
  "project_group_session_roots",
  "turns",
  "tasks",
  "turn_messages",
  "turn_usage",
  "turn_notifications",
  "workspace_snapshots",
  "providers",
  "credentials",
  "mcp_servers",
  "kv",
  "turn_queue",
  "session_collaboration_links",
  "session_collaboration_messages",
  "message_revisions",
  "todo_snapshots",
  "session_compactions",
  "plan_approvals",
  "scheduled_tasks",
  "task_runs",
  "artifacts",
  "cas_blobs",
  "turn_messages_fts",
  "turn_messages_fts_data",
  "turn_messages_fts_idx",
  "turn_messages_fts_docsize",
  "turn_messages_fts_config",
]);

export const REQUIRED_POST_V2_TABLES = [
  "project_groups",
  "project_group_roots",
  "project_group_settings",
  "turns",
  "turn_messages",
  "turn_usage",
  "turn_notifications",
] as const;

export const REQUIRED_V22_CORE_TABLES = [
  "sessions",
  "events",
  "idempotency",
  "artifacts",
  "cas_blobs",
  "turn_messages_fts",
] as const;

export const RETIRED_MIGRATION_TABLES = new Set([
  "host_migrations",
  "migration_checkpoints",
]);

export const V22_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    project_root TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'agent',
    permission_mode TEXT NOT NULL DEFAULT 'inherit',
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    deleted_at_ms INTEGER DEFAULT NULL
);

CREATE TABLE IF NOT EXISTS capability_grants (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    project_root TEXT NOT NULL,
    capability TEXT NOT NULL,
    capability_class TEXT NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS worktrees (
    id TEXT PRIMARY KEY,
    session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    delegation_id TEXT,
    path TEXT NOT NULL UNIQUE,
    common_dir TEXT NOT NULL,
    prefix TEXT NOT NULL DEFAULT '',
    branch TEXT NOT NULL,
    owner_branch TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('creating', 'active', 'conflict', 'merged', 'missing')),
    setup_status TEXT CHECK (setup_status IS NULL OR setup_status IN ('none', 'running', 'ok', 'failed')),
    setup_log TEXT,
    port_base INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_worktrees_session_delegation
    ON worktrees(session_id, IFNULL(delegation_id, ''))
    WHERE session_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_worktrees_port_base
    ON worktrees(port_base) WHERE port_base IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_worktrees_orphans
    ON worktrees(updated_at) WHERE session_id IS NULL;

CREATE TABLE IF NOT EXISTS worktree_setup_commands (
    project_path TEXT PRIMARY KEY,
    command TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
    revision INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL,
    session_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    terminal INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS idempotency (
    session_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    result_json TEXT NOT NULL,
    PRIMARY KEY (session_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS project_groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    primary_path TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    last_opened_at_ms INTEGER NOT NULL,
    detached_paths_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS project_group_roots (
    group_id TEXT NOT NULL REFERENCES project_groups(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    name TEXT NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (group_id, path),
    UNIQUE (group_id, position)
);

CREATE TABLE IF NOT EXISTS project_group_settings (
    group_id TEXT PRIMARY KEY REFERENCES project_groups(id) ON DELETE CASCADE,
    memory_json TEXT NOT NULL,
    instructions TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS project_group_session_roots (
    path TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS turns (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    task_id TEXT,
    runtime_generation INTEGER NOT NULL,
    owner TEXT NOT NULL,
    lease_token TEXT NOT NULL UNIQUE,
    lease_expires_at_ms INTEGER NOT NULL,
    status TEXT NOT NULL,
    proposal_hash TEXT,
    result_json TEXT,
    usage_json TEXT,
    notification_json TEXT,
    error_code TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    turn_id TEXT NOT NULL REFERENCES turns(id),
    parent_tool_call_id TEXT NOT NULL,
    runtime_generation INTEGER NOT NULL,
    owner TEXT NOT NULL,
    lease_token TEXT NOT NULL UNIQUE,
    lease_expires_at_ms INTEGER NOT NULL,
    status TEXT NOT NULL,
    report TEXT NOT NULL DEFAULT '',
    error_code TEXT NOT NULL DEFAULT '',
    proposal_hash TEXT,
    UNIQUE(turn_id, parent_tool_call_id)
);

CREATE TABLE IF NOT EXISTS turn_messages (
    turn_id TEXT NOT NULL REFERENCES turns(id),
    sequence INTEGER NOT NULL,
    message_json TEXT NOT NULL,
    search_text TEXT,
    message_id TEXT,
    session_id TEXT NOT NULL DEFAULT '',
    session_seq INTEGER,
    PRIMARY KEY (turn_id, sequence)
);

CREATE TABLE IF NOT EXISTS cas_blobs (
    sha256 TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    size INTEGER NOT NULL,
    content BLOB NOT NULL,
    created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS turn_usage (
    turn_id TEXT PRIMARY KEY REFERENCES turns(id),
    usage_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS turn_notifications (
    turn_id TEXT PRIMARY KEY REFERENCES turns(id),
    notification_json TEXT NOT NULL,
    read_at INTEGER
);

CREATE TABLE IF NOT EXISTS workspace_snapshots (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    tag TEXT NOT NULL,
    content BLOB NOT NULL,
    sha256 TEXT NOT NULL,
    seen_lines_json TEXT,
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY (session_id, path, tag)
);

CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    vendor_key TEXT NOT NULL DEFAULT 'custom',
    base_url TEXT,
    api_style TEXT,
    auth_kind TEXT NOT NULL DEFAULT 'api_key_and_base_url',
    secret_ref TEXT,
    models_json TEXT NOT NULL DEFAULT '[]',
    config_json TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1,
    owner_plugin_id TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS credentials (
    id TEXT PRIMARY KEY,
    credential_type TEXT NOT NULL DEFAULT 'user',
    purpose TEXT NOT NULL,
    secret_ref TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mcp_servers (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    transport TEXT NOT NULL,
    command TEXT NOT NULL DEFAULT '',
    args_json TEXT NOT NULL DEFAULT '[]',
    env_json TEXT NOT NULL DEFAULT '{}',
    url TEXT NOT NULL DEFAULT '',
    headers_json TEXT NOT NULL DEFAULT '{}',
    timeout_seconds INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    scope_json TEXT NOT NULL DEFAULT '{}',
    description TEXT NOT NULL DEFAULT '',
    level TEXT NOT NULL DEFAULT 'global',
    project_path TEXT NOT NULL DEFAULT '',
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kv (
    ns TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (ns, key)
);

CREATE TABLE IF NOT EXISTS turn_queue (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    principal TEXT NOT NULL,
    idempotency_key TEXT,
    input_hash TEXT NOT NULL,
    content TEXT NOT NULL,
    attachments_json TEXT,
    session_message_id TEXT,
    user_message_id TEXT,
    permission_mode TEXT NOT NULL,
    position INTEGER NOT NULL,
    priority INTEGER,
    voice_origin_json TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turn_queue_session ON turn_queue(session_id, position);
CREATE UNIQUE INDEX IF NOT EXISTS idx_turn_queue_idempotency
    ON turn_queue(session_id, principal, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS session_collaboration_links (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    created_by_session_id TEXT NOT NULL,
    plugin_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_collaboration_creator
    ON session_collaboration_links(created_by_session_id);

CREATE TABLE IF NOT EXISTS session_collaboration_messages (
    id TEXT PRIMARY KEY,
    plugin_id TEXT NOT NULL,
    source_session_id TEXT NOT NULL,
    source_title TEXT NOT NULL,
    target_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    target_title TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('task', 'message', 'completion')),
    content TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
    notify_on_completion INTEGER NOT NULL DEFAULT 0,
    turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL,
    reply_to_message_id TEXT,
    idempotency_key TEXT NOT NULL,
    remaining_hops INTEGER NOT NULL,
    permission_ceiling TEXT NOT NULL CHECK(permission_ceiling IN ('ask', 'accept-edits', 'auto')),
    result TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(plugin_id, source_session_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_session_collaboration_target
    ON session_collaboration_messages(target_session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_session_collaboration_source
    ON session_collaboration_messages(source_session_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_session_collaboration_turn
    ON session_collaboration_messages(turn_id) WHERE turn_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_session_collaboration_receipt
    ON session_collaboration_messages(reply_to_message_id) WHERE kind = 'completion';

CREATE TABLE IF NOT EXISTS message_revisions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    root_user_id TEXT NOT NULL,
    revision_index INTEGER NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 0,
    messages_json TEXT NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE(session_id, root_user_id, revision_index)
);
CREATE INDEX IF NOT EXISTS idx_message_revisions_root
    ON message_revisions(session_id, root_user_id, revision_index);

CREATE TABLE IF NOT EXISTS todo_snapshots (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    todos_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS session_compactions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    summary TEXT NOT NULL,
    first_kept_message_id TEXT,
    through_message_id TEXT NOT NULL,
    tokens_before INTEGER NOT NULL,
    usage_json TEXT,
    retained_tail_json TEXT,
    details_json TEXT,
    provider_id TEXT,
    model_id TEXT,
    created_at_ms INTEGER NOT NULL,
    sequence INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_compactions_session ON session_compactions(session_id, sequence);

CREATE TABLE IF NOT EXISTS plan_approvals (
    request_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    tool_call_id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL DEFAULT 'plan' CHECK (kind IN ('plan', 'goal')),
    plan_json TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    question TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN (
        'pending', 'approved', 'changes_requested', 'rejected',
        'expired', 'interrupted'
    )),
    action TEXT CHECK (action IN ('approve', 'request_changes', 'reject')),
    target_permission_mode TEXT CHECK (target_permission_mode IN ('ask', 'accept-edits', 'auto')),
    feedback TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER,
    resolved_at INTEGER,
    error_code TEXT,
    artifact_relative_path TEXT,
    artifact_sha256 TEXT,
    artifact_size_bytes INTEGER,
    version INTEGER NOT NULL DEFAULT 1,
    execution_id TEXT UNIQUE,
    execution_state TEXT CHECK (execution_state IN (
        'queued', 'running', 'completed', 'interrupted'
    ))
);
CREATE INDEX IF NOT EXISTS idx_plan_approvals_session
    ON plan_approvals(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_plan_approvals_pending
    ON plan_approvals(status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_plan_approvals_one_pending_session
    ON plan_approvals(session_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_plan_approvals_execution_queue
    ON plan_approvals(execution_state, created_at DESC)
    WHERE execution_state IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS idx_plan_approvals_execution_id
    ON plan_approvals(execution_id) WHERE execution_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS scheduled_tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    cadence TEXT NOT NULL DEFAULT 'manual',
    enabled INTEGER NOT NULL DEFAULT 1,
    project_id TEXT,
    config_json TEXT NOT NULL DEFAULT '{}',
    last_run_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS task_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
    session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'running',
    error_code TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_task_runs ON task_runs(task_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_runs_session ON task_runs(session_id);

CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    principal TEXT NOT NULL,
    tool_call_id TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    media_type TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_session ON artifacts(session_id);
`;

export const V22_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_turns_session_created ON turns(session_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_turn_messages_turn_msg_id ON turn_messages(turn_id, message_id);
CREATE INDEX IF NOT EXISTS idx_turn_messages_msg_id ON turn_messages(message_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_turn_messages_session_seq
    ON turn_messages(session_id, session_seq)
    WHERE session_seq IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_turn_messages_session_msg_id
    ON turn_messages(session_id, message_id, session_seq DESC)
    WHERE message_id IS NOT NULL;
CREATE VIRTUAL TABLE IF NOT EXISTS turn_messages_fts USING fts5(
    body,
    content='',
    contentless_delete=1,
    tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS trg_turn_messages_ai_seq AFTER INSERT ON turn_messages
WHEN NEW.session_id = '' OR NEW.session_seq IS NULL
BEGIN
    UPDATE turn_messages
    SET session_id = COALESCE((SELECT session_id FROM turns WHERE id = NEW.turn_id), ''),
        session_seq = (
            SELECT COALESCE(MAX(session_seq), -1) + 1
            FROM turn_messages
            WHERE session_id = COALESCE((SELECT session_id FROM turns WHERE id = NEW.turn_id), '')
              AND rowid != NEW.rowid
        )
    WHERE rowid = NEW.rowid;
END;
CREATE TRIGGER IF NOT EXISTS trg_turn_messages_ai_fts AFTER INSERT ON turn_messages
WHEN NEW.search_text IS NOT NULL AND NEW.search_text != ''
BEGIN
    DELETE FROM turn_messages_fts WHERE rowid = NEW.rowid;
    INSERT INTO turn_messages_fts(rowid, body) VALUES (NEW.rowid, NEW.search_text);
END;
CREATE TRIGGER IF NOT EXISTS trg_turn_messages_ad AFTER DELETE ON turn_messages
BEGIN
    DELETE FROM turn_messages_fts WHERE rowid = OLD.rowid;
END;
CREATE INDEX IF NOT EXISTS idx_events_session_rev ON events(session_id, revision);
CREATE INDEX IF NOT EXISTS idx_capability_grants_session ON capability_grants(session_id, capability, capability_class, revoked);
CREATE INDEX IF NOT EXISTS idx_tasks_session ON tasks(session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_project_root ON sessions(project_root);
CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at_ms DESC, created_at_ms DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_sessions_deleted ON sessions(deleted_at_ms) WHERE deleted_at_ms IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
CREATE INDEX IF NOT EXISTS idx_turn_queue_session_msg ON turn_queue(session_message_id) WHERE session_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_turn_notifications_unread ON turn_notifications(read_at) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_task_runs_status ON task_runs(status);
CREATE INDEX IF NOT EXISTS idx_providers_owner ON providers(owner_plugin_id) WHERE owner_plugin_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS project_group_roots_path_unique ON project_group_roots(path);
`;

function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get();
  if (!row || typeof row !== "object") return 0;
  const version = Object.getOwnPropertyDescriptor(row, "user_version")?.value;
  return typeof version === "number" ? version : 0;
}

function listTableNames(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all();
  const names: string[] = [];
  for (const row of rows) {
    if (row && typeof row === "object") {
      const name = Object.getOwnPropertyDescriptor(row, "name")?.value;
      if (typeof name === "string") names.push(name);
    }
  }
  return names;
}

/**
 * Inspect `user_version` and existing table names BEFORE modifying anything so incompatible
 * databases fail closed without mutating the file on disk.
 * Mirrors `legacy schema:validate_schema`.
 */
export function validateDatabaseSchema(db: DatabaseSync): {
  version: number;
  needsInit: boolean;
  needsMigration: boolean;
} {
  const version = readUserVersion(db);
  const existing = listTableNames(db);

  if (version < 0) {
    throw new Error("database is not a supported Local Host schema");
  }

  if (version > SCHEMA_VERSION) {
    throw new Error(`database schema version ${version} is newer than supported v${SCHEMA_VERSION}`);
  }

  const allowedTables =
    version < SCHEMA_VERSION
      ? new Set([...ALLOWED_V22_TABLES, ...RETIRED_MIGRATION_TABLES])
      : ALLOWED_V22_TABLES;

  for (const table of existing) {
    if (!allowedTables.has(table)) {
      throw new Error(`database is not a supported Local Host schema: unexpected table ${table}`);
    }
  }

  if (version >= 3) {
    const existingSet = new Set(existing);
    for (const required of REQUIRED_POST_V2_TABLES) {
      if (!existingSet.has(required)) {
        throw new Error(`database is not a supported Local Host schema: missing ${required}`);
      }
    }
    if (version === SCHEMA_VERSION) {
      for (const required of REQUIRED_V22_CORE_TABLES) {
        if (!existingSet.has(required)) {
          throw new Error(`database is not a supported Local Host schema: missing ${required}`);
        }
      }
    }
  }

  const needsInit = version === 0 && existing.length === 0;
  return {
    version,
    needsInit,
    needsMigration: !needsInit && version < SCHEMA_VERSION,
  };
}

/** Create the fresh SQLite v22 tables, indexes, and `user_version = 22` inside one transaction. */
export function initializeFreshV22Schema(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(V22_TABLES_SQL);
    db.exec(V22_INDEXES_SQL);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors if SQLite already rolled back the failed DDL transaction.
    }
    throw error;
  }
}
