from __future__ import annotations
from contextlib import contextmanager
from datetime import datetime, timezone, timedelta

import base64
import hashlib
import json
import math
import os
import re
import signal
import shutil
import secrets
import sqlite3
import stat
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable
from .artifacts import ArtifactStore, needs_artifact
import http.client
import socket
import urllib.parse
import urllib.request
from .secrets import SecretStore, secret_ref_for_provider, secret_ref_for_provider_oauth, secret_ref_for_credential
from .workspace_edit import execute_edit
from .workspace_hashline import normalize_text, section_header, split_lines, tag_of_bytes
from .workspace_write import execute_write
from .workspace_shell import execute_shell
from .workspace_search import search as search_workspace
from .review import rollback_change
from .plugins import PluginStore
from .config_sync import ConfigSync

MAX_PENDING_EVENTS = 512
MAX_EVENT_PAYLOAD_BYTES = 4_096
MAX_PROJECT_GROUP_NAME_CHARS = 80
MAX_PROJECT_GROUP_INSTRUCTIONS_BYTES = 32 * 1024
MAX_PROJECT_MEMORY_BYTES = 32 * 1024
MAX_PROJECT_GROUP_SESSION_ROOTS_BYTES = 8 * 1024 * 1024
SCHEMA_VERSION = 19
TURN_LEASE_DURATION_MS = 30_000
MAX_QUEUED_TURNS_PER_SESSION = 8
MAX_BACKGROUND_TASKS_PER_SESSION = 10
MAX_BACKGROUND_TASKS_TOTAL = 64
ACTIVE_TURN_STATUSES = ("running", "cancellation_requested")
CADENCES = ("manual", "hourly", "interval", "daily", "weekly")
TASK_PERMISSION_MODES = ("ask", "accept-edits", "auto", "inherit")
TASK_SESSION_MODES = ("perRun", "reuse")
WORKTREE_BRANCH_NAMESPACE = "pi-desktop"
WORKTREE_SETUP_LOG_LIMIT = 16 * 1024
MAX_SKILL_BYTES = 128 * 1024
MAX_SUBAGENT_BYTES = 32 * 1024
MAX_CAPABILITY_DESCRIPTION_CHARS = 400
MAX_CAPABILITY_NAME_CHARS = 120
MAX_SUBAGENTS = 64
CAPABILITY_TOOLS = ("Read", "Glob", "Grep", "BrowserPreview", "Bash", "Edit", "Write")
THINKING_LEVELS = {"off", "minimal", "low", "medium", "high", "xhigh", "max", "omit"}


class WorktreeError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _capability_path(value: str) -> str:
    return os.path.abspath(os.path.expanduser(value.strip())).rstrip("/\\") or os.path.sep


def _capability_root(level: str, project_path: str, leaf: str) -> Path:
    if level == "global":
        configured = os.environ.get("PI_DESKTOP_AGENTS_DIR", "").strip()
        return (Path(configured).expanduser() if configured else Path.home() / ".agents") / leaf
    if level != "project" or not project_path.strip():
        raise ValueError("CAPABILITY_INVALID: projectPath is required for project capabilities")
    return Path(_capability_path(project_path)) / ".agents" / leaf


def _capability_state_path(kind: str) -> Path:
    configured = os.environ.get("PI_DESKTOP_AGENTS_DIR", "").strip()
    root = Path(configured).expanduser() if configured else Path.home() / ".agents"
    return root.parent / "agent-capabilities" / f"{kind}.json"


def _capability_key(kind: str, level: str, identifier: str, project_path: str | None = None) -> str:
    return json.dumps(
        {"kind": kind, "level": level, "id": identifier, "project_path": project_path},
        sort_keys=True,
        separators=(",", ":"),
    )


def _read_capability_state(kind: str) -> dict[str, bool]:
    try:
        raw = json.loads(_capability_state_path(kind).read_text())
        values = raw.get("values", {}) if isinstance(raw, dict) else {}
        return {key: value is True for key, value in values.items() if isinstance(key, str) and isinstance(value, bool)}
    except (OSError, TypeError, ValueError, json.JSONDecodeError):
        return {}


def _write_capability_state(kind: str, values: dict[str, bool]) -> None:
    path = _capability_state_path(kind)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(".json.tmp")
    temp.write_text(json.dumps({"values": values}, sort_keys=True, separators=(",", ":")))
    os.replace(temp, path)


def _capability_enabled(kind: str, level: str, identifier: str, project_path: str | None = None) -> bool:
    values = _read_capability_state(kind)
    if level == "global" and project_path:
        override = values.get(_capability_key(kind, level, identifier, _capability_path(project_path)))
        if override is not None:
            return override
    return values.get(_capability_key(kind, level, identifier, None if level == "global" else project_path), True)


def _set_capability_enabled(kind: str, level: str, identifier: str, enabled: bool, project_path: str | None = None) -> None:
    values = _read_capability_state(kind)
    owner = _capability_path(project_path) if project_path else None
    key = _capability_key(kind, level, identifier, owner if level == "project" else owner)
    if enabled:
        values.pop(key, None)
    else:
        values[key] = False
    _write_capability_state(kind, values)


def _parse_capability_document(raw: str) -> tuple[dict[str, str], str]:
    text = raw.removeprefix("\ufeff")
    lines = text.splitlines(keepends=True)
    if not lines or lines[0].strip() != "---":
        return {}, text
    end = next((index for index, line in enumerate(lines[1:], 1) if line.strip() == "---"), None)
    if end is None:
        return {}, text
    front: dict[str, str] = {}
    for line in lines[1:end]:
        if not line or line[0].isspace() or ":" not in line:
            continue
        key, value = line.split(":", 1)
        front[key.strip().lower()] = value.strip()
    return front, "".join(lines[end + 1:])


def _capability_list_value(value: str | None) -> list[str]:
    if not value:
        return []
    value = value.strip()
    if value.lower() == "inherit":
        return ["inherit"]
    if value.startswith("[") and value.endswith("]"):
        value = value[1:-1]
    return [item.strip().strip("\"'") for item in value.split(",") if item.strip().strip("\"'")]


def _slug(value: str, limit: int = 64) -> str:
    result = ""
    dash = False
    for char in value.strip().lower():
        if char.isascii() and char.isalnum():
            result += char
            dash = False
        elif result and not dash:
            result += "-"
            dash = True
    return result.rstrip("-")[:limit].rstrip("-")


def _capability_id(name: str, path: Path) -> str:
    value = _slug(name)
    if value:
        return value
    fallback = path.parent.name if path.name.lower() == "skill.md" else path.stem
    value = _slug(fallback)
    if value and value != "skill":
        return value
    return f"skill-{hashlib.sha256(name.encode()).hexdigest()[:12]}"


def _clip(value: str, limit: int) -> str:
    return value.strip()[:limit]


class HostStore:
    """Owns the first-slice durable state and its event revision."""

    def __init__(
        self,
        db_path: Path,
        *,
        now_ms: Callable[[], int] | None = None,
        lease_duration_ms: int = TURN_LEASE_DURATION_MS,
        protected_paths: tuple[Path, ...] = (),
    ) -> None:
        db_path.parent.mkdir(parents=True, exist_ok=True)
        self._connection = sqlite3.connect(db_path, check_same_thread=False)
        self._connection.row_factory = sqlite3.Row
        database = db_path.resolve()
        self._database_path = database
        self._data_dir = database.parent
        plugin_data_dir = Path(os.environ.get("PI_DESKTOP_DATA_DIR", str(self._data_dir))).expanduser()
        builtin_plugins_dir = os.environ.get("PI_DESKTOP_BUILTIN_PLUGINS_DIR", "").strip()
        self._plugins = PluginStore(
            plugin_data_dir,
            Path(builtin_plugins_dir) if builtin_plugins_dir else None,
        )
        self.config_sync = ConfigSync(self)
        self.secrets = SecretStore(database.parent)
        self._protected_paths = (
            database, Path(f"{database}-wal"), Path(f"{database}-shm"), Path(f"{database}.lock"),
            Path(f"{database}.artifacts"), database.parent / "artifacts", database.parent / "secrets", *protected_paths,
        )
        self._edit_registers: dict[str, dict[str, list[str]]] = {}
        self._background_tasks: dict[str, dict[str, Any]] = {}
        self._background_lock = threading.RLock()
        self._lock = threading.RLock()
        self._clock = now_ms or self._now_ms
        if lease_duration_ms <= 0:
            raise ValueError("lease_duration_ms must be positive")
        self._lease_duration_ms = lease_duration_ms
        version = self._connection.execute("PRAGMA user_version").fetchone()[0]
        tables = {
            row[0] for row in self._connection.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
            )
        }
        base_tables = {"sessions", "capability_grants", "events", "idempotency"}
        project_tables = {
            "project_groups",
            "project_group_roots",
            "project_group_settings",
            "project_group_session_roots",
        }
        turn_tables = {"turns", "turn_messages", "turn_usage", "turn_notifications"}
        collaboration_tables = {"session_collaboration_links", "session_collaboration_messages"}
        allowed_tables = base_tables | project_tables | turn_tables | collaboration_tables | {
            "tasks", "artifacts", "workspace_snapshots", "providers", "credentials",
            "mcp_servers", "session_compactions", "plan_approvals", "scheduled_tasks", "task_runs", "kv", "turn_queue",
            "message_revisions", "todo_snapshots",
        }
        if version < SCHEMA_VERSION:
            allowed_tables |= {"host_migrations", "migration_checkpoints"}
        allowed_tables |= {"worktrees", "worktree_setup_commands"}
        if version not in range(SCHEMA_VERSION + 1) or tables - allowed_tables:
            self._connection.close()
            raise ValueError("database is not a supported Python Host schema")
        if version >= 3 and (project_tables - {"project_group_session_roots"} | turn_tables) - tables:
            self._connection.close()
            raise ValueError("database is not a supported Python Host schema")
        self._connection.executescript(
            """
            PRAGMA journal_mode = WAL;
            PRAGMA foreign_keys = ON;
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
                PRIMARY KEY (turn_id, sequence)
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
                default_model_id TEXT,
                config_json TEXT NOT NULL DEFAULT '{}',
                enabled INTEGER NOT NULL DEFAULT 1,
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
            """
        )
        turn_columns = {
            row[1] for row in self._connection.execute("PRAGMA table_info(turns)")
        }
        if "task_id" not in turn_columns:
            self._connection.execute("ALTER TABLE turns ADD COLUMN task_id TEXT")
        message_columns = {
            row[1] for row in self._connection.execute("PRAGMA table_info(turn_messages)")
        }
        if "search_text" not in message_columns:
            self._connection.execute("ALTER TABLE turn_messages ADD COLUMN search_text TEXT")
            for row in self._connection.execute("SELECT rowid, message_json FROM turn_messages").fetchall():
                try:
                    message = json.loads(row["message_json"])
                except (TypeError, ValueError, json.JSONDecodeError):
                    continue
                if isinstance(message, dict):
                    self._connection.execute(
                        "UPDATE turn_messages SET search_text = ? WHERE rowid = ?",
                        (self._search_text(message), row["rowid"]),
                    )
        notification_columns = {
            row[1] for row in self._connection.execute("PRAGMA table_info(turn_notifications)")
        }
        if "read_at" not in notification_columns:
            self._connection.execute("ALTER TABLE turn_notifications ADD COLUMN read_at INTEGER")
        # A root belongs to at most one Python project group, including when
        # two Main callers race to create groups in the same database.
        self._connection.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS project_group_roots_path_unique "
            "ON project_group_roots(path)"
        )
        if version in (1, 2):
            self._migrate_v1_project_groups()
        self._artifacts = ArtifactStore(
            db_path.parent / f"{db_path.name}.artifacts",
            self._connection,
            legacy_directory=db_path.parent / "artifacts",
        )
        snapshot_columns = {
            row[1] for row in self._connection.execute("PRAGMA table_info(workspace_snapshots)")
        }
        if "seen_lines_json" not in snapshot_columns:
            self._connection.execute("ALTER TABLE workspace_snapshots ADD COLUMN seen_lines_json TEXT")
        session_cols = {
            row[1] for row in self._connection.execute("PRAGMA table_info(sessions)")
        }
        if "deleted_at_ms" not in session_cols:
            self._connection.execute("ALTER TABLE sessions ADD COLUMN deleted_at_ms INTEGER DEFAULT NULL")
        if "mode" not in session_cols:
            self._connection.execute("ALTER TABLE sessions ADD COLUMN mode TEXT NOT NULL DEFAULT 'agent'")
        if "permission_mode" not in session_cols:
            self._connection.execute("ALTER TABLE sessions ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'inherit'")
        self._connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_sessions_deleted ON sessions(deleted_at_ms) WHERE deleted_at_ms IS NOT NULL"
        )
        self._connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status)"
        )
        if version < SCHEMA_VERSION:
            self._connection.execute("DROP TABLE IF EXISTS host_migrations")
            self._connection.execute("DROP TABLE IF EXISTS migration_checkpoints")
            self._connection.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
        self._connection.commit()
        self._recover_running_turns()
        self._recover_collaboration()
        self._recover_plan_approvals()
        self._recover_scheduled_runs()
        self._recover_orphaned_worktrees()

    @staticmethod
    def _now_ms() -> int:
        import time

        return int(time.time() * 1000)

    def _collaboration_row(self, row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "pluginId": row["plugin_id"],
            "sourceSessionId": row["source_session_id"],
            "sourceTitle": row["source_title"],
            "targetSessionId": row["target_session_id"],
            "targetTitle": row["target_title"],
            "kind": row["kind"],
            "content": row["content"],
            "status": row["status"],
            "notifyOnCompletion": bool(row["notify_on_completion"]),
            **({"turnId": row["turn_id"]} if row["turn_id"] else {}),
            **({"replyToMessageId": row["reply_to_message_id"]} if row["reply_to_message_id"] else {}),
            **({"result": row["result"]} if row["result"] is not None else {}),
            **({"error": row["error"]} if row["error"] is not None else {}),
            "createdAt": datetime.fromtimestamp(row["created_at"] / 1000, timezone.utc).isoformat(),
            "updatedAt": datetime.fromtimestamp(row["updated_at"] / 1000, timezone.utc).isoformat(),
        }

    def _collaboration_message(self, message_id: str) -> dict[str, Any] | None:
        row = self._connection.execute(
            "SELECT * FROM session_collaboration_messages WHERE id = ?", (message_id,)
        ).fetchone()
        return self._collaboration_row(row) if row else None

    def _collaboration_title(self, session_id: str) -> str:
        row = self._connection.execute(
            "SELECT title FROM sessions WHERE id = ? AND deleted_at_ms IS NULL", (session_id,)
        ).fetchone()
        if row is None:
            raise KeyError(f"session not found: {session_id}")
        return str(row["title"] or session_id)

    def _collaboration_mode(self, session_id: str) -> str:
        row = self._connection.execute(
            "SELECT mode FROM sessions WHERE id = ? AND deleted_at_ms IS NULL", (session_id,)
        ).fetchone()
        if row is None:
            raise KeyError(f"session not found: {session_id}")
        return str(row["mode"] or "agent")

    def _collaboration_permission_mode(self, session_id: str) -> str:
        row = self._connection.execute(
            "SELECT permission_mode FROM sessions WHERE id = ? AND deleted_at_ms IS NULL", (session_id,)
        ).fetchone()
        if row is None:
            raise KeyError(f"session not found: {session_id}")
        mode = str(row["permission_mode"] or "inherit")
        if mode == "inherit":
            settings = self.get_setting("app")
            mode = str(settings.get("defaultPermissionMode") or "ask") if isinstance(settings, dict) else "ask"
        return mode if mode in {"ask", "accept-edits", "auto"} else "ask"

    @staticmethod
    def _collaboration_rank(mode: str) -> int:
        return {"ask": 0, "accept-edits": 1, "auto": 2}.get(mode, 0)

    def _collaboration_check_target(self, session_id: str, ceiling: str) -> None:
        if self._collaboration_mode(session_id) != "agent":
            raise PermissionError("PERMISSION_DENIED: session communication requires Agent mode")
        if self._collaboration_rank(self._collaboration_permission_mode(session_id)) > self._collaboration_rank(ceiling):
            raise PermissionError("PERMISSION_DENIED: target permission mode exceeds the sending session's authorization")

    def _collaboration_hops(self, source_session_id: str, source_turn_id: str | None) -> int:
        if source_turn_id:
            turn = self._connection.execute(
                "SELECT status FROM turns WHERE id = ? AND session_id = ?",
                (source_turn_id, source_session_id),
            ).fetchone()
            if turn is None or turn["status"] != "running":
                raise PermissionError("PERMISSION_DENIED: sending turn is no longer active")
            parent = self._connection.execute(
                "SELECT remaining_hops FROM session_collaboration_messages WHERE turn_id = ?",
                (source_turn_id,),
            ).fetchone()
            remaining = int(parent["remaining_hops"]) if parent else 9
        else:
            remaining = 9
        if remaining - 1 < 1:
            raise ValueError("LIMIT_EXCEEDED: autonomous communication limit reached; await user input")
        return remaining - 1

    def _collaboration_insert_callback(self, message: sqlite3.Row) -> dict[str, Any] | None:
        if not message["notify_on_completion"] or message["kind"] == "completion":
            return None
        if self._connection.execute(
            "SELECT 1 FROM session_collaboration_messages WHERE reply_to_message_id = ? AND kind = 'completion'",
            (message["id"],),
        ).fetchone():
            row = self._connection.execute(
                "SELECT * FROM session_collaboration_messages WHERE reply_to_message_id = ? AND kind = 'completion'",
                (message["id"],),
            ).fetchone()
            return self._collaboration_row(row) if row else None
        if self._connection.execute(
            "SELECT 1 FROM sessions WHERE id = ? AND deleted_at_ms IS NULL", (message["source_session_id"],)
        ).fetchone() is None:
            return None
        content = self._json({
            "sessionId": message["target_session_id"], "messageId": message["id"],
            "turnId": message["turn_id"], "status": message["status"],
            "result": message["result"], "error": message["error"],
        })
        now = self._now_ms()
        self._connection.execute(
            """INSERT INTO session_collaboration_messages(
                id, plugin_id, source_session_id, source_title, target_session_id, target_title,
                kind, content, status, notify_on_completion, turn_id, reply_to_message_id,
                idempotency_key, remaining_hops, permission_ceiling, result, error, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'completion', ?, 'queued', 0, NULL, ?, ?, ?, ?, NULL, NULL, ?, ?)""",
            (
                self._id("session_message"), message["plugin_id"], message["target_session_id"],
                message["target_title"], message["source_session_id"], message["source_title"],
                content, message["id"], f"completion:{message['id']}",
                max(0, int(message["remaining_hops"]) - 1), message["permission_ceiling"], now, now,
            ),
        )
        row = self._connection.execute(
            "SELECT * FROM session_collaboration_messages WHERE reply_to_message_id = ?",
            (message["id"],),
        ).fetchone()
        return self._collaboration_row(row) if row else None

    def _collaboration_send(self, params: dict[str, Any], target_session_id: str, kind: str) -> dict[str, Any]:
        source = str(params.get("sourceSessionId") or "").strip()
        plugin = str(params.get("pluginId") or "").strip()
        content = str(params.get("content") or "")
        key = str(params.get("idempotencyKey") or "").strip()
        source_turn = str(params.get("sourceTurnId") or "").strip() or None
        notify = params.get("notifyOnCompletion", True)
        if not source or not plugin or not target_session_id or not key or not content:
            raise ValueError("sourceSessionId, pluginId, content, idempotencyKey and target session are required")
        if len(content) > 65_536 or len(key) > 256 or len(source) > 256 or len(plugin) > 256:
            raise ValueError("session collaboration input exceeds its limit")
        if not isinstance(notify, bool):
            raise ValueError("notifyOnCompletion must be a boolean")
        existing = self._connection.execute(
            "SELECT * FROM session_collaboration_messages WHERE plugin_id = ? AND source_session_id = ? AND idempotency_key = ?",
            (plugin, source, key),
        ).fetchone()
        if existing:
            if (existing["target_session_id"], existing["content"], existing["kind"], bool(existing["notify_on_completion"])) != (target_session_id, content, kind, notify):
                raise RuntimeError("IDEMPOTENCY_CONFLICT: key was already used for another message")
            return self._collaboration_row(existing)
        if source == target_session_id:
            raise ValueError("INVALID_ARGUMENT: cannot send a session message to itself")
        if self._collaboration_mode(source) != "agent":
            raise PermissionError("PERMISSION_DENIED: session communication requires Agent mode")
        self._collaboration_check_target(target_session_id, self._collaboration_permission_mode(source))
        pending = self._connection.execute(
            "SELECT COUNT(*) FROM session_collaboration_messages WHERE target_session_id = ? AND status = 'queued'",
            (target_session_id,),
        ).fetchone()[0]
        if pending >= 8:
            raise RuntimeError("AGENT_BUSY: target session inbox is full")
        now = self._now_ms()
        source_title = self._collaboration_title(source)
        target_title = self._collaboration_title(target_session_id)
        self._connection.execute(
            """INSERT INTO session_collaboration_messages(
                id, plugin_id, source_session_id, source_title, target_session_id, target_title,
                kind, content, status, notify_on_completion, turn_id, reply_to_message_id,
                idempotency_key, remaining_hops, permission_ceiling, result, error, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, NULL, NULL, ?, ?, ?, NULL, NULL, ?, ?)""",
            (
                self._id("session_message"), plugin, source, source_title, target_session_id, target_title,
                kind, content, int(notify), key, self._collaboration_hops(source, source_turn),
                self._collaboration_permission_mode(source), now, now,
            ),
        )
        row = self._connection.execute(
            "SELECT * FROM session_collaboration_messages WHERE plugin_id = ? AND source_session_id = ? AND idempotency_key = ?",
            (plugin, source, key),
        ).fetchone()
        return self._collaboration_row(row)

    def _collaboration_spawn(self, params: dict[str, Any]) -> dict[str, Any]:
        source = str(params.get("sourceSessionId") or "").strip()
        plugin = str(params.get("pluginId") or "").strip()
        key = str(params.get("idempotencyKey") or "").strip()
        content = str(params.get("content") or "")
        if not source or not plugin or not key or not content:
            raise ValueError("sourceSessionId, pluginId, content and idempotencyKey are required")
        existing = self._connection.execute(
            "SELECT * FROM session_collaboration_messages WHERE plugin_id = ? AND source_session_id = ? AND idempotency_key = ?",
            (plugin, source, key),
        ).fetchone()
        if existing:
            if existing["kind"] != "task" or existing["content"] != content:
                raise RuntimeError("IDEMPOTENCY_CONFLICT")
            return {"sessionId": existing["target_session_id"], "message": self._collaboration_row(existing)}
        if self._connection.execute(
            "SELECT 1 FROM session_collaboration_links WHERE session_id = ?", (source,)
        ).fetchone():
            raise PermissionError("PERMISSION_DENIED: workers cannot create further workers")
        active_parent = self._connection.execute(
            """SELECT COUNT(*) FROM session_collaboration_links l
               WHERE l.created_by_session_id = ? AND l.plugin_id = ?
               AND (EXISTS(SELECT 1 FROM turns t WHERE t.session_id = l.session_id AND t.status = 'running')
                    OR EXISTS(SELECT 1 FROM session_collaboration_messages m WHERE m.target_session_id = l.session_id AND m.status IN ('queued','running')))""",
            (source, plugin),
        ).fetchone()[0]
        if active_parent >= 4:
            raise ValueError("LIMIT_EXCEEDED: active worker limit reached")
        parent = self._connection.execute(
            "SELECT project_root, mode, permission_mode FROM sessions WHERE id = ? AND deleted_at_ms IS NULL", (source,)
        ).fetchone()
        if parent is None:
            raise KeyError("NOT_FOUND: parent session")
        title = str(params.get("title") or content[:80]).strip()[:80] or "Delegated task"
        child = self.create_session(str(parent["project_root"]), title)
        self._connection.execute(
            "INSERT INTO session_collaboration_links(session_id, created_by_session_id, plugin_id, created_at) VALUES (?, ?, ?, ?)",
            (child["id"], source, plugin, self._now_ms()),
        )
        message = self._collaboration_send({**params, "sourceSessionId": source}, child["id"], "task")
        return {"sessionId": child["id"], "message": message}

    def _collaboration_status(self, session_id: str) -> dict[str, Any]:
        title = self._collaboration_title(session_id)
        turn = self._connection.execute(
            "SELECT id, status FROM turns WHERE session_id = ? ORDER BY created_at_ms DESC, rowid DESC LIMIT 1",
            (session_id,),
        ).fetchone()
        current = self._connection.execute(
            """SELECT * FROM session_collaboration_messages WHERE target_session_id = ?
               ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, created_at DESC, rowid DESC LIMIT 1""",
            (session_id,),
        ).fetchone()
        status = {"running": "running", "completed": "completed", "error": "failed", "aborted": "cancelled"}.get(turn["status"] if turn else "", "idle")
        if current and (status != "running" or not turn or current["status"] in {"queued", "running"} or current["turn_id"] == turn["id"]):
            status = current["status"]
        result: dict[str, Any] = {
            "sessionId": session_id, "title": title, "status": status,
            "observedAt": datetime.fromtimestamp(self._now_ms() / 1000, timezone.utc).isoformat(),
            "recentExchanges": [],
        }
        link = self._connection.execute(
            "SELECT l.created_by_session_id, COALESCE(NULLIF(s.title, ''), l.created_by_session_id) AS title, s.id IS NOT NULL AND s.deleted_at_ms IS NULL AS available FROM session_collaboration_links l LEFT JOIN sessions s ON s.id = l.created_by_session_id WHERE l.session_id = ?",
            (session_id,),
        ).fetchone()
        if link:
            result["createdBySession"] = {"sessionId": link["created_by_session_id"], "title": link["title"], "available": bool(link["available"])}
        created = self._connection.execute(
            "SELECT s.id, COALESCE(NULLIF(s.title, ''), s.id) AS title FROM session_collaboration_links l JOIN sessions s ON s.id = l.session_id WHERE l.created_by_session_id = ? AND s.deleted_at_ms IS NULL ORDER BY l.created_at DESC, l.session_id DESC LIMIT 8",
            (session_id,),
        ).fetchall()
        if created:
            result["createdSessions"] = [{"sessionId": row["id"], "title": row["title"], "available": True} for row in created]
        rows = self._connection.execute(
            "SELECT * FROM session_collaboration_messages WHERE source_session_id = ? OR target_session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 4",
            (session_id, session_id),
        ).fetchall()
        peer_ids = {row["source_session_id"] if row["target_session_id"] == session_id else row["target_session_id"] for row in rows}
        available = {row["id"] for row in self._connection.execute("SELECT id FROM sessions WHERE id IN (%s) AND deleted_at_ms IS NULL" % ",".join("?" for _ in peer_ids), tuple(peer_ids)).fetchall()} if peer_ids else set()
        for row in rows:
            incoming = row["target_session_id"] == session_id
            peer = row["source_session_id"] if incoming else row["target_session_id"]
            result["recentExchanges"].append({
                "messageId": row["id"], "direction": "incoming" if incoming else "outgoing",
                "peer": {"sessionId": peer, "title": row["source_title"] if incoming else row["target_title"], "available": peer in available},
                "kind": row["kind"], "status": row["status"], "preview": row["content"][:240],
                "createdAt": datetime.fromtimestamp(row["created_at"] / 1000, timezone.utc).isoformat(),
            })
        if current and (current["status"] in {"queued", "running"} or not turn or current["turn_id"] == (turn["id"] if turn else None)):
            task: dict[str, Any] = {
                "messageId": current["id"],
                "senderSession": {"sessionId": current["source_session_id"], "title": current["source_title"], "available": current["source_session_id"] in available},
                "text": current["content"][:512], "status": current["status"], "createdAt": datetime.fromtimestamp(current["created_at"] / 1000, timezone.utc).isoformat(),
            }
            if current["turn_id"]:
                task["turnId"] = current["turn_id"]
            result["currentTask"] = task
            if current["status"] not in {"queued", "running"}:
                result["result"] = {"messageId": current["id"], "turnId": current["turn_id"], "status": current["status"], "text": current["result"], "error": current["error"]}
        return result

    def _collaboration_bind_locked(self, message_id: str, turn_id: str) -> None:
        turn = self._connection.execute("SELECT id, session_id, status FROM turns WHERE id = ?", (turn_id,)).fetchone()
        message = self._connection.execute("SELECT * FROM session_collaboration_messages WHERE id = ?", (message_id,)).fetchone()
        if turn is None or message is None:
            raise KeyError("session collaboration turn or message not found")
        if turn["status"] != "running" or message["status"] != "queued" or message["target_session_id"] != turn["session_id"]:
            raise RuntimeError("CONFLICT: session message already claimed or settled")
        self._connection.execute(
            "UPDATE session_collaboration_messages SET status = 'running', turn_id = ?, updated_at = ? WHERE id = ? AND status = 'queued'",
            (turn_id, self._now_ms(), message_id),
        )

    def _collaboration_settle_locked(self, turn_id: str) -> dict[str, Any] | None:
        message = self._connection.execute(
            "SELECT * FROM session_collaboration_messages WHERE turn_id = ?", (turn_id,)
        ).fetchone()
        if message is None:
            return None
        turn = self._connection.execute("SELECT status, error_code FROM turns WHERE id = ?", (turn_id,)).fetchone()
        if turn is None or turn["status"] not in {"completed", "error", "cancelled"}:
            return None
        outcome = {"completed": "completed", "error": "failed", "cancelled": "cancelled"}[turn["status"]]
        result = None
        if outcome == "completed":
            row = self._connection.execute(
                "SELECT message_json FROM turn_messages WHERE turn_id = ? ORDER BY sequence DESC", (turn_id,)
            ).fetchall()
            for item in row:
                value = json.loads(item["message_json"])
                if value.get("role") == "assistant":
                    result = str(value.get("content") or "")[:12_000]
                    break
        self._connection.execute(
            "UPDATE session_collaboration_messages SET status = ?, result = ?, error = ?, updated_at = ? WHERE id = ?",
            (outcome, result, turn["error_code"], self._now_ms(), message["id"]),
        )
        updated = self._connection.execute("SELECT * FROM session_collaboration_messages WHERE id = ?", (message["id"],)).fetchone()
        return self._collaboration_insert_callback(updated) if updated else None

    def _recover_collaboration(self) -> None:
        with self._lock, self._connection:
            self._connection.execute(
                """UPDATE session_collaboration_messages SET status = 'interrupted', error = 'Execution interrupted by application restart', updated_at = ?
                   WHERE status = 'running' OR (status = 'queued' AND NOT EXISTS(SELECT 1 FROM turn_queue q WHERE q.session_message_id = session_collaboration_messages.id))""",
                (self._now_ms(),),
            )

    def _collaboration_cancel(self, params: dict[str, Any]) -> dict[str, Any]:
        session_id = str(params.get("sessionId") or "").strip()
        if not session_id:
            raise ValueError("sessionId is required")
        self._collaboration_title(session_id)
        selected = str(params.get("messageId") or "").strip() or None
        plugin = str(params.get("pluginId") or "").strip() or None
        source = str(params.get("sourceSessionId") or "").strip() or None
        if selected:
            row = self._connection.execute(
                "SELECT target_session_id FROM session_collaboration_messages WHERE id = ?", (selected,)
            ).fetchone()
            if row is None:
                raise KeyError("session message not found")
            if row["target_session_id"] != session_id:
                raise PermissionError("PERMISSION_DENIED: message belongs to another session")
        rows = self._connection.execute(
            """SELECT * FROM session_collaboration_messages
               WHERE target_session_id = ? AND status IN ('queued', 'running')
               AND (? IS NULL OR id = ?)""",
            (session_id, selected, selected),
        ).fetchall()
        message_ids: list[str] = []
        running_turn_ids: list[str] = []
        for row in rows:
            if (plugin and plugin != row["plugin_id"]) or (source and source != row["source_session_id"]):
                if selected:
                    raise PermissionError("PERMISSION_DENIED: cannot cancel another sender's message")
                continue
            if row["status"] == "running":
                if row["turn_id"]:
                    running_turn_ids.append(row["turn_id"])
                continue
            self._connection.execute("DELETE FROM turn_queue WHERE session_message_id = ?", (row["id"],))
            self._connection.execute(
                "UPDATE session_collaboration_messages SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'queued'",
                (self._now_ms(), row["id"]),
            )
            updated = self._connection.execute("SELECT * FROM session_collaboration_messages WHERE id = ?", (row["id"],)).fetchone()
            if updated:
                self._collaboration_insert_callback(updated)
            message_ids.append(row["id"])
        return {"sessionId": session_id, "cancelled": True, "sessionRetained": True, "messageIds": message_ids, "runningTurnIds": running_turn_ids}

    @staticmethod
    def _json(value: object) -> str:
        if isinstance(value, sqlite3.Row):
            value = dict(value)
        return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)

    @staticmethod
    def _id(prefix: str) -> str:
        return f"{prefix}_{uuid.uuid4().hex}"

    def _next_turn_created_at(self, session_id: str) -> int:
        now = self._clock()
        latest = self._connection.execute(
            "SELECT MAX(created_at_ms) FROM turns WHERE session_id = ?", (session_id,)
        ).fetchone()[0]
        # Keep FIFO deterministic when a controlled clock or system clock repeats.
        return max(now, (latest or 0) + 1)

    def _queue_entry(self, row: sqlite3.Row) -> dict[str, Any]:
        entry = dict(row)
        for key in ("attachments_json", "voice_origin_json"):
            json_key = key.removesuffix("_json")
            raw = entry.pop(key, None)
            if raw:
                try:
                    entry[json_key] = json.loads(raw)
                except (TypeError, ValueError):
                    entry[json_key] = None
        entry["sessionId"] = entry.pop("session_id")
        entry["idempotencyKey"] = entry.pop("idempotency_key")
        entry["inputHash"] = entry.pop("input_hash")
        entry["sessionMessageId"] = entry.pop("session_message_id")
        entry["userMessageId"] = entry.pop("user_message_id")
        entry["permissionMode"] = entry.pop("permission_mode")
        entry["createdAt"] = datetime.fromtimestamp(entry.pop("created_at") / 1000, timezone.utc).isoformat()
        return entry

    def queue_push(self, input: dict[str, Any]) -> dict[str, Any]:
        session_id = str(input.get("sessionId") or "")
        content = str(input.get("content") or "")
        if not session_id or not content:
            raise ValueError("sessionId and content are required")
        principal = str(input.get("principal") or "user")
        idempotency_key = input.get("idempotencyKey")
        input_hash = str(input.get("inputHash") or hashlib.sha256(content.encode()).hexdigest())
        with self._lock, self._connection:
            self.get_session(session_id)
            if idempotency_key:
                existing = self._connection.execute(
                    "SELECT * FROM turn_queue WHERE session_id = ? AND principal = ? AND idempotency_key = ?",
                    (session_id, principal, str(idempotency_key)),
                ).fetchone()
                if existing:
                    if existing["input_hash"] != input_hash:
                        raise RuntimeError("IDEMPOTENCY_CONFLICT")
                    return self._queue_entry(existing)
            count = self._connection.execute(
                "SELECT COUNT(*) FROM turn_queue WHERE session_id = ?", (session_id,)
            ).fetchone()[0]
            if count >= MAX_QUEUED_TURNS_PER_SESSION:
                raise RuntimeError("QUEUE_FULL")
            position = self._connection.execute(
                "SELECT COALESCE(MAX(position), -1) + 1 FROM turn_queue WHERE session_id = ?", (session_id,)
            ).fetchone()[0]
            entry_id = str(input.get("id") or self._id("queue"))
            attachments = input.get("attachments")
            voice_origin = input.get("voiceOrigin")
            self._connection.execute(
                """INSERT INTO turn_queue(
                    id, session_id, principal, idempotency_key, input_hash, content,
                    attachments_json, session_message_id, user_message_id, permission_mode,
                    position, priority, voice_origin_json, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)""",
                (
                    entry_id, session_id, principal, idempotency_key, input_hash, content,
                    self._json(attachments) if attachments is not None else None,
                    input.get("sessionMessageId"), input.get("userMessageId"),
                    str(input.get("permissionMode") or "ask"), position,
                    self._json(voice_origin) if voice_origin is not None else None, self._now_ms(),
                ),
            )
            return self._queue_entry(self._connection.execute(
                "SELECT * FROM turn_queue WHERE id = ?", (entry_id,)
            ).fetchone())

    def queue_list(self, session_id: str = "") -> list[dict[str, Any]]:
        with self._lock:
            if session_id:
                rows = self._connection.execute(
                    "SELECT * FROM turn_queue WHERE session_id = ? ORDER BY (priority IS NULL), priority, position",
                    (session_id,),
                ).fetchall()
            else:
                rows = self._connection.execute(
                    "SELECT * FROM turn_queue ORDER BY session_id, (priority IS NULL), priority, position"
                ).fetchall()
            return [self._queue_entry(row) for row in rows]

    def queue_remove(self, entry_id: str) -> bool:
        with self._lock, self._connection:
            return self._connection.execute("DELETE FROM turn_queue WHERE id = ?", (entry_id,)).rowcount > 0

    def queue_prioritize(self, entry_id: str) -> dict[str, Any]:
        with self._lock, self._connection:
            row = self._connection.execute("SELECT * FROM turn_queue WHERE id = ?", (entry_id,)).fetchone()
            if row is None:
                raise KeyError("queue entry not found")
            if row["priority"] is None:
                max_priority = self._connection.execute(
                    "SELECT COALESCE(MAX(priority), -1) + 1 FROM turn_queue WHERE session_id = ?",
                    (row["session_id"],),
                ).fetchone()[0]
                self._connection.execute("UPDATE turn_queue SET priority = ? WHERE id = ?", (max_priority, entry_id))
            return self._queue_entry(self._connection.execute("SELECT * FROM turn_queue WHERE id = ?", (entry_id,)).fetchone())

    def queue_reorder(self, entry_id: str, direction: str) -> bool:
        if direction not in {"up", "down"}:
            raise ValueError("direction must be up or down")
        with self._lock, self._connection:
            row = self._connection.execute("SELECT * FROM turn_queue WHERE id = ?", (entry_id,)).fetchone()
            if row is None:
                raise KeyError("queue entry not found")
            step = -1 if direction == "up" else 1
            sibling = self._connection.execute(
                "SELECT * FROM turn_queue WHERE session_id = ? AND position = ?",
                (row["session_id"], row["position"] + step),
            ).fetchone()
            if sibling is None:
                return False
            self._connection.execute("UPDATE turn_queue SET position = ? WHERE id = ?", (sibling["position"], entry_id))
            self._connection.execute("UPDATE turn_queue SET position = ? WHERE id = ?", (row["position"], sibling["id"]))
            return True

    @staticmethod
    def canonical_project_root(raw: str) -> Path:
        if not raw or "\x00" in raw:
            raise ValueError("project_root must be a non-empty path")
        root = Path(raw).expanduser().resolve(strict=True)
        if not root.is_dir():
            raise ValueError("project_root must be a directory")
        return root

    def _session_workspace(self, session: sqlite3.Row | dict[str, Any]) -> Path:
        """Resolve a session's tool workspace (ADR 0124).

        Temporary sessions keep an empty project_root and use their own
        scratch directory, created on first use.
        """
        raw = str(session["project_root"] or "")
        if raw:
            return Path(raw)
        root = self._data_dir / "scratch" / str(session["id"])
        root.mkdir(parents=True, exist_ok=True)
        return root

    @staticmethod
    def _stored_project_path(raw: str) -> Path:
        if not raw or "\x00" in raw:
            raise ValueError("project group root must be a non-empty path")
        return Path(raw).expanduser().resolve(strict=False)

    @staticmethod
    def _project_display_name(path: str) -> str:
        return Path(path).name or path

    @staticmethod
    def _memory_default() -> dict[str, Any]:
        return {"content": "", "entries": [], "updatedAt": 0}

    def _migrate_v1_project_groups(self) -> None:
        rows = self._connection.execute(
            "SELECT project_root, MIN(created_at_ms) AS created_at, "
            "MAX(updated_at_ms) AS updated_at FROM sessions GROUP BY project_root"
        ).fetchall()
        for row in rows:
            path = str(self._stored_project_path(row["project_root"]))
            group_id = "group_" + hashlib.sha256(path.encode()).hexdigest()[:32]
            self._connection.execute(
                "INSERT OR IGNORE INTO project_groups "
                "(id, name, primary_path, created_at_ms, updated_at_ms, last_opened_at_ms) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (
                    group_id,
                    self._project_display_name(path),
                    path,
                    row["created_at"],
                    row["updated_at"],
                    row["updated_at"],
                ),
            )
            self._connection.execute(
                "INSERT OR IGNORE INTO project_group_roots(group_id, path, name, position) "
                "VALUES (?, ?, ?, 0)",
                (group_id, path, self._project_display_name(path)),
            )
            self._ensure_project_group_settings(group_id)

    def replace_project_group_session_roots(self, session_roots: list[str]) -> None:
        """Replace the Python Session-root snapshot used by project group edits."""
        if not isinstance(session_roots, list):
            raise ValueError("project group session roots are invalid")
        normalized = {str(self._stored_project_path(path)) for path in session_roots}
        payload_size = len(self._json(sorted(normalized)).encode())
        if payload_size > MAX_PROJECT_GROUP_SESSION_ROOTS_BYTES:
            raise ValueError("project group session roots are too large")
        with self._lock, self._connection:
            self._connection.execute("DELETE FROM project_group_session_roots")
            self._connection.executemany(
                "INSERT INTO project_group_session_roots(path) VALUES (?)",
                [(path,) for path in sorted(normalized)],
            )

    def close(self) -> None:
        with self._background_lock:
            for task in self._background_tasks.values():
                process = task["process"]
                if process.poll() is None:
                    try:
                        os.killpg(process.pid, signal.SIGTERM)
                    except (OSError, ProcessLookupError):
                        process.kill()
        with self._lock:
            self._connection.close()

    def start_background_task(self, session_id: str, command: str, shell_id: str) -> dict[str, Any]:
        if shell_id != "bash":
            raise ValueError(f"unknown command shell id '{shell_id}'")
        session = self.get_session(session_id)
        executable = shutil.which("bash") or "/bin/bash"
        task_id = self._id("background")
        with self._background_lock:
            running = [task for task in self._background_tasks.values() if task["state"] == "running"]
            running_here = sum(task["sessionId"] == session_id for task in running)
            if running_here >= MAX_BACKGROUND_TASKS_PER_SESSION:
                raise ValueError("maximum background tasks for this session reached; stop one first")
            if len(running) >= MAX_BACKGROUND_TASKS_TOTAL:
                raise ValueError("maximum background tasks reached; stop one first")
            process = subprocess.Popen(
                [executable, "-lc", command],
                cwd=str(self._session_workspace(session)),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                start_new_session=True,
            )
            task: dict[str, Any] = {
                "id": task_id, "sessionId": session_id, "command": command,
                "commandShellId": shell_id, "process": process,
                "startedAt": time.monotonic(), "state": "running", "exitCode": None,
                "stdout": [], "stderr": [], "stdoutBytes": 0, "stderrBytes": 0,
                "truncated": False,
            }
            self._background_tasks[task_id] = task

        def drain(stream: Any, key: str, bytes_key: str) -> None:
            try:
                while True:
                    chunk = stream.read(8192)
                    if not chunk:
                        break
                    text = chunk.decode("utf-8", errors="replace")
                    with self._background_lock:
                        task[key].append(text)
                        task[bytes_key] += len(chunk)
                        while task[bytes_key] > 256 * 1024 and len(task[key]) > 1:
                            task[bytes_key] -= len(task[key].pop(0).encode("utf-8"))
                            task["truncated"] = True
            finally:
                stream.close()

        def supervise() -> None:
            readers = [
                threading.Thread(target=drain, args=(process.stdout, "stdout", "stdoutBytes"), daemon=True),
                threading.Thread(target=drain, args=(process.stderr, "stderr", "stderrBytes"), daemon=True),
            ]
            for reader in readers:
                reader.start()
            exit_code = process.wait()
            for reader in readers:
                reader.join(timeout=1)
            with self._background_lock:
                task["exitCode"] = exit_code
                task["state"] = "stopped" if task.get("stopRequested") else ("exited" if exit_code == 0 else "failed")

        threading.Thread(target=supervise, daemon=True).start()
        return {
            "backgroundTaskId": task_id,
            "command": command,
            "commandShellId": shell_id,
        }

    def list_background_tasks(self) -> dict[str, Any]:
        with self._background_lock:
            tasks = sorted(self._background_tasks.values(), key=lambda item: item["id"], reverse=True)
            return {
                "tasks": [{
                    "id": task["id"], "sessionId": task["sessionId"],
                    "command": task["command"], "commandShellId": task["commandShellId"],
                    "state": task["state"],
                    "elapsedMs": int((time.monotonic() - task["startedAt"]) * 1000),
                    "exitCode": task["exitCode"],
                } for task in tasks],
                "version": int(time.monotonic() * 1000),
            }

    def background_task_output(self, task_id: str) -> dict[str, Any]:
        with self._background_lock:
            task = self._background_tasks.get(task_id)
            if task is None:
                raise KeyError("task not found")
            return {
                "id": task["id"], "state": task["state"], "exitCode": task["exitCode"],
                "stdout": "".join(task["stdout"]), "stderr": "".join(task["stderr"]),
                "truncated": task["truncated"],
            }

    def stop_background_task(self, task_id: str) -> dict[str, Any]:
        with self._background_lock:
            task = self._background_tasks.get(task_id)
            if task is None:
                return {"ok": True, "found": False}
            process = task["process"]
            if task["state"] != "running":
                return {"ok": True, "found": False}
            task["stopRequested"] = True
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except (OSError, ProcessLookupError):
                process.kill()
            return {"ok": True, "found": True}

    def stop_session_background_tasks(self, session_id: str) -> None:
        with self._background_lock:
            for task in self._background_tasks.values():
                process = task["process"]
                if task["sessionId"] != session_id or task["state"] != "running":
                    continue
                task["stopRequested"] = True
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except (OSError, ProcessLookupError):
                    process.kill()

    def _command_request_hash(self, idempotency_key: str, request: dict[str, Any]) -> str:
        if len(idempotency_key) > 256:
            raise ValueError("idempotency_key must not exceed 256 characters")
        return hashlib.sha256(
            json.dumps(request, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()

    def _command_result(self, idempotency_key: str, request_hash: str, session_id: str = "") -> dict[str, Any] | None:
        if not idempotency_key:
            return None
        previous = self._connection.execute(
            "SELECT request_hash, result_json FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
            (session_id, idempotency_key),
        ).fetchone()
        if previous is None:
            return None
        if previous["request_hash"] != request_hash:
            raise RuntimeError("IDEMPOTENCY_CONFLICT")
        return json.loads(previous["result_json"])

    @staticmethod
    def _git(path: Path, args: list[str], *, timeout: float = 30.0) -> subprocess.CompletedProcess[str]:
        try:
            return subprocess.run(
                ["git", *args], cwd=path, text=True, capture_output=True,
                timeout=timeout, check=False,
            )
        except FileNotFoundError as error:
            raise WorktreeError("WORKTREE_GIT_MISSING", "git was not found") from error
        except subprocess.TimeoutExpired as error:
            raise WorktreeError("WORKTREE_GIT_TIMEOUT", "git operation timed out") from error

    @classmethod
    def _git_required(cls, path: Path, args: list[str], *, timeout: float = 30.0) -> str:
        result = cls._git(path, args, timeout=timeout)
        if result.returncode:
            detail = (result.stderr or result.stdout).strip()
            raise WorktreeError("WORKTREE_GIT_FAILED", detail or "git operation failed")
        return result.stdout.strip()

    @classmethod
    def _probe_worktree(cls, project_root: str) -> dict[str, str | bool]:
        project = Path(project_root).expanduser().resolve(strict=True)
        if not project.is_dir():
            raise WorktreeError("WORKTREE_NOT_GIT", "the project is not a directory")
        version = cls._git(project, ["--version"])
        if version.returncode:
            raise WorktreeError("WORKTREE_GIT_MISSING", "git was not found")
        inside = cls._git(project, ["rev-parse", "--is-inside-work-tree"])
        if inside.returncode or inside.stdout.strip() != "true":
            raise WorktreeError("WORKTREE_NOT_GIT", "the project is not inside a git working tree")
        if cls._git(project, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).returncode:
            raise WorktreeError("WORKTREE_NO_COMMITS", "the repository has no commits yet")
        head = cls._git(project, ["symbolic-ref", "--quiet", "HEAD"])
        prefix = "refs/heads/"
        if head.returncode or not head.stdout.strip().startswith(prefix):
            raise WorktreeError("WORKTREE_DETACHED_HEAD", "the project is on a detached HEAD")
        branch = head.stdout.strip()[len(prefix):]
        if cls._git(project, ["show-ref", "--verify", "--quiet", f"refs/heads/{WORKTREE_BRANCH_NAMESPACE}"]).returncode == 0:
            raise WorktreeError(
                "WORKTREE_BRANCH_NAMESPACE_TAKEN",
                f"a branch named `{WORKTREE_BRANCH_NAMESPACE}` already exists",
            )
        toplevel = Path(cls._git_required(project, ["rev-parse", "--show-toplevel"])).resolve()
        raw_prefix = cls._git_required(project, ["rev-parse", "--show-prefix"])
        raw_common = cls._git_required(project, ["rev-parse", "--git-common-dir"])
        common = (project / raw_common).resolve() if not Path(raw_common).is_absolute() else Path(raw_common).resolve()
        return {
            "toplevel": str(toplevel),
            "prefix": raw_prefix,
            "commonDir": str(common),
            "branch": branch,
        }

    @staticmethod
    def _repo_key(toplevel: str) -> str:
        name = Path(toplevel).name or "repo"
        safe = "".join(char if char.isascii() and (char.isalnum() or char in "-_") else "-" for char in name)[:24]
        digest = hashlib.sha256(toplevel.encode()).hexdigest()[:8]
        return f"{safe or 'repo'}-{digest}"

    def _worktree_row(self, session_id: str) -> sqlite3.Row | None:
        return self._connection.execute(
            "SELECT * FROM worktrees WHERE session_id = ? AND delegation_id IS NULL", (session_id,)
        ).fetchone()

    @staticmethod
    def _worktree_summary(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "branch": row["branch"],
            "status": row["status"],
            "setupStatus": row["setup_status"] or "none",
        }

    def _worktree_for_session(self, session_id: str) -> dict[str, Any] | None:
        row = self._worktree_row(session_id)
        return self._worktree_summary(row) if row else None

    def _copy_worktree_includes(self, source: Path, target: Path) -> None:
        include_file = source / ".worktreeinclude"
        if not include_file.is_file():
            return
        for raw in include_file.read_text(encoding="utf-8").splitlines():
            relative = raw.strip()
            if not relative or relative.startswith("#"):
                continue
            candidate = Path(relative)
            if candidate.is_absolute() or ".." in candidate.parts:
                raise WorktreeError("WORKTREE_INCLUDE_INVALID", f"invalid .worktreeinclude path: {relative}")
            source_path = (source / candidate).resolve()
            if source_path != source and source not in source_path.parents:
                raise WorktreeError("WORKTREE_INCLUDE_INVALID", f"invalid .worktreeinclude path: {relative}")
            if not source_path.exists():
                continue
            target_path = target / candidate
            if source_path.is_dir():
                shutil.copytree(source_path, target_path, symlinks=True, dirs_exist_ok=True)
            else:
                target_path.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source_path, target_path, follow_symlinks=False)

    def _worktree_setup_command(self, project_root: str) -> str | None:
        row = self._connection.execute(
            "SELECT command FROM worktree_setup_commands WHERE project_path = ?", (project_root,)
        ).fetchone()
        return str(row["command"]) if row else None

    def _run_worktree_setup(self, row_id: str, root: Path, project_root: str, command: str) -> None:
        try:
            result = subprocess.run(
                ["/bin/sh", "-lc", command], cwd=root, text=True, capture_output=True,
                timeout=30 * 60, check=False,
                env={**os.environ, "PI_PROJECT_ROOT": project_root, "PI_WORKTREE_ROOT": str(root)},
            )
            log = ((result.stdout or "") + ("\n" if result.stderr else "") + (result.stderr or ""))[-WORKTREE_SETUP_LOG_LIMIT:]
            status = "ok" if result.returncode == 0 else "failed"
        except Exception as error:
            log = str(error)[-WORKTREE_SETUP_LOG_LIMIT:]
            status = "failed"
        with self._lock, self._connection:
            self._connection.execute(
                "UPDATE worktrees SET setup_status = ?, setup_log = ?, updated_at = ? WHERE id = ?",
                (status, log, self._now_ms(), row_id),
            )

    def _create_worktree(self, session_id: str, project_root: str) -> sqlite3.Row:
        info = self._probe_worktree(project_root)
        project = Path(project_root).resolve()
        name = "".join(char for char in session_id if char.isascii() and char.isalnum())[:12]
        root = self._data_dir / "worktrees" / self._repo_key(str(info["toplevel"])) / name
        branch = f"{WORKTREE_BRANCH_NAMESPACE}/{name}"
        if root.exists():
            raise WorktreeError("WORKTREE_PATH_EXISTS", f"{root} already exists")
        if self._git(project, ["show-ref", "--verify", "--quiet", f"refs/heads/{branch}"]).returncode == 0:
            raise WorktreeError("WORKTREE_PATH_EXISTS", f"branch `{branch}` already exists")
        root.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        port = self._connection.execute(
            "SELECT COALESCE(MAX(port_base), 40990) + 10 FROM worktrees"
        ).fetchone()[0]
        now = self._now_ms()
        row_id = self._id("worktree")
        self._connection.execute(
            """INSERT INTO worktrees(
                id, session_id, delegation_id, path, common_dir, prefix, branch,
                owner_branch, status, setup_status, port_base, created_at, updated_at
            ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'creating', 'none', ?, ?, ?)""",
            (row_id, session_id, str(root), info["commonDir"], info["prefix"], branch, info["branch"], port, now, now),
        )
        try:
            self._git_required(project, ["worktree", "add", "-q", "-b", branch, str(root), str(info["branch"])])
            self._git_required(root, ["worktree", "lock", "--reason", f"PI-Desktop session {session_id}", str(root)])
            self._copy_worktree_includes(Path(str(info["toplevel"])), root)
            command = self._worktree_setup_command(str(project))
            self._connection.execute(
                "UPDATE worktrees SET status = 'active', setup_status = ?, updated_at = ? WHERE id = ?",
                ("running" if command else "none", self._now_ms(), row_id),
            )
            row = self._connection.execute("SELECT * FROM worktrees WHERE id = ?", (row_id,)).fetchone()
            if command:
                threading.Thread(
                    target=self._run_worktree_setup,
                    args=(row_id, root, str(project), command),
                    daemon=True,
                ).start()
            return row
        except Exception:
            try:
                self._git(project, ["worktree", "remove", "--force", str(root)])
            finally:
                if root.is_dir() and not root.is_symlink():
                    shutil.rmtree(root, ignore_errors=True)
                if self._git(project, ["show-ref", "--verify", "--quiet", f"refs/heads/{branch}"]).returncode == 0:
                    self._git(project, ["branch", "-D", branch])
                self._connection.execute("DELETE FROM worktrees WHERE id = ?", (row_id,))
            raise

    def _remove_worktree(
        self, row: sqlite3.Row, session_id: str, project_root: str | None = None
    ) -> bool:
        project = Path(
            project_root
            if project_root is not None
            else self.get_session(session_id, include_deleted=True)["project_root"]
        )
        root = Path(row["path"])
        managed_root = (self._data_dir / "worktrees").resolve()
        candidate = root.parent.resolve() / root.name if root.is_symlink() else root.resolve()
        if managed_root not in candidate.parents:
            raise WorktreeError("WORKTREE_PATH_INVALID", f"refusing to remove unmanaged path: {root}")
        git_ready = (
            project.is_absolute()
            and project.is_dir()
            and self._git(project, ["rev-parse", "--git-dir"]).returncode == 0
        )
        pruned = False
        if root.is_symlink() or (root.exists() and not root.is_dir()):
            root.unlink()
            pruned = True
        elif root.is_dir():
            if git_ready:
                self._git(project, ["worktree", "unlock", str(root)])
                self._git_required(project, ["worktree", "remove", "--force", str(root)])
            else:
                shutil.rmtree(root)
                pruned = True
        else:
            pruned = True
        if git_ready:
            if not root.is_dir():
                self._git(project, ["worktree", "unlock", str(root)])
            if pruned:
                self._git(project, ["worktree", "prune"])
            branch = self._git(project, ["show-ref", "--verify", "--quiet", f"refs/heads/{row['branch']}"])
            if branch.returncode == 0:
                self._git_required(project, ["branch", "-D", row["branch"]])
            elif branch.returncode != 1:
                raise WorktreeError(
                    "WORKTREE_GIT_FAILED",
                    (branch.stderr or branch.stdout).strip() or "git show-ref failed",
                )
            self._connection.execute("DELETE FROM worktrees WHERE id = ?", (row["id"],))
            return True
        self._connection.execute("UPDATE worktrees SET port_base = NULL WHERE id = ?", (row["id"],))
        return False

    @staticmethod
    def _worktree_project_path(row: sqlite3.Row) -> Path:
        common = Path(row["common_dir"])
        return common.parent if common.name == ".git" else common

    def _recover_orphaned_worktrees(self) -> None:
        rows = self._connection.execute(
            "SELECT * FROM worktrees WHERE session_id IS NULL AND delegation_id IS NULL"
        ).fetchall()
        for row in rows:
            root_existed = Path(row["path"]).exists()
            try:
                with self._connection:
                    cleaned = self._remove_worktree(row, "", self._worktree_project_path(row))
            except Exception as error:
                if root_existed:
                    print(f"worktree cleanup deferred for {row['id']}: {error}", file=sys.stderr)
            else:
                if not cleaned and root_existed:
                    print(f"worktree cleanup deferred for {row['id']}: git repository is unavailable", file=sys.stderr)

    def _worktree_status(self, row: sqlite3.Row) -> str:
        root = Path(row["path"])
        if not root.is_dir() or root.is_symlink():
            raise WorktreeError("WORKTREE_MISSING", "the isolated worktree folder no longer exists")
        result = self._git(root, ["status", "--porcelain"])
        if result.returncode:
            detail = (result.stderr or result.stdout).strip()
            raise WorktreeError("WORKTREE_GIT_FAILED", detail or "git status failed")
        return result.stdout.rstrip("\n")

    def _set_worktree_status(self, row_id: str, status: str) -> None:
        with self._lock, self._connection:
            self._connection.execute(
                "UPDATE worktrees SET status = ?, updated_at = ? WHERE id = ?",
                (status, self._now_ms(), row_id),
            )

    def create_session(
        self, project_root: str, title: str, idempotency_key: str = "", isolated: bool = False
    ) -> sqlite3.Row | dict[str, Any]:
        if len(title) > 256:
            raise ValueError("session title must not exceed 256 characters")
        raw_root = (project_root or "").strip()
        root = self.canonical_project_root(raw_root) if raw_root else None
        if root is None and isolated:
            raise ValueError("isolated sessions require a project root")
        title = title or "Untitled session"
        stored_root = str(root) if root is not None else ""
        request_hash = self._command_request_hash(
            idempotency_key,
            {"operation": "CreateSession", "projectRoot": stored_root, "title": title, "isolated": isolated},
        )
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            previous = self._command_result(idempotency_key, request_hash)
            if previous is not None:
                return previous
            now = self._now_ms()
            session_id = self._id("sess")
            self._connection.execute(
                "INSERT INTO sessions(id, project_root, title, status, created_at_ms, updated_at_ms, mode, permission_mode) "
                "VALUES (?, ?, ?, ?, ?, ?, 'agent', 'inherit')",
                (session_id, stored_root, title, "active", now, now),
            )
            self._append_event(
                "session.created",
                session_id,
                {"projectRoot": stored_root, "title": title, "isolated": isolated},
            )
            if isolated:
                self._create_worktree(session_id, stored_root)
            result = self.get_session(session_id)
            if idempotency_key:
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES ('', ?, ?, ?)",
                    (idempotency_key, request_hash, json.dumps(dict(result), sort_keys=True)),
                )
            return result

    def enqueue_turn(
        self,
        session_id: str,
        *,
        runtime_generation: int,
        owner: str,
        task_id: str = "",
        idempotency_key: str = "",
    ) -> dict[str, Any]:
        if not session_id or len(session_id) > 256:
            raise ValueError("session_id must contain 1 to 256 characters")
        if type(runtime_generation) is not int or runtime_generation <= 0:
            raise ValueError("runtime_generation must be a positive integer")
        if not owner or len(owner) > 256:
            raise ValueError("owner must contain 1 to 256 characters")
        if len(task_id) > 256:
            raise ValueError("task_id must not exceed 256 characters")
        request_hash = self._command_request_hash(
            idempotency_key,
            {
                "operation": "EnqueueTurn",
                "sessionId": session_id,
                "runtimeGeneration": runtime_generation,
                "owner": owner,
                "taskId": task_id,
            },
        )
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            self.get_session(session_id)
            previous = self._command_result(idempotency_key, request_hash)
            if previous is not None:
                return previous
            queued = self._connection.execute(
                "SELECT COUNT(*) FROM turns WHERE session_id = ? AND status = 'queued'",
                (session_id,),
            ).fetchone()[0]
            if queued >= MAX_QUEUED_TURNS_PER_SESSION:
                raise RuntimeError("TURN_QUEUE_FULL")
            now = self._next_turn_created_at(session_id)
            turn_id = self._id("turn")
            self._connection.execute(
                "INSERT INTO turns(id, session_id, task_id, runtime_generation, owner, "
                "lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms) "
                "VALUES (?, ?, ?, ?, ?, ?, 0, 'queued', ?, ?)",
                (
                    turn_id,
                    session_id,
                    task_id or None,
                    runtime_generation,
                    owner,
                    secrets.token_hex(32),
                    now,
                    now,
                ),
            )
            self._append_event(
                "turn.queued",
                session_id,
                {
                    "turnId": turn_id,
                    "runtimeGeneration": runtime_generation,
                    **({"taskId": task_id} if task_id else {}),
                },
            )
            result = self._turn_admission(self._connection.execute(
                "SELECT * FROM turns WHERE id = ?", (turn_id,)
            ).fetchone())
            if idempotency_key:
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) "
                    "VALUES ('', ?, ?, ?)",
                    (idempotency_key, request_hash, self._json(result)),
                )
            return result

    def start_next_turn(
        self,
        session_id: str,
        *,
        runtime_generation: int,
        owner: str,
        turn_id: str = "",
        idempotency_key: str = "",
    ) -> dict[str, Any]:
        if not session_id or len(session_id) > 256:
            raise ValueError("session_id must contain 1 to 256 characters")
        if type(runtime_generation) is not int or runtime_generation <= 0:
            raise ValueError("runtime_generation must be a positive integer")
        if not owner or len(owner) > 256:
            raise ValueError("owner must contain 1 to 256 characters")
        if len(turn_id) > 256:
            raise ValueError("turn_id must not exceed 256 characters")
        request_hash = self._command_request_hash(
            idempotency_key,
            {
                "operation": "StartNextTurn",
                "sessionId": session_id,
                "runtimeGeneration": runtime_generation,
                "owner": owner,
                "turnId": turn_id,
            },
        )
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            self.get_session(session_id)
            previous = self._command_result(idempotency_key, request_hash)
            if previous is not None:
                return previous
            active = self._connection.execute(
                "SELECT * FROM turns WHERE session_id = ? AND status IN "
                "('running', 'cancellation_requested') LIMIT 1",
                (session_id,),
            ).fetchone()
            if active is not None:
                if self._clock() >= active["lease_expires_at_ms"]:
                    self._interrupt_turn(active, "lease_expired")
                else:
                    raise RuntimeError("TURN_BUSY")
            if turn_id:
                row = self._connection.execute(
                    "SELECT * FROM turns WHERE id = ? AND session_id = ? AND status = 'queued'",
                    (turn_id, session_id),
                ).fetchone()
                if row is None:
                    existing = self._connection.execute(
                        "SELECT * FROM turns WHERE id = ? AND session_id = ?",
                        (turn_id, session_id),
                    ).fetchone()
                    if existing is None:
                        raise KeyError("turn not found")
                    raise RuntimeError("TURN_NOT_QUEUED")
            else:
                row = self._connection.execute(
                    "SELECT * FROM turns WHERE session_id = ? AND status = 'queued' "
                    "ORDER BY created_at_ms ASC, id ASC LIMIT 1",
                    (session_id,),
                ).fetchone()
            if row is None:
                result = self._empty_admission()
            else:
                if row["runtime_generation"] != runtime_generation:
                    raise PermissionError("RUNTIME_GENERATION")
                if row["owner"] != owner:
                    raise PermissionError("TURN_OWNER")
                now = self._clock()
                next_token = secrets.token_hex(32)
                self._connection.execute(
                    "UPDATE turns SET status = 'running', lease_token = ?, "
                    "lease_expires_at_ms = ?, updated_at_ms = ? WHERE id = ?",
                    (next_token, now + self._lease_duration_ms, now, row["id"]),
                )
                started = self._connection.execute(
                    "SELECT * FROM turns WHERE id = ?", (row["id"],)
                ).fetchone()
                self._append_event(
                    "turn.started",
                    session_id,
                    {
                        "turnId": row["id"],
                        "runtimeGeneration": runtime_generation,
                        "queued": True,
                        **({"taskId": row["task_id"]} if row["task_id"] else {}),
                    },
                )
                result = self._turn_admission(started)
            if idempotency_key:
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) "
                    "VALUES ('', ?, ?, ?)",
                    (idempotency_key, request_hash, self._json(result)),
                )
            return result

    def _turn_cancellation(self, row: sqlite3.Row, *, requested: bool) -> dict[str, Any]:
        result = json.loads(row["result_json"]) if row["result_json"] else {}
        return {
            "turnId": row["id"],
            "sessionId": row["session_id"],
            "taskId": row["task_id"] or "",
            "status": row["status"],
            "cancellationRequested": requested,
            "runtimeGeneration": row["runtime_generation"],
            "eventRevision": self._current_revision(),
            "resultHash": result.get("resultHash", ""),
        }

    def cancel_turn(
        self,
        turn_id: str,
        session_id: str,
        *,
        runtime_generation: int,
        owner: str,
        lease_token: str = "",
        idempotency_key: str = "",
    ) -> dict[str, Any]:
        if not turn_id or len(turn_id) > 256 or not session_id or len(session_id) > 256:
            raise ValueError("turn identity is invalid")
        if type(runtime_generation) is not int or runtime_generation <= 0:
            raise ValueError("runtime_generation must be a positive integer")
        if not owner or len(owner) > 256:
            raise ValueError("owner must contain 1 to 256 characters")
        request_hash = self._command_request_hash(
            idempotency_key,
            {
                "operation": "CancelTurn",
                "turnId": turn_id,
                "sessionId": session_id,
                "runtimeGeneration": runtime_generation,
                "owner": owner,
                "leaseToken": lease_token,
            },
        )
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            row = self._connection.execute(
                "SELECT * FROM turns WHERE id = ? AND session_id = ?",
                (turn_id, session_id),
            ).fetchone()
            if row is None:
                raise KeyError("turn not found")
            if row["runtime_generation"] != runtime_generation:
                raise PermissionError("RUNTIME_GENERATION")
            if row["owner"] != owner:
                raise PermissionError("TURN_OWNER")
            previous = self._command_result(idempotency_key, request_hash)
            if previous is not None:
                return previous
            if row["status"] == "queued":
                now = self._clock()
                self._connection.execute(
                    "UPDATE turns SET status = 'cancelled', error_code = ?, updated_at_ms = ? WHERE id = ?",
                    ("user_cancelled", now, turn_id),
                )
                self._append_event(
                    "turn.cancelled",
                    session_id,
                    {
                        "turnId": turn_id,
                        "status": "cancelled",
                        "reason": "user_cancelled",
                        **({"taskId": row["task_id"]} if row["task_id"] else {}),
                    },
                )
                cancelled = self._connection.execute(
                    "SELECT * FROM turns WHERE id = ?", (turn_id,)
                ).fetchone()
                result = self._turn_cancellation(cancelled, requested=False)
            elif row["status"] == "running":
                if row["lease_token"] != lease_token:
                    raise PermissionError("TURN_LEASE")
                if self._clock() >= row["lease_expires_at_ms"]:
                    self._interrupt_turn(row, "lease_expired")
                    result = self._turn_cancellation(
                        self._connection.execute("SELECT * FROM turns WHERE id = ?", (turn_id,)).fetchone(),
                        requested=False,
                    )
                else:
                    now = self._clock()
                    self._connection.execute(
                        "UPDATE turns SET status = 'cancellation_requested', updated_at_ms = ? WHERE id = ?",
                        (now, turn_id),
                    )
                    self._append_event(
                        "turn.cancel_requested",
                        session_id,
                        {
                            "turnId": turn_id,
                            "status": "cancellation_requested",
                            **({"taskId": row["task_id"]} if row["task_id"] else {}),
                        },
                    )
                    self._fence_tasks(turn_id, "cancellation_requested", "PARENT_CANCELLED")
                    requested_row = self._connection.execute(
                        "SELECT * FROM turns WHERE id = ?", (turn_id,)
                    ).fetchone()
                    result = self._turn_cancellation(requested_row, requested=True)
            elif row["status"] == "cancellation_requested":
                if row["lease_token"] != lease_token:
                    raise PermissionError("TURN_LEASE")
                result = self._turn_cancellation(row, requested=True)
            else:
                result = self._turn_cancellation(row, requested=False)
            if idempotency_key:
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) "
                    "VALUES ('', ?, ?, ?)",
                    (idempotency_key, request_hash, self._json(result)),
                )
            return result

    def get_session(self, session_id: str, *, include_deleted: bool = False) -> sqlite3.Row:
        with self._lock:
            row = self._connection.execute(
                "SELECT s.*, EXISTS (SELECT 1 FROM task_runs r WHERE r.session_id = s.id) AS scheduled_run, "
                "(SELECT branch FROM worktrees w WHERE w.session_id = s.id AND w.delegation_id IS NULL) AS worktree_branch, "
                "(SELECT status FROM worktrees w WHERE w.session_id = s.id AND w.delegation_id IS NULL) AS worktree_status, "
                "(SELECT setup_status FROM worktrees w WHERE w.session_id = s.id AND w.delegation_id IS NULL) AS worktree_setup_status "
                "FROM sessions s WHERE s.id = ?", (session_id,)
            ).fetchone()
        if row is None:
            raise KeyError("session not found")
        keys = row.keys() if hasattr(row, "keys") else []
        has_deleted = "deleted_at_ms" in keys
        deleted = row["deleted_at_ms"] if has_deleted else None
        if not include_deleted and (row["status"] == "soft_deleted" or (deleted is not None and deleted > 0)):
            raise KeyError("session not found")
        return row

    def _ensure_project_group_settings(self, group_id: str) -> None:
        self._connection.execute(
            "INSERT OR IGNORE INTO project_group_settings "
            "(group_id, memory_json, instructions, updated_at_ms) VALUES (?, ?, '', 0)",
            (group_id, json.dumps(self._memory_default(), sort_keys=True)),
        )

    def _group_row(self, group_id: str) -> sqlite3.Row:
        row = self._connection.execute(
            "SELECT * FROM project_groups WHERE id = ?", (group_id,)
        ).fetchone()
        if row is None:
            raise KeyError("project group not found")
        return row

    def _group_record(self, group_id: str) -> dict[str, Any]:
        group = self._group_row(group_id)
        roots = self._connection.execute(
            "SELECT path, name, position FROM project_group_roots "
            "WHERE group_id = ? ORDER BY position ASC",
            (group_id,),
        ).fetchall()
        if not roots or roots[0]["path"] != group["primary_path"]:
            raise ValueError("project group primary root must be first")
        detached_paths = json.loads(group["detached_paths_json"])
        if not isinstance(detached_paths, list) or not all(
            isinstance(path, str) for path in detached_paths
        ):
            raise ValueError("project group detached roots are invalid")
        return {
            "id": group["id"],
            "name": group["name"],
            "primaryPath": group["primary_path"],
            "roots": [dict(root) for root in roots],
            "createdAt": group["created_at_ms"],
            "updatedAt": group["updated_at_ms"],
            "pinned": bool(group["pinned"]),
            "lastOpenedAt": group["last_opened_at_ms"],
            "legacy": False,
            "detachedPaths": detached_paths,
        }

    def list_project_groups(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._connection.execute(
                "SELECT id FROM project_groups ORDER BY pinned DESC, "
                "last_opened_at_ms DESC, lower(name) ASC"
            ).fetchall()
            return [self._group_record(row["id"]) for row in rows]

    def project_group_for_path(self, path: str) -> dict[str, Any] | None:
        canonical = str(self._stored_project_path(path))
        with self._lock:
            row = self._connection.execute(
                "SELECT group_id FROM project_group_roots WHERE path = ?", (canonical,)
            ).fetchone()
            return self._group_record(row["group_id"]) if row else None

    def create_project_group(
        self, name: str, paths: list[str]
    ) -> dict[str, Any]:
        name = name.strip()
        if not name or len(name) > MAX_PROJECT_GROUP_NAME_CHARS:
            raise ValueError("project group name is invalid")
        selected: list[str] = []
        for raw in paths:
            path = self._stored_project_path(raw)
            if not path.is_dir():
                raise ValueError(f"project group root is not a directory: {path}")
            value = str(path)
            if value in selected:
                continue
            selected.append(value)
        if not selected:
            raise ValueError("project group requires at least one folder")
        now = self._now_ms()
        group_id = self._id("group")
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            for path in selected:
                owner = self._connection.execute(
                    "SELECT group_id FROM project_group_roots WHERE path = ?", (path,)
                ).fetchone()
                if owner is not None:
                    raise ValueError(f"folder already belongs to a project group: {path}")
            self._connection.execute(
                "INSERT INTO project_groups "
                "(id, name, primary_path, created_at_ms, updated_at_ms, last_opened_at_ms) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (group_id, name, selected[0], now, now, now),
            )
            self._connection.executemany(
                "INSERT INTO project_group_roots(group_id, path, name, position) VALUES (?, ?, ?, ?)",
                [
                    (group_id, path, self._project_display_name(path), position)
                    for position, path in enumerate(selected)
                ],
            )
            self._ensure_project_group_settings(group_id)
            return self._group_record(group_id)

    def update_project_group(
        self,
        group_id: str,
        name: str,
        paths: list[str],
        primary: str | None = None,
    ) -> dict[str, Any]:
        name = name.strip()
        if not name or len(name) > MAX_PROJECT_GROUP_NAME_CHARS:
            raise ValueError("project group name is invalid")
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            current = self._group_row(group_id.strip())
            current_roots = {
                row["path"] for row in self._connection.execute(
                    "SELECT path FROM project_group_roots WHERE group_id = ?", (group_id,)
                )
            }
            selected: list[str] = []
            for raw in paths:
                value = str(self._stored_project_path(raw))
                if value in selected:
                    continue
                if value not in current_roots and not Path(value).is_dir():
                    raise ValueError(f"project group root is not a directory: {value}")
                owner = self._connection.execute(
                    "SELECT group_id FROM project_group_roots WHERE path = ?", (value,)
                ).fetchone()
                if owner is not None and owner["group_id"] != group_id:
                    raise ValueError(f"folder already belongs to a project group: {value}")
                selected.append(value)
            if not selected:
                raise ValueError("project group requires at least one folder")
            requested_primary = (
                str(self._stored_project_path(primary)) if primary else current["primary_path"]
            )
            if requested_primary not in selected:
                raise ValueError("the primary folder must be one of the group folders")
            removed = current_roots.difference(selected)
            if removed:
                placeholders = ",".join("?" for _ in removed)
                used = self._connection.execute(
                    f"SELECT 1 FROM ("
                    f"SELECT project_root AS path FROM sessions "
                    f"UNION SELECT path FROM project_group_session_roots"
                    f") WHERE path IN ({placeholders}) LIMIT 1",
                    tuple(removed),
                ).fetchone()
                if used is not None:
                    raise PermissionError("cannot detach a root still used by a Session")
            ordered = [requested_primary] + [path for path in selected if path != requested_primary]
            detached_paths = json.loads(current["detached_paths_json"])
            if not isinstance(detached_paths, list) or not all(
                isinstance(path, str) for path in detached_paths
            ):
                raise ValueError("project group detached roots are invalid")
            for path in sorted(removed):
                if path not in detached_paths:
                    detached_paths.append(path)
            detached_paths = [path for path in detached_paths if path not in ordered]
            now = self._now_ms()
            self._connection.execute(
                "UPDATE project_groups SET name = ?, primary_path = ?, updated_at_ms = ?, "
                "detached_paths_json = ? WHERE id = ?",
                (name, ordered[0], now, json.dumps(detached_paths), group_id),
            )
            self._connection.execute(
                "DELETE FROM project_group_roots WHERE group_id = ?", (group_id,)
            )
            self._connection.executemany(
                "INSERT INTO project_group_roots(group_id, path, name, position) VALUES (?, ?, ?, ?)",
                [
                    (group_id, path, self._project_display_name(path), position)
                    for position, path in enumerate(ordered)
                ],
            )
            return self._group_record(group_id)

    def rename_project_group(self, group_id: str, name: str) -> dict[str, Any]:
        name = name.strip()
        if not name or len(name) > MAX_PROJECT_GROUP_NAME_CHARS:
            raise ValueError("project group name is invalid")
        with self._lock, self._connection:
            self._group_row(group_id.strip())
            self._connection.execute(
                "UPDATE project_groups SET name = ?, updated_at_ms = ? WHERE id = ?",
                (name, self._now_ms(), group_id),
            )
            return self._group_record(group_id)

    def get_project_group_memory(self, group_id: str) -> dict[str, Any]:
        with self._lock, self._connection:
            self._group_row(group_id)
            self._ensure_project_group_settings(group_id)
            row = self._connection.execute(
                "SELECT memory_json FROM project_group_settings WHERE group_id = ?", (group_id,)
            ).fetchone()
            return json.loads(row["memory_json"])

    def set_project_group_memory(
        self, group_id: str, entries: Any
    ) -> dict[str, Any]:
        if not isinstance(entries, list):
            raise ValueError("project memory entries must be an array")
        normalized = []
        for entry in entries:
            if not isinstance(entry, dict) or not all(
                isinstance(entry.get(key), str) for key in ("id", "title", "content")
            ):
                raise ValueError("project memory entries are invalid")
            normalized.append({key: entry[key] for key in ("id", "title", "content")})
        content = "\n\n".join(f"## {entry['title']}\n\n{entry['content']}" for entry in normalized)
        if len(content.encode()) > MAX_PROJECT_MEMORY_BYTES:
            raise ValueError(f"project memory exceeds {MAX_PROJECT_MEMORY_BYTES} bytes")
        value = {"content": content, "entries": normalized, "updatedAt": self._now_ms()}
        with self._lock, self._connection:
            self._group_row(group_id)
            self._ensure_project_group_settings(group_id)
            self._connection.execute(
                "UPDATE project_group_settings SET memory_json = ?, updated_at_ms = ? WHERE group_id = ?",
                (json.dumps(value, sort_keys=True), value["updatedAt"], group_id),
            )
        return value

    def get_project_group_instructions(self, group_id: str) -> str:
        with self._lock, self._connection:
            self._group_row(group_id)
            self._ensure_project_group_settings(group_id)
            row = self._connection.execute(
                "SELECT instructions FROM project_group_settings WHERE group_id = ?", (group_id,)
            ).fetchone()
            return str(row["instructions"])

    def set_project_group_instructions(self, group_id: str, content: str) -> str:
        if not isinstance(content, str) or len(content.encode()) > MAX_PROJECT_GROUP_INSTRUCTIONS_BYTES:
            raise ValueError(f"project instructions exceed {MAX_PROJECT_GROUP_INSTRUCTIONS_BYTES} bytes")
        with self._lock, self._connection:
            self._group_row(group_id)
            self._ensure_project_group_settings(group_id)
            self._connection.execute(
                "UPDATE project_group_settings SET instructions = ?, updated_at_ms = ? WHERE group_id = ?",
                (content, self._now_ms(), group_id),
            )
        return content

    def project_group_context(self, path: str) -> dict[str, Any] | None:
        group = self.project_group_for_path(path)
        if group is None:
            return None
        return {
            "groupId": group["id"],
            "roots": group["roots"],
            "instructions": self.get_project_group_instructions(group["id"]),
            "memory": self.get_project_group_memory(group["id"]),
        }

    def list_sessions(
        self,
        include_archived: bool = True,
        include_deleted: bool = False,
        project_root: str = "",
    ) -> list[sqlite3.Row]:
        query = """SELECT sessions.*, (
            SELECT COUNT(*) FROM turn_messages JOIN turns ON turns.id = turn_messages.turn_id
            WHERE turns.session_id = sessions.id
        ) AS message_count,
        EXISTS (SELECT 1 FROM task_runs r WHERE r.session_id = sessions.id) AS scheduled_run,
        (SELECT branch FROM worktrees w WHERE w.session_id = sessions.id AND w.delegation_id IS NULL) AS worktree_branch,
        (SELECT status FROM worktrees w WHERE w.session_id = sessions.id AND w.delegation_id IS NULL) AS worktree_status,
        (SELECT setup_status FROM worktrees w WHERE w.session_id = sessions.id AND w.delegation_id IS NULL) AS worktree_setup_status
        FROM sessions WHERE 1=1"""
        params: list[Any] = []
        session_cols = {
            col[1] for col in self._connection.execute("PRAGMA table_info(sessions)")
        }
        if not include_deleted:
            if "deleted_at_ms" in session_cols:
                query += " AND (sessions.deleted_at_ms IS NULL OR sessions.deleted_at_ms = 0)"
            query += " AND sessions.status != 'soft_deleted'"
        if not include_archived:
            query += " AND sessions.status != 'archived'"
        if project_root:
            root = str(self.canonical_project_root(project_root))
            query += " AND sessions.project_root = ?"
            params.append(root)
        query += " ORDER BY sessions.updated_at_ms DESC, sessions.created_at_ms DESC, sessions.id ASC"
        with self._lock:
            return self._connection.execute(query, params).fetchall()

    def rename_session(
        self, session_id: str, title: str, idempotency_key: str = ""
    ) -> sqlite3.Row | dict[str, Any]:
        title = title.strip()
        if not title:
            raise ValueError("session title must not be empty")
        if len(title) > 256:
            raise ValueError("session title must not exceed 256 characters")
        request_hash = self._command_request_hash(
            idempotency_key,
            {"operation": "RenameSession", "sessionId": session_id, "title": title},
        )
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            previous = self._command_result(idempotency_key, request_hash, session_id=session_id)
            if previous is not None:
                return previous
            session = self.get_session(session_id)
            now = self._now_ms()
            self._connection.execute(
                "UPDATE sessions SET title = ?, updated_at_ms = ? WHERE id = ?",
                (title, now, session_id),
            )
            self._append_event(
                "session.renamed",
                session_id,
                {"sessionId": session_id, "title": title, "previousTitle": session["title"]},
            )
            result = self.get_session(session_id)
            if idempotency_key:
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES (?, ?, ?, ?)",
                    (session_id, idempotency_key, request_hash, self._json(result)),
                )
            return result

    def archive_session(
        self, session_id: str, idempotency_key: str = ""
    ) -> sqlite3.Row | dict[str, Any]:
        request_hash = self._command_request_hash(
            idempotency_key,
            {"operation": "ArchiveSession", "sessionId": session_id},
        )
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            previous = self._command_result(idempotency_key, request_hash, session_id=session_id)
            if previous is not None:
                return previous
            self.get_session(session_id)
            now = self._now_ms()
            self._connection.execute(
                "UPDATE sessions SET status = 'archived', updated_at_ms = ? WHERE id = ?",
                (now, session_id),
            )
            self._append_event(
                "session.archived",
                session_id,
                {"sessionId": session_id, "archived": True},
            )
            result = self.get_session(session_id)
            if idempotency_key:
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES (?, ?, ?, ?)",
                    (session_id, idempotency_key, request_hash, self._json(result)),
                )
            return result

    def restore_session(
        self, session_id: str, idempotency_key: str = ""
    ) -> sqlite3.Row | dict[str, Any]:
        request_hash = self._command_request_hash(
            idempotency_key,
            {"operation": "RestoreSession", "sessionId": session_id},
        )
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            previous = self._command_result(idempotency_key, request_hash, session_id=session_id)
            if previous is not None:
                return previous
            self.get_session(session_id, include_deleted=True)
            now = self._now_ms()
            self._connection.execute(
                "UPDATE sessions SET status = 'active', deleted_at_ms = NULL, updated_at_ms = ? WHERE id = ?",
                (now, session_id),
            )
            self._append_event(
                "session.restored",
                session_id,
                {"sessionId": session_id, "archived": False},
            )
            result = self.get_session(session_id)
            if idempotency_key:
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES (?, ?, ?, ?)",
                    (session_id, idempotency_key, request_hash, self._json(result)),
                )
            return result

    def delete_session(
        self, session_id: str, mode: str = "trash", idempotency_key: str = ""
    ) -> dict[str, Any]:
        if mode not in ("trash", "permanent"):
            raise ValueError(f"Invalid deletion mode: {mode}")
        request_hash = self._command_request_hash(
            idempotency_key,
            {"operation": "DeleteSession", "sessionId": session_id, "mode": mode},
        )
        worktree: sqlite3.Row | None = None
        project_root = ""
        artifact_paths: list[Path] = []
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            previous = self._command_result(idempotency_key, request_hash, session_id=session_id)
            if previous is not None:
                return previous
            session = self.get_session(session_id, include_deleted=True)
            project_root = session["project_root"]
            active_turn = self._connection.execute(
                "SELECT id FROM turns WHERE session_id = ? AND status IN ('running', 'cancellation_requested')",
                (session_id,),
            ).fetchone()
            if active_turn is not None:
                raise RuntimeError("Cannot delete session with active turn")
            self.stop_session_background_tasks(session_id)
            worktree = self._worktree_row(session_id)
            now = self._now_ms()
            if mode == "trash":
                self._connection.execute(
                    "UPDATE turns SET status = 'cancelled' WHERE session_id = ? AND status = 'queued'",
                    (session_id,),
                )
                self._connection.execute(
                    "UPDATE capability_grants SET revoked = 1 WHERE session_id = ? AND revoked = 0",
                    (session_id,),
                )
                self._connection.execute(
                    "UPDATE sessions SET status = 'soft_deleted', deleted_at_ms = ?, updated_at_ms = ? WHERE id = ?",
                    (now, now, session_id),
                )
                self._connection.execute(
                    "DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?", (session_id,)
                )
                self._append_event(
                    "session.deleted",
                    session_id,
                    {"sessionId": session_id, "mode": "trash"},
                )
            else:
                artifact_paths = self._artifacts.detach_session_artifacts(session_id)
                self._connection.execute(
                    "DELETE FROM tasks WHERE session_id = ?", (session_id,)
                )
                self._connection.execute(
                    "DELETE FROM turn_messages WHERE turn_id IN (SELECT id FROM turns WHERE session_id = ?)",
                    (session_id,),
                )
                self._connection.execute(
                    "DELETE FROM turn_usage WHERE turn_id IN (SELECT id FROM turns WHERE session_id = ?)",
                    (session_id,),
                )
                self._connection.execute(
                    "DELETE FROM turn_notifications WHERE turn_id IN (SELECT id FROM turns WHERE session_id = ?)",
                    (session_id,),
                )
                self._connection.execute("DELETE FROM session_compactions WHERE session_id = ?", (session_id,))
                self._connection.execute("DELETE FROM turns WHERE session_id = ?", (session_id,))
                self._connection.execute("DELETE FROM capability_grants WHERE session_id = ?", (session_id,))
                self._connection.execute("DELETE FROM idempotency WHERE session_id = ?", (session_id,))
                self._connection.execute(
                    "DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?", (session_id,)
                )
                self._connection.execute("DELETE FROM sessions WHERE id = ?", (session_id,))
                self._append_event(
                    "session.deleted",
                    session_id,
                    {"sessionId": session_id, "mode": "permanent"},
                )
            outcome = {"ok": True, "sessionId": session_id, "mode": mode}
            if idempotency_key:
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES (?, ?, ?, ?)",
                    (session_id, idempotency_key, request_hash, json.dumps(outcome, sort_keys=True)),
                )
        if worktree is not None:
            try:
                with self._connection:
                    cleaned = self._remove_worktree(worktree, session_id, project_root)
                if not cleaned:
                    print(
                        f"worktree cleanup deferred for session {session_id}: git repository is unavailable",
                        file=sys.stderr,
                    )
            except Exception as error:
                # The session deletion is committed; a cleanup failure must not
                # turn it into an error. The orphaned row is retried at startup.
                print(f"worktree cleanup deferred for session {session_id}: {error}", file=sys.stderr)
        for path in artifact_paths:
            try:
                path.unlink()
            except OSError:
                pass
        return outcome

    def move_session_project(
        self, session_id: str, new_project_root: str, idempotency_key: str = ""
    ) -> sqlite3.Row | dict[str, Any]:
        try:
            root = self.canonical_project_root(new_project_root)
            if not root.is_dir():
                raise ValueError(f"Project path is not a directory: {new_project_root}")
        except (ValueError, FileNotFoundError, OSError):
            raise ValueError(f"Project path is not a directory: {new_project_root}")
        request_hash = self._command_request_hash(
            idempotency_key,
            {"operation": "MoveSessionProject", "sessionId": session_id, "projectRoot": str(root)},
        )
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            previous = self._command_result(idempotency_key, request_hash, session_id=session_id)
            if previous is not None:
                return previous
            session = self.get_session(session_id)
            active_turn = self._connection.execute(
                "SELECT id FROM turns WHERE session_id = ? AND status IN ('running', 'cancellation_requested')",
                (session_id,),
            ).fetchone()
            if active_turn is not None:
                raise RuntimeError("Cannot move a running session")
            self._connection.execute(
                "UPDATE capability_grants SET revoked = 1 WHERE session_id = ? AND revoked = 0",
                (session_id,),
            )
            now = self._now_ms()
            self._connection.execute(
                "UPDATE sessions SET project_root = ?, updated_at_ms = ? WHERE id = ?",
                (str(root), now, session_id),
            )
            self._append_event(
                "session.moved",
                session_id,
                {"sessionId": session_id, "oldProjectRoot": session["project_root"], "newProjectRoot": str(root)},
            )
            result = self.get_session(session_id)
            if idempotency_key:
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES (?, ?, ?, ?)",
                    (session_id, idempotency_key, request_hash, self._json(result)),
                )
            return result

    def search_sessions(
        self, query: str, offset: int = 0, limit: int = 30, include_archived: bool = True
    ) -> dict[str, Any]:
        query = query.strip()
        if len(query) > 500:
            raise ValueError("query exceeds 500 characters")
        if not query:
            return {"hits": [], "nextOffset": None}
        offset = max(0, offset)
        limit = max(1, min(limit, 500))
        q_lower = query.lower()

        with self._lock:
            session_cols = {
                col[1] for col in self._connection.execute("PRAGMA table_info(sessions)")
            }
            session_filter = "s.status != 'soft_deleted'"
            if "deleted_at_ms" in session_cols:
                session_filter += " AND (s.deleted_at_ms IS NULL OR s.deleted_at_ms = 0)"
            if not include_archived:
                session_filter += " AND s.status != 'archived'"
            sql = ("SELECT s.*, EXISTS (SELECT 1 FROM task_runs r WHERE r.session_id = s.id) AS scheduled_run "
                   f"FROM sessions s WHERE {session_filter}")
            sql += " ORDER BY updated_at_ms DESC, created_at_ms DESC, id ASC"
            candidate_sessions = self._connection.execute(sql).fetchall()

            # Match the message index instead of parsing every stored message in Python:
            # a full library scan took about ten seconds before the index existed.
            match_filter = (
                f"{session_filter} AND ("
                "(tm.search_text IS NOT NULL AND instr(tm.search_text, :query) > 0)"
                " OR (tm.search_text IS NULL AND instr(lower(tm.message_json), :query) > 0))"
            )
            join_sessions = (
                "FROM turn_messages tm JOIN turns t ON t.id = tm.turn_id "
                f"JOIN sessions s ON s.id = t.session_id WHERE {match_filter}"
            )
            match_counts = {
                row["session_id"]: row["total"]
                for row in self._connection.execute(
                    f"SELECT t.session_id AS session_id, COUNT(*) AS total {join_sessions} "
                    "GROUP BY t.session_id",
                    {"query": q_lower},
                )
            }
            match_snippets: dict[str, list[dict[str, Any]]] = {}
            for row in self._connection.execute(
                "SELECT session_id, message_json FROM ("
                " SELECT t.session_id AS session_id, tm.message_json AS message_json,"
                " ROW_NUMBER() OVER (PARTITION BY t.session_id ORDER BY t.created_at_ms ASC, tm.sequence ASC) AS rank"
                f" {join_sessions}) WHERE rank <= 2",
                {"query": q_lower},
            ):
                try:
                    message = json.loads(row["message_json"])
                except (TypeError, ValueError, json.JSONDecodeError):
                    continue
                if not isinstance(message, dict):
                    continue
                match = self._search_match(message, query, q_lower)
                if match is None:
                    continue
                match_snippets.setdefault(row["session_id"], []).append(match)

            hits = []
            for session in candidate_sessions:
                title = session["title"]
                project_root = session["project_root"]
                project_name = self._project_display_name(project_root)
                metadata_match = (q_lower in title.lower()) or (q_lower in project_name.lower())
                message_count = match_counts.get(session["id"], 0)
                matching_messages = match_snippets.get(session["id"], [])
                for match in matching_messages:
                    if not match["createdAt"]:
                        match["createdAt"] = datetime.fromtimestamp(
                            session["created_at_ms"] / 1000.0, timezone.utc
                        ).isoformat()

                if metadata_match or message_count > 0:
                    hits.append({
                        "session": dict(session),
                        "projectName": project_name,
                        "metadataMatch": metadata_match,
                        "messageCount": message_count,
                        "matches": matching_messages[:2],
                    })

            total_hits = len(hits)
            paged_hits = hits[offset : offset + limit]
            next_offset = (offset + limit) if (offset + limit < total_hits) else None
            return {"hits": paged_hits, "nextOffset": next_offset}

    def _session_messages(self, session_id: str) -> list[dict[str, Any]]:
        self.get_session(session_id)
        rows = self._connection.execute(
            """SELECT tm.message_json FROM turn_messages tm
               JOIN turns t ON t.id = tm.turn_id
               WHERE t.session_id = ?
               ORDER BY t.created_at_ms ASC, tm.sequence ASC""",
            (session_id,),
        ).fetchall()
        messages: list[dict[str, Any]] = []
        for row in rows:
            try:
                value = json.loads(row[0])
            except (TypeError, ValueError, json.JSONDecodeError):
                continue
            if isinstance(value, dict):
                messages.append(value)
        return messages

    def _session_message_rows(self, session_id: str) -> list[tuple[dict[str, Any], str]]:
        self.get_session(session_id)
        rows = self._connection.execute(
            """SELECT tm.message_json, tm.turn_id FROM turn_messages tm
               JOIN turns t ON t.id = tm.turn_id
               WHERE t.session_id = ?
               ORDER BY t.created_at_ms ASC, tm.sequence ASC""",
            (session_id,),
        ).fetchall()
        messages: list[tuple[dict[str, Any], str]] = []
        for row in rows:
            try:
                value = json.loads(row["message_json"])
            except (TypeError, ValueError, json.JSONDecodeError):
                continue
            if isinstance(value, dict):
                messages.append((value, str(row["turn_id"])))
        return messages

    def _rewrite_session_messages(self, session_id: str, messages: list[dict[str, Any]]) -> None:
        normalized = [self._validate_turn_message(message) for message in messages]
        with self._lock, self._connection:
            self.get_session(session_id)
            turn = self._connection.execute(
                "SELECT id FROM turns WHERE session_id = ? ORDER BY created_at_ms ASC, id ASC LIMIT 1",
                (session_id,),
            ).fetchone()
            if turn is None:
                turn_id = self._id("rewrite")
                now = self._now_ms()
                self._connection.execute(
                    """INSERT INTO turns(
                       id, session_id, task_id, runtime_generation, owner, lease_token,
                       lease_expires_at_ms, status, created_at_ms, updated_at_ms
                    ) VALUES (?, ?, '', 1, 'electron-main', ?, 0, 'completed', ?, ?)""",
                    (turn_id, session_id, f"migrated_{turn_id}", now, now),
                )
            else:
                turn_id = turn["id"]
            previous_turns = {
                str(message.get("id")): message_turn_id
                for message, message_turn_id in self._session_message_rows(session_id)
                if message.get("id")
            }
            self._connection.execute(
                "DELETE FROM turn_messages WHERE turn_id IN (SELECT id FROM turns WHERE session_id = ?)",
                (session_id,),
            )
            for message in normalized:
                self._upsert_turn_message(previous_turns.get(message["id"], turn_id), message)
            self._connection.execute(
                "UPDATE sessions SET updated_at_ms = ? WHERE id = ?", (self._now_ms(), session_id)
            )

    def _truncate_session_from(
        self,
        session_id: str,
        from_message_id: str = "",
        truncate_before: int | None = None,
    ) -> dict[str, Any]:
        messages = self._session_messages(session_id)
        message_id = from_message_id.strip()
        if message_id:
            cut = next(
                (index for index, message in enumerate(messages) if message.get("id") == message_id),
                None,
            )
            if cut is None:
                raise KeyError("truncateFromMessageId is not in this session")
        elif truncate_before is not None:
            if truncate_before < 0:
                raise ValueError("truncateBefore must be non-negative")
            cut = min(truncate_before, len(messages))
        else:
            raise ValueError("fromMessageId or truncateBefore required")

        discarded = messages[cut:]
        if discarded and discarded[0].get("sessionMessage") is not None:
            raise PermissionError("session messages cannot be edited or regenerated")

        aborted_turn_id: str | None = None
        with self._lock:
            active = self._connection.execute(
                "SELECT id FROM turns WHERE session_id = ? "
                "AND status IN ('running', 'cancellation_requested') "
                "ORDER BY created_at_ms ASC LIMIT 1",
                (session_id,),
            ).fetchone()
            if active is not None:
                aborted_turn_id = str(active["id"])
        if aborted_turn_id:
            self.end_turn_compat(
                aborted_turn_id,
                status="aborted",
                error_code="TURN_ABORTED",
                create_notification=False,
            )

        revision: dict[str, Any] | None = None
        root = next(
            (
                message for message in discarded
                if message.get("role") == "user" and str(message.get("id") or "").strip()
            ),
            None,
        )
        if root is not None:
            root_user_id = str(root.get("revisionRootId") or root["id"])
            with self._lock, self._connection:
                existing_rows = self._connection.execute(
                    "SELECT revision_index, is_active FROM message_revisions "
                    "WHERE session_id = ? AND root_user_id = ? ORDER BY revision_index ASC",
                    (session_id, root_user_id),
                ).fetchall()
                stamped = int(root.get("activeRevision") or 0)
                target = next(
                    (row for row in existing_rows if stamped > 0 and row["revision_index"] == stamped),
                    None,
                )
                if target is None and stamped <= 0:
                    target = next((row for row in existing_rows if row["is_active"]), None)
                if target is not None:
                    self._connection.execute(
                        """UPDATE message_revisions
                           SET messages_json = ?, message_count = ?
                           WHERE session_id = ? AND root_user_id = ? AND revision_index = ?""",
                        (
                            self._json(discarded),
                            len(discarded),
                            session_id,
                            root_user_id,
                            target["revision_index"],
                        ),
                    )
                else:
                    current = self._connection.execute(
                        "SELECT COALESCE(MAX(revision_index), 0) + 1 "
                        "FROM message_revisions WHERE session_id = ? AND root_user_id = ?",
                        (session_id, root_user_id),
                    ).fetchone()[0]
                    self._connection.execute(
                        """INSERT INTO message_revisions(
                           id, session_id, root_user_id, revision_index, is_active,
                           messages_json, message_count, created_at
                        ) VALUES (?, ?, ?, ?, 0, ?, ?, ?)""",
                        (
                            self._id("revision"),
                            session_id,
                            root_user_id,
                            current,
                            self._json(discarded),
                            len(discarded),
                            self._now_ms(),
                        ),
                    )
                revision_count = len(existing_rows) + (1 if target is not None else 2)
                revision = {
                    "rootUserId": root_user_id,
                    "revisionCount": revision_count,
                    "activeRevision": revision_count,
                }

        self._rewrite_session_messages(session_id, messages[:cut])
        with self._lock, self._connection:
            self._connection.execute(
                "DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?",
                (session_id,),
            )
        return {
            "ok": True,
            "keptCount": cut,
            "discardedCount": len(discarded),
            "abortedTurnId": aborted_turn_id,
            "revision": revision,
        }

    def _message_revision(self, session_id: str, root_user_id: str, index: int) -> sqlite3.Row:
        row = self._connection.execute(
            """SELECT * FROM message_revisions
               WHERE session_id = ? AND root_user_id = ? AND revision_index = ?""",
            (session_id, root_user_id, index),
        ).fetchone()
        if row is None:
            raise KeyError("message revision not found")
        return row

    def _skill_records(self, level: str, project_path: str = "") -> list[dict[str, Any]]:
        root = _capability_root(level, project_path, "skills")
        records: list[dict[str, Any]] = []
        paths = sorted(root.glob("*.md")) if root.is_dir() else []
        if root.is_dir():
            paths.extend(sorted(path / "SKILL.md" for path in root.iterdir() if path.is_dir() and (path / "SKILL.md").is_file()))
        owner = _capability_path(project_path) if level == "project" else None
        for path in paths:
            try:
                raw = path.read_text()
            except OSError:
                continue
            if len(raw.encode()) > MAX_SKILL_BYTES:
                continue
            front, body = _parse_capability_document(raw)
            if not body.strip():
                continue
            name = _clip(front.get("name") or (path.parent.name if path.name.lower() == "skill.md" else path.stem), MAX_CAPABILITY_NAME_CHARS)
            if not name:
                continue
            identifier = _capability_id(name, path)
            updated = datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat()
            records.append({
                "id": identifier,
                "name": name,
                "level": level,
                "projectPath": owner,
                "description": _clip(front.get("description", ""), MAX_CAPABILITY_DESCRIPTION_CHARS) or None,
                "enabled": _capability_enabled("skills", level, identifier, project_path if level == "global" else owner),
                "scope": {"mode": "global", "projects": []} if level == "global" else {"mode": "projects", "projects": [owner]},
                "source": "imported",
                "path": str(path),
                "sizeBytes": len(raw.encode()),
                "createdAt": updated,
                "updatedAt": updated,
            })
        records.sort(key=lambda item: (item["name"].lower(), item["id"]))
        return records

    def _find_skill(self, identifier: str, level: str | None = None, project_path: str = "") -> dict[str, Any] | None:
        levels = [level] if level else (["project", "global"] if project_path else ["global"])
        for selected in levels:
            for record in self._skill_records(selected, project_path if selected == "project" else ""):
                if record["id"] == identifier:
                    return record
        return None

    @staticmethod
    def _skill_document(record: dict[str, Any], body: str) -> str:
        output = f"---\nname: {str(record['name']).replace(chr(10), ' ')}\n"
        if record.get("description"):
            output += f"description: {str(record['description']).replace(chr(10), ' ')}\n"
        return output + f"---\n\n{body.strip()}\n"

    def _skill_mutation(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        payload = params.get("skill") if isinstance(params.get("skill"), dict) else params
        if method == "skills.list":
            level = str(params.get("level") or "global")
            project = str(params.get("projectPath") or "")
            return {"skills": self._skill_records(level, project)}
        if method == "skills.active":
            project = str(params.get("projectPath") or "")
            global_records = self._skill_records("global", project)
            project_records = self._skill_records("project", project) if project else []
            merged = {record["name"].lower(): record for record in global_records}
            for record in project_records:
                merged[record["name"].lower()] = record
            return {"skills": sorted((item for item in merged.values() if item["enabled"]), key=lambda item: item["name"].lower())}
        if method == "skills.disabledBuiltins":
            values = _read_capability_state("skill-builtins")
            disabled = []
            for raw_key, enabled in values.items():
                if enabled:
                    continue
                try:
                    key = json.loads(raw_key)
                    if key.get("kind") == "skill-builtins" and key.get("level") == "global":
                        disabled.append(key["id"])
                except (TypeError, ValueError, json.JSONDecodeError):
                    continue
            return {"disabled": sorted(disabled)}
        if method == "skills.setBuiltinEnabled":
            identifier = str(params.get("id") or "").strip()
            if not identifier:
                raise ValueError("SKILL_INVALID: invalid builtin skill id")
            _set_capability_enabled("skill-builtins", "global", identifier, bool(params.get("enabled")), None)
            return {"id": identifier, "enabled": bool(params.get("enabled"))}
        if method == "skills.read":
            record = self._find_skill(str(params.get("id") or ""), params.get("level"), str(params.get("projectPath") or ""))
            if record is None:
                return {"skill": None, "body": None}
            return {"skill": record, "body": _parse_capability_document(Path(record["path"]).read_text())[1]}
        if method == "skills.remove":
            record = self._find_skill(str(params.get("id") or ""), params.get("level"), str(params.get("projectPath") or ""))
            if record is None:
                return {"ok": False}
            path = Path(record["path"])
            if path.name.lower() == "skill.md" and path.parent.name != "skills":
                shutil.rmtree(path.parent)
            else:
                path.unlink(missing_ok=True)
            return {"ok": True}
        if method == "skills.setEnabled":
            record = self._find_skill(str(params.get("id") or ""), params.get("level"), str(params.get("projectPath") or ""))
            if record is None:
                return {"skill": None}
            _set_capability_enabled("skills", record["level"], record["id"], bool(params.get("enabled")), record.get("projectPath"))
            record["enabled"] = bool(params.get("enabled"))
            return {"skill": record}
        if method == "skills.setScope":
            return {"skill": self._find_skill(str(params.get("id") or ""))}
        if method == "skills.create":
            level = str(payload.get("level") or "global")
            project = str(payload.get("projectPath") or "")
            name = _clip(str(payload.get("name") or ""), MAX_CAPABILITY_NAME_CHARS)
            if not name:
                raise ValueError("SKILL_INVALID: name is required")
            identifier = str(payload.get("id") or _slug(name)).strip()
            if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", identifier):
                raise ValueError("SKILL_INVALID: invalid id")
            root = _capability_root(level, project, "skills")
            if any(item["id"] == identifier or item["name"].lower() == name.lower() for item in self._skill_records(level, project)):
                raise ValueError("SKILL_INVALID: a skill with this name already exists at this level")
            body = str(payload.get("body") or "Describe the steps the agent should follow when this skill applies.")
            record = {"name": name, "description": _clip(str(payload.get("description") or ""), MAX_CAPABILITY_DESCRIPTION_CHARS)}
            document = self._skill_document(record, body)
            if len(document.encode()) > MAX_SKILL_BYTES:
                raise ValueError("SKILL_INVALID: document exceeds size limit")
            root.mkdir(parents=True, exist_ok=True)
            path = root / identifier / "SKILL.md" if str(payload.get("shape") or "") in {"dir", "directory"} else root / f"{identifier}.md"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(document)
            if payload.get("enabled") is False:
                _set_capability_enabled("skills", level, identifier, False, project or None)
            created = self._find_skill(identifier, level, project)
            if created is None:
                raise ValueError("SKILL_INVALID: created skill was not found")
            return {"skill": created}
        if method == "skills.import":
            source = Path(str(params.get("path") or "")).expanduser()
            if not source.is_file() and not source.is_dir():
                raise ValueError("SKILL_INVALID: import source does not exist")
            level = str(payload.get("level") or "global")
            project = str(payload.get("projectPath") or "")
            source_file = source / "SKILL.md" if source.is_dir() else source
            raw = source_file.read_text()
            front, body = _parse_capability_document(raw)
            if front.get("name"):
                imported_name = front["name"]
            elif source.is_dir():
                imported_name = source.name
            else:
                imported_name = source.stem
            name = _clip(str(imported_name), MAX_CAPABILITY_NAME_CHARS)
            identifier = str(payload.get("id") or _capability_id(name, source_file))
            if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", identifier):
                raise ValueError("SKILL_INVALID: invalid id")
            root = _capability_root(level, project, "skills")
            root.mkdir(parents=True, exist_ok=True)
            target = root / identifier if source.is_dir() else root / f"{identifier}.md"
            if target.exists():
                raise ValueError("SKILL_INVALID: destination already exists")
            if str(payload.get("mode") or "copy") in {"link", "symlink"}:
                os.symlink(source, target, target_is_directory=source.is_dir())
            elif source.is_dir():
                shutil.copytree(source, target)
            else:
                shutil.copy2(source, target)
            imported = self._find_skill(identifier, level, project)
            if imported is None:
                raise ValueError("SKILL_INVALID: imported skill was not found")
            if payload.get("enabled") is False:
                _set_capability_enabled("skills", level, imported["id"], False, project or None)
                imported["enabled"] = False
            return {"skill": imported}
        if method == "skills.update":
            identifier = str(params.get("id") or payload.get("id") or "")
            record = self._find_skill(identifier, payload.get("level"), str(payload.get("projectPath") or ""))
            if record is None:
                return {"skill": None}
            raw = Path(record["path"]).read_text()
            _, old_body = _parse_capability_document(raw)
            if "body" in payload:
                old_body = str(payload.get("body") or "")
            if not old_body.strip():
                raise ValueError("SKILL_INVALID: document is empty")
            next_record = {**record, "name": _clip(str(payload.get("name") or record["name"]), MAX_CAPABILITY_NAME_CHARS), "description": _clip(str(payload.get("description") if payload.get("description") is not None else record.get("description") or ""), MAX_CAPABILITY_DESCRIPTION_CHARS)}
            document = self._skill_document(next_record, old_body)
            if len(document.encode()) > MAX_SKILL_BYTES:
                raise ValueError("SKILL_INVALID: document exceeds size limit")
            Path(record["path"]).write_text(document)
            if "enabled" in payload:
                _set_capability_enabled("skills", record["level"], record["id"], bool(payload["enabled"]), record.get("projectPath"))
            return {"skill": self._find_skill(identifier, record["level"], str(record.get("projectPath") or ""))}
        if method == "skills.transfer":
            identifier = str(params.get("id") or "")
            source = params.get("from") or {}
            target = params.get("to") or {}
            record = self._find_skill(identifier, source.get("level"), str(source.get("projectPath") or ""))
            if record is None:
                raise ValueError("SKILL_INVALID: unknown skill")
            destination_root = _capability_root(str(target.get("level") or "global"), str(target.get("projectPath") or ""), "skills")
            destination_root.mkdir(parents=True, exist_ok=True)
            old = Path(record["path"])
            destination = destination_root / (old.parent.name if old.name.lower() == "skill.md" and old.parent.name != "skills" else old.name)
            if destination.exists():
                raise ValueError("SKILL_INVALID: destination already exists")
            shutil.move(str(old.parent if old.name.lower() == "skill.md" and old.parent.name != "skills" else old), destination)
            moved = self._find_skill(identifier, target.get("level"), str(target.get("projectPath") or ""))
            return {"skill": moved}
        raise NotImplementedError(f"skills RPC is not implemented: {method}")

    def _subagent_records(self) -> list[dict[str, Any]]:
        root = _capability_root("global", "", "subagents")
        records: list[dict[str, Any]] = []
        for path in sorted(root.glob("*.md")) if root.is_dir() else []:
            try:
                raw = path.read_text()
            except OSError:
                continue
            if len(raw.encode()) > MAX_SUBAGENT_BYTES:
                continue
            front, body = _parse_capability_document(raw)
            if not body.strip():
                continue
            name = _slug(front.get("name") or path.stem, 40)
            description = _clip(front.get("description", ""), MAX_CAPABILITY_DESCRIPTION_CHARS)
            tools = _capability_list_value(front.get("tools")) or ["Read", "Glob", "Grep"]
            tools = [tool if tool.lower() == "inherit" else next((known for known in CAPABILITY_TOOLS if known.lower() == tool.lower()), "") for tool in tools]
            tools = list(dict.fromkeys(tool for tool in tools if tool))
            if not name or not description or not tools:
                continue
            updated = datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat()
            records.append({
                "id": name, "name": name, "level": "global", "description": description,
                "enabled": _capability_enabled("subagents", "global", name),
                "scope": {"mode": "global", "projects": []}, "tools": tools,
                "model": front.get("model") or None,
                "fallbackModels": _capability_list_value(front.get("fallbackmodels")),
                "thinkingLevel": (front.get("thinkinglevel") or "").lower() or None,
                "maxTokens": int(front["maxtokens"]) if front.get("maxtokens", "").isdigit() and int(front["maxtokens"]) > 0 else None,
                "path": str(path), "sizeBytes": len(raw.encode()), "createdAt": updated, "updatedAt": updated,
            })
        return sorted(records, key=lambda item: item["name"])

    def _agent_mutation(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        payload = params.get("subagent") if isinstance(params.get("subagent"), dict) else params
        if method in {"agents.list", "agents.active"}:
            records = self._subagent_records()
            if method == "agents.active":
                records = [record for record in records if record["enabled"]]
            return {"subagents": records}
        if method == "agents.disabledBuiltins":
            values = _read_capability_state("subagent-builtins")
            disabled = []
            for raw_key, enabled in values.items():
                if not enabled:
                    try:
                        key = json.loads(raw_key)
                        if key.get("kind") == "subagent-builtins":
                            disabled.append(key["id"])
                    except (TypeError, ValueError, json.JSONDecodeError):
                        pass
            return {"disabled": sorted(disabled)}
        if method == "agents.setBuiltinEnabled":
            identifier = _slug(str(params.get("id") or ""), 40)
            if not identifier:
                raise ValueError("SUBAGENT_INVALID: a builtin handle is required")
            _set_capability_enabled("subagent-builtins", "global", identifier, bool(params.get("enabled")), None)
            return {"id": identifier, "enabled": bool(params.get("enabled"))}
        identifier = _slug(str(params.get("id") or payload.get("id") or payload.get("name") or ""), 40)
        record = next((item for item in self._subagent_records() if item["id"] == identifier), None)
        if method == "agents.read":
            return {"subagent": record, "body": _parse_capability_document(Path(record["path"]).read_text())[1] if record else None}
        if method == "agents.remove":
            if not record:
                return {"ok": False}
            Path(record["path"]).unlink(missing_ok=True)
            return {"ok": True}
        if method == "agents.setEnabled":
            if not record:
                return {"subagent": None}
            _set_capability_enabled("subagents", "global", identifier, bool(params.get("enabled")), None)
            record["enabled"] = bool(params.get("enabled"))
            return {"subagent": record}
        if method == "agents.setScope":
            return {"subagent": record}
        if method in {"agents.create", "agents.update"}:
            if method == "agents.create" and record:
                raise ValueError("SUBAGENT_INVALID: a subagent with this name already exists")
            if method == "agents.update" and not record:
                return {"subagent": None}
            name = identifier
            description = _clip(str(payload.get("description") or (record or {}).get("description") or ""), MAX_CAPABILITY_DESCRIPTION_CHARS)
            if not name or not description:
                raise ValueError("SUBAGENT_INVALID: name and description are required")
            tools = payload.get("tools") if "tools" in payload else (record or {}).get("tools")
            tools = _capability_list_value(tools) if isinstance(tools, str) else list(tools or ["Read", "Glob", "Grep"])
            tools = [tool if str(tool).lower() == "inherit" else next((known for known in CAPABILITY_TOOLS if known.lower() == str(tool).lower()), "") for tool in tools]
            tools = list(dict.fromkeys(tool for tool in tools if tool))
            if not tools:
                raise ValueError("SUBAGENT_INVALID: grant at least one known tool")
            body = str(payload.get("body") or (_parse_capability_document(Path(record["path"]).read_text())[1] if record else f"Do the work the task names and report only what the parent needs."))
            front = {"name": name, "description": description, "tools": "inherit" if tools == ["inherit"] else "[" + ", ".join(tools) + "]"}
            model = payload.get("model", (record or {}).get("model"))
            if model:
                front["model"] = str(model)
            fallback_models = payload.get("fallbackModels", (record or {}).get("fallbackModels"))
            if isinstance(fallback_models, str):
                fallback_models = _capability_list_value(fallback_models)
            if fallback_models:
                front["fallbackModels"] = "[" + ", ".join(str(value) for value in fallback_models) + "]"
            if payload.get("thinkingLevel", (record or {}).get("thinkingLevel")):
                level = str(payload.get("thinkingLevel", (record or {}).get("thinkingLevel"))).lower()
                if level not in THINKING_LEVELS:
                    raise ValueError("SUBAGENT_INVALID: invalid thinking level")
                front["thinkingLevel"] = level
            max_tokens = payload.get("maxTokens", (record or {}).get("maxTokens"))
            if max_tokens:
                front["maxTokens"] = str(min(int(max_tokens), 200000))
            document = "---\n" + "".join(f"{key}: {value}\n" for key, value in front.items()) + f"---\n\n{body.strip()}\n"
            if len(document.encode()) > MAX_SUBAGENT_BYTES:
                raise ValueError("SUBAGENT_INVALID: document exceeds size limit")
            root = _capability_root("global", "", "subagents")
            root.mkdir(parents=True, exist_ok=True)
            path = root / f"{name}.md"
            path.write_text(document)
            if record and record["id"] != name:
                Path(record["path"]).unlink(missing_ok=True)
            if payload.get("enabled") is False:
                _set_capability_enabled("subagents", "global", name, False, None)
            created = next((item for item in self._subagent_records() if item["id"] == name), None)
            return {"subagent": created}
        raise NotImplementedError(f"agents RPC is not implemented: {method}")

    def _desktop_rpc(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        """Handle desktop calls not represented by a dedicated Host RPC."""
        if method.startswith("skills."):
            return self._skill_mutation(method, params)
        if method.startswith("agents."):
            return self._agent_mutation(method, params)

        if method == "mcp.transfer":
            identifier = str(params.get("id") or "").strip()
            source = params.get("from") if isinstance(params.get("from"), dict) else {}
            target = params.get("to") if isinstance(params.get("to"), dict) else {}
            source_level = str(source.get("level") or "global")
            target_level = str(target.get("level") or "global")
            source_project = str(source.get("projectPath") or "")
            target_project = str(target.get("projectPath") or "")
            if not identifier or source_level not in {"global", "project"} or target_level not in {"global", "project"}:
                raise ValueError("MCP_INVALID: invalid transfer target")
            if (source_level == "project" and not source_project) or (target_level == "project" and not target_project):
                raise ValueError("MCP_INVALID: projectPath is required for project scope")
            with self._lock, self._connection:
                row = self._connection.execute("SELECT * FROM mcp_servers WHERE id = ?", (identifier,)).fetchone()
                if row is None:
                    raise KeyError(f"MCP_INVALID: unknown MCP server {identifier}")
                if row["level"] != source_level or _capability_path(str(row["project_path"] or "")) != _capability_path(source_project):
                    raise ValueError("MCP_INVALID: server does not belong to the source scope")
                if source_level == target_level and _capability_path(source_project) == _capability_path(target_project):
                    return {"server": self._mcp_server_from_row(row)}
                occupied = self._connection.execute(
                    "SELECT id, label FROM mcp_servers WHERE level = ? AND project_path = ? AND id != ?",
                    (target_level, _capability_path(target_project) if target_level == "project" else "", identifier),
                ).fetchall()
                if len(occupied) >= 128:
                    raise ValueError("MCP_INVALID: at most 128 MCP servers")
                ids = {str(item["id"]).lower() for item in occupied}
                labels = {str(item["label"]).lower() for item in occupied}
                moved_id = identifier
                moved_label = str(row["label"])
                if moved_id.lower() in ids:
                    for ordinal in range(2, 1000):
                        candidate = f"{identifier[:64 - len(str(ordinal)) - 1].rstrip('-')}-{ordinal}"
                        if candidate.lower() not in ids:
                            moved_id = candidate
                            break
                    else:
                        raise ValueError("MCP_INVALID: no free id at the destination")
                if moved_label.lower() in labels:
                    for ordinal in range(2, 1000):
                        suffix = f" ({ordinal})"
                        base = ""
                        for char in moved_label:
                            if len((base + char).encode()) > 4096 - len(suffix.encode()):
                                break
                            base += char
                        candidate = f"{base.rstrip()}{suffix}"
                        if candidate.lower() not in labels:
                            moved_label = candidate
                            break
                    else:
                        raise ValueError("MCP_INVALID: no free label at the destination")
                self._connection.execute(
                    "UPDATE mcp_servers SET id = ?, label = ?, level = ?, project_path = ?, updated_at_ms = ? WHERE id = ?",
                    (moved_id, moved_label, target_level, _capability_path(target_project) if target_level == "project" else "", self._now_ms(), identifier),
                )
                moved = self._connection.execute("SELECT * FROM mcp_servers WHERE id = ?", (moved_id,)).fetchone()
                if moved is None:
                    raise RuntimeError("MCP_INVALID: transferred server was not found")
                return {"server": self._mcp_server_from_row(moved)}

        if method == "project.memory.get":
            path = str(params.get("path") or "")
            context = self.project_group_context(path)
            memory = self._memory_default() if context is None else self.get_project_group_memory(context["groupId"])
            return {"memory": memory}

        if method == "project.memory.set":
            path = str(params.get("path") or "")
            context = self.project_group_context(path)
            if context is None:
                resolved = self._stored_project_path(path)
                if not Path(resolved).is_dir():
                    raise ValueError("project path must be an existing directory")
                group = self.create_project_group(self._project_display_name(str(resolved)), [str(resolved)])
                group_id = group["id"]
            else:
                group_id = context["groupId"]
            entries = params.get("entries")
            if entries is None:
                content = params.get("content")
                if not isinstance(content, str):
                    raise ValueError("project memory content is required")
                entries = [{"id": "legacy", "title": "", "content": content}] if content.strip() else []
            return {"memory": self.set_project_group_memory(group_id, entries)}

        if method == "session.beginTurn":
            session_id = str(params.get("sessionId") or "").strip()
            if not session_id:
                raise ValueError("sessionId is required")
            turn = self.begin_turn(
                session_id,
                runtime_generation=1,
                owner="electron-main",
            )
            message_id = str(params.get("sessionMessageId") or "").strip()
            if message_id:
                try:
                    self._desktop_rpc("session.collaboration.bind", {
                        "messageId": message_id,
                        "turnId": turn["id"],
                    })
                except Exception:
                    self.end_turn_compat(turn["id"], status="aborted")
                    raise
            return {"turnId": turn["id"]}

        if method == "session.endTurn":
            return self.end_turn_compat(
                str(params.get("turnId") or ""),
                status=str(params.get("status") or "completed"),
                error_code=str(params["errorCode"]) if params.get("errorCode") is not None else None,
                usage=params.get("usage"),
                create_notification=bool(params.get("createNotification", True)),
                recover_inflight=bool(params.get("recoverInflight", False)),
            )

        if method.startswith("session.collaboration."):
            with self._lock, self._connection:
                if method == "session.collaboration.spawn":
                    return self._collaboration_spawn(params)
                if method == "session.collaboration.send":
                    target = str(params.get("sessionId") or "").strip()
                    kind = str(params.get("kind") or "message")
                    if kind not in {"task", "message"}:
                        raise ValueError("invalid message kind")
                    return {"message": self._collaboration_send(params, target, kind)}
                if method == "session.collaboration.message":
                    message_id = str(params.get("messageId") or "").strip()
                    if not message_id:
                        raise ValueError("messageId is required")
                    message = self._collaboration_message(message_id)
                    if message is None:
                        raise KeyError("session message not found")
                    return {"message": message}
                if method == "session.collaboration.status":
                    return self._collaboration_status(str(params.get("sessionId") or "").strip())
                if method == "session.collaboration.list":
                    rows = self._connection.execute(
                        "SELECT id, title, updated_at_ms FROM sessions WHERE deleted_at_ms IS NULL AND mode = 'agent' ORDER BY updated_at_ms DESC, id DESC LIMIT 100"
                    ).fetchall()
                    return {"sessions": [
                        {"sessionId": row["id"], "title": row["title"], "status": self._collaboration_status(row["id"])["status"], "updatedAt": datetime.fromtimestamp(row["updated_at_ms"] / 1000, timezone.utc).isoformat()}
                        for row in rows
                    ]}
                if method == "session.collaboration.result":
                    session_id = str(params.get("sessionId") or "").strip()
                    self._collaboration_title(session_id)
                    message_id = str(params.get("messageId") or "").strip()
                    if message_id:
                        row = self._connection.execute("SELECT * FROM session_collaboration_messages WHERE id = ?", (message_id,)).fetchone()
                    else:
                        turn_id = str(params.get("turnId") or "").strip()
                        row = self._connection.execute(
                            "SELECT * FROM session_collaboration_messages WHERE target_session_id = ? AND (? = '' OR turn_id = ?) ORDER BY created_at DESC LIMIT 1",
                            (session_id, turn_id, turn_id),
                        ).fetchone()
                    if row is not None and row["target_session_id"] != session_id:
                        raise KeyError("message for session not found")
                    message = self._collaboration_row(row) if row else None
                    return {"ready": bool(message and message["status"] not in {"queued", "running"}), "message": message}
                if method == "session.collaboration.pending":
                    session_id = str(params.get("sessionId") or "").strip() or None
                    rows = self._connection.execute(
                        "SELECT * FROM session_collaboration_messages WHERE kind = 'completion' AND status = 'queued' AND (? IS NULL OR target_session_id = ?) ORDER BY created_at LIMIT 64",
                        (session_id, session_id),
                    ).fetchall()
                    return {"messages": [self._collaboration_row(row) for row in rows]}
                if method == "session.collaboration.fail":
                    message_id = str(params.get("messageId") or "").strip()
                    error = str(params.get("error") or "FAILED")[:2000]
                    self._connection.execute(
                        "UPDATE session_collaboration_messages SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status = 'queued'",
                        (error, self._now_ms(), message_id),
                    )
                    row = self._connection.execute("SELECT * FROM session_collaboration_messages WHERE id = ?", (message_id,)).fetchone()
                    if row is None:
                        raise KeyError("session message not found")
                    self._collaboration_insert_callback(row)
                    return {"ok": True}
                if method == "session.collaboration.bind":
                    message_id = str(params.get("messageId") or "").strip()
                    turn_id = str(params.get("turnId") or "").strip()
                    self._collaboration_bind_locked(message_id, turn_id)
                    return {"message": self._collaboration_message(message_id)}
                if method == "session.collaboration.settle":
                    return {"callback": self._collaboration_settle_locked(str(params.get("turnId") or "").strip())}
                if method == "session.collaboration.cancel":
                    return self._collaboration_cancel(params)
            raise NotImplementedError(f"collaboration RPC is not implemented: {method}")

        if method == "review.rollback":
            session_id = str(params.get("sessionId") or "")
            snapshot_id = str(params.get("snapshotId") or "")
            if not session_id or not snapshot_id:
                raise ValueError("sessionId and snapshotId are required")
            session = self.get_session(session_id)
            result = rollback_change(
                self._data_dir, session_id, snapshot_id, Path(session["project_root"]),
            )
            if result["status"] in {"rolledBack", "alreadyRolledBack"}:
                self._mark_review_rolled_back(session_id, result["messageId"])
            return result

        if method == "plugins.setLocale":
            return self._plugins.set_locale(str(params.get("locale") or ""))
        if method == "plugins.list":
            return {"plugins": self._plugins.list()}
        if method == "plugins.loadDev":
            return self._plugins.load_dev(str(params.get("path") or ""))
        if method == "plugins.enable":
            return self._plugins.set_enabled(str(params.get("id") or ""), True) or {"plugin": None}
        if method == "plugins.disable":
            return self._plugins.set_enabled(str(params.get("id") or ""), False) or {"plugin": None}
        if method == "plugins.uninstall":
            return self._plugins.uninstall(str(params.get("id") or ""))
        if method == "plugins.setAutoUpdate":
            return self._plugins.set_auto_update(str(params.get("id") or ""), bool(params.get("enabled", False))) or {"plugin": None}
        if method == "plugins.setScope":
            return self._plugins.set_scope(str(params.get("id") or ""), params.get("scope") if isinstance(params.get("scope"), dict) else {}) or {"plugin": None}
        if method == "plugins.installFromPath":
            return self._plugins.install_from_path(
                str(params.get("path") or ""),
                enable=bool(params.get("enable", True)),
                granted_permissions=params.get("grantedPermissions") if isinstance(params.get("grantedPermissions"), list) else None,
            )
        if method == "plugins.installFromPackage":
            return self._plugins.install_from_path(
                str(params.get("path") or ""),
                enable=bool(params.get("enable", True)),
                expected_shasum=str(params.get("expectedShasum")) if params.get("expectedShasum") else None,
                granted_permissions=params.get("grantedPermissions") if isinstance(params.get("grantedPermissions"), list) else None,
            )
        if method == "market.refresh":
            return self._plugins.refresh_market(bool(params.get("force", True)))
        if method == "market.search":
            return self._plugins.market_search(str(params.get("query") or ""), str(params.get("category") or ""))
        if method == "market.getDetail":
            return self._plugins.market_detail(str(params.get("id") or ""))
        if method == "market.install":
            return self._plugins.market_install(params)
        if method == "market.cancelInstall":
            return self._plugins.cancel_install(str(params.get("id") or ""))
        if method == "market.checkUpdates":
            return self._plugins.check_updates(bool(params.get("refreshRemote", True)))
        if method == "market.applyUpdates":
            return self._plugins.apply_updates(bool(params.get("onlyAuto", True)))
        if method in {"market.reviewSummaries", "market.reviewTickers", "market.reviews"}:
            return self._plugins.reviews(method, params)

        if method == "backgroundTasks.list":
            return self.list_background_tasks()
        if method == "backgroundTasks.output":
            return self.background_task_output(str(params.get("id") or ""))
        if method == "backgroundTasks.stop":
            return self.stop_background_task(str(params.get("id") or ""))

        if method == "session.import":
            summary = params.get("session")
            messages = params.get("messages")
            if not isinstance(summary, dict) or not isinstance(messages, list):
                raise ValueError("session and messages are required")
            session_id = str(summary.get("id") or "")
            title = str(summary.get("title") or "Untitled session")
            if not session_id or len(session_id) > 256 or len(title) > 256:
                raise ValueError("invalid imported session identity")
            normalized = [self._validate_turn_message(message) for message in messages]
            mode = str(summary.get("mode") or "agent")
            if mode not in {"agent", "plan", "goal"}:
                mode = "agent"
            permission_mode = str(summary.get("permissionMode") or "inherit")
            if permission_mode not in TASK_PERMISSION_MODES:
                permission_mode = "inherit"

            def timestamp(value: Any, fallback: int) -> int:
                if not isinstance(value, str) or not value.strip():
                    return fallback
                try:
                    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
                    if parsed.tzinfo is None:
                        parsed = parsed.replace(tzinfo=timezone.utc)
                    return int(parsed.timestamp() * 1000)
                except ValueError as error:
                    raise ValueError("invalid imported session timestamp") from error

            created_at = timestamp(summary.get("createdAt"), self._now_ms())
            updated_at = timestamp(summary.get("updatedAt"), created_at)
            project_path = str(summary.get("projectPath") or "").strip()
            with self._lock, self._connection:
                if self._connection.execute("SELECT 1 FROM sessions WHERE id = ?", (session_id,)).fetchone():
                    return {"ok": True, "imported": False, "skipped": True}
                self._connection.execute(
                    """INSERT INTO sessions(
                       id, project_root, title, status, mode, permission_mode,
                       created_at_ms, updated_at_ms
                    ) VALUES (?, ?, ?, 'active', ?, ?, ?, ?)""",
                    (session_id, project_path, title, mode, permission_mode, created_at, updated_at),
                )
                if normalized:
                    turn_id = self._id("import")
                    self._connection.execute(
                        """INSERT INTO turns(
                           id, session_id, task_id, runtime_generation, owner,
                           lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms
                        ) VALUES (?, ?, NULL, 1, 'import', ?, 0, 'completed', ?, ?)""",
                        (turn_id, session_id, self._id("lease"), created_at, updated_at),
                    )
                    for sequence, message in enumerate(normalized):
                        self._connection.execute(
                            "INSERT INTO turn_messages(turn_id, sequence, message_json, search_text) VALUES (?, ?, ?, ?)",
                            (turn_id, sequence, self._json(message), self._search_text(message)),
                        )
                self._append_event("session.imported", session_id, {
                    "sessionId": session_id, "messageCount": len(normalized),
                })
            return {"ok": True, "imported": True, "skipped": False}

        if method == "visualizations.readFragment":
            session_id = str(params.get("sessionId") or "")
            file_name = str(params.get("fileName") or "")
            if (not session_id or len(session_id) > 256 or
                    any(not (char.isalnum() or char in "-_") for char in session_id) or
                    not file_name or len(file_name) > 256 or
                    Path(file_name).name != file_name or file_name in {".", ".."}):
                raise ValueError("invalid visualization read parameters")
            fragment = self._data_dir / "visualizations" / session_id / file_name
            try:
                with fragment.open("rb") as handle:
                    data = handle.read(512 * 1024 + 1)
            except FileNotFoundError:
                return {"ok": False, "code": "not-found"}
            if len(data) > 512 * 1024:
                return {"ok": False, "code": "too-large"}
            return {"ok": True, "base64": base64.b64encode(data).decode("ascii")}

        if method == "session.deriveTitle":
            session_id = str(params.get("id") or "")
            title = str(params.get("title") or "").strip()
            if not session_id or not title or len(title) > 256:
                raise ValueError("id and title are required")
            with self._lock, self._connection:
                row = self.get_session(session_id)
                if row["title"] not in {"Untitled session", "New session", "新建会话"}:
                    return {"updated": False}
                self._connection.execute(
                    "UPDATE sessions SET title = ?, updated_at_ms = ? WHERE id = ?",
                    (title, self._now_ms(), session_id),
                )
                return {"updated": True}

        if method in {"session.replaceMessages", "session.deleteMessage", "session.retractPendingPrompt"}:
            session_id = str(params.get("sessionId") or "")
            if not session_id:
                raise ValueError("sessionId is required")
            if method == "session.replaceMessages":
                messages = params.get("messages")
                if not isinstance(messages, list):
                    raise ValueError("messages must be an array")
                self._rewrite_session_messages(session_id, messages)
                return {"ok": True}
            target_id = str(params.get("messageId" if method == "session.deleteMessage" else "userMessageId") or "")
            if not target_id:
                raise ValueError("message id is required")
            with self._lock, self._connection:
                row = self._message_row(session_id, target_id)
                if row is None:
                    return {"deleted": False} if method == "session.deleteMessage" else {"retracted": False}
                self._connection.execute(
                    "DELETE FROM turn_messages WHERE turn_id = ? AND sequence = ?",
                    (row["turn_id"], row["sequence"]),
                )
                return {"deleted": True} if method == "session.deleteMessage" else {"retracted": True}

        if method == "session.truncateFrom":
            session_id = str(params.get("sessionId") or "")
            if not session_id:
                raise ValueError("sessionId is required")
            raw_before = params.get("truncateBefore")
            truncate_before = int(raw_before) if raw_before is not None else None
            return self._truncate_session_from(
                session_id,
                str(params.get("fromMessageId") or ""),
                truncate_before,
            )

        if method == "todos.get":
            session_id = str(params.get("sessionId") or "")
            with self._lock:
                self.get_session(session_id)
                row = self._connection.execute(
                    "SELECT revision, updated_at, todos_json FROM todo_snapshots WHERE session_id = ?",
                    (session_id,),
                ).fetchone()
                if row is None:
                    return {"sessionId": session_id, "todos": [], "revision": 0, "updatedAt": 0}
                return {
                    "sessionId": session_id,
                    "todos": json.loads(row["todos_json"]),
                    "revision": row["revision"],
                    "updatedAt": row["updated_at"],
                }

        if method in {"session.saveRevision", "session.listRevisions", "session.activateRevision", "session.saveActiveRevision"}:
            session_id = str(params.get("sessionId") or "")
            root_user_id = str(params.get("rootUserId") or "")
            if not session_id or (method != "session.saveActiveRevision" and not root_user_id):
                raise ValueError("sessionId and rootUserId are required")
            with self._lock, self._connection:
                self.get_session(session_id)
                if method == "session.listRevisions":
                    rows = self._connection.execute(
                        """SELECT revision_index, is_active, message_count, created_at
                           FROM message_revisions WHERE session_id = ? AND root_user_id = ?
                           ORDER BY revision_index ASC""",
                        (session_id, root_user_id),
                    ).fetchall()
                    return {"revisions": [dict(row) for row in rows]}
                if method == "session.saveActiveRevision":
                    current = self._session_messages(session_id)
                    root = next((m.get("id") for m in current if m.get("role") == "user"), "")
                    if not root:
                        return {"saved": None}
                    params = {**params, "messages": current, "rootUserId": root}
                    root_user_id = root
                if method in {"session.saveRevision", "session.saveActiveRevision"}:
                    messages = params.get("messages")
                    if not isinstance(messages, list):
                        raise ValueError("messages must be an array")
                    messages = [self._validate_turn_message(message) for message in messages]
                    current = self._connection.execute(
                        """SELECT COALESCE(MAX(revision_index), 0) + 1
                           FROM message_revisions WHERE session_id = ? AND root_user_id = ?""",
                        (session_id, root_user_id),
                    ).fetchone()[0]
                    if params.get("makeActive"):
                        self._connection.execute(
                            "UPDATE message_revisions SET is_active = 0 WHERE session_id = ? AND root_user_id = ?",
                            (session_id, root_user_id),
                        )
                    revision_id = self._id("revision")
                    self._connection.execute(
                        """INSERT INTO message_revisions(
                           id, session_id, root_user_id, revision_index, is_active,
                           messages_json, message_count, created_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                        (revision_id, session_id, root_user_id, current, int(bool(params.get("makeActive"))),
                         self._json(messages), len(messages), self._now_ms()),
                    )
                    return {"revision": {"id": revision_id, "revisionIndex": current, "messageCount": len(messages)}}
                index = int(params.get("revisionIndex", 1))
                row = self._message_revision(session_id, root_user_id, index)
                messages = json.loads(row["messages_json"])
            self._rewrite_session_messages(session_id, messages)
            return {"messages": messages}

        if method == "scheduled.import":
            tasks = params.get("tasks")
            if not isinstance(tasks, list):
                tasks = []
            return {"imported": self.import_scheduled_tasks(tasks)}

        if method == "search.context":
            session_id = str(params.get("sessionId") or "")
            message_id = str(params.get("messageId") or "")
            query = str(params.get("query") or "")
            direction = str(params.get("direction") or "around")
            if direction not in {"around", "before", "after"} or len(query) > 500:
                raise ValueError("invalid search context")
            messages = self._session_messages(session_id)
            index = next((i for i, message in enumerate(messages) if message.get("id") == message_id), -1)
            if index < 0:
                raise KeyError("message not found")
            start = 0 if direction == "after" else max(0, index - 10)
            end = len(messages) if direction == "before" else min(len(messages), index + 11)
            selected = messages[start:end]
            matching = [i for i, message in enumerate(messages) if query.lower() in str(message.get("content") or "").lower()]
            previous = [messages[i].get("id") for i in matching if i < index]
            following = [messages[i].get("id") for i in matching if i > index]
            return {
                "messages": selected,
                "hasMoreBefore": start > 0,
                "hasMoreAfter": end < len(messages),
                "previousMatchId": previous[-1] if previous else None,
                "nextMatchId": following[0] if following else None,
            }

        if method == "stats.getTokenUsageHistory":
            return self._usage_history(params)

        if method == "worktree.probe":
            project_path = str(params.get("projectPath") or "")
            try:
                info = self._probe_worktree(project_path)
                dirty = bool(self._git(Path(project_path).expanduser().resolve(), ["status", "--porcelain"]).stdout.strip())
                return {"available": True, "uncommittedChanges": dirty, "branch": info["branch"]}
            except WorktreeError as error:
                return {"available": False, "errorCode": error.code, "message": error.message}

        if method in {"worktree.preview", "worktree.merge", "worktree.behind", "worktree.sync", "worktree.pendingWork", "worktree.setupLog", "worktree.location"}:
            session_id = str(params.get("sessionId") or "")
            if not session_id:
                raise ValueError("sessionId is required")
            row = self._worktree_row(session_id)
            if row is None:
                raise WorktreeError("WORKTREE_NOT_ISOLATED", "the session has no isolated worktree")
            project = Path(self.get_session(session_id)["project_root"])
            root = Path(row["path"])
            if method == "worktree.location":
                if not root.is_dir() or root.is_symlink():
                    raise WorktreeError("WORKTREE_MISSING", "the isolated worktree folder no longer exists")
                prefix = str(row["prefix"]).strip("/")
                return {"path": str(root / prefix) if prefix else str(root)}
            if method == "worktree.setupLog":
                return {"setupStatus": row["setup_status"] or "none", "log": row["setup_log"]}
            if method == "worktree.pendingWork":
                branch = row["branch"]
                owner = row["owner_branch"]
                commits = self._git_required(project, ["rev-list", "--count", f"{owner}..{branch}"])
                dirty = bool(self._worktree_status(row).strip()) if root.is_dir() and not root.is_symlink() else False
                return {"unmergedCommits": int(commits or 0), "uncommittedChanges": dirty}
            if method == "worktree.behind":
                count = self._git_required(project, ["rev-list", "--count", f"{row['branch']}..{row['owner_branch']}"])
                return {"commits": int(count or 0)}
            if method == "worktree.preview":
                status = self._worktree_status(row)
                commits_raw = self._git_required(root, ["log", "-z", "--format=%H%x1f%s", f"{row['owner_branch']}..{row['branch']}"])
                commits = []
                for item in commits_raw.split("\0"):
                    if "\x1f" in item:
                        sha, subject = item.strip().split("\x1f", 1)
                        commits.append({"sha": sha, "subject": subject})
                files = []
                diff = self._git_required(root, ["diff", "--no-renames", "--name-status", f"{row['owner_branch']}...{row['branch']}"])
                for line in diff.splitlines():
                    parts = line.split("\t", 1)
                    if len(parts) == 2:
                        files.append({"status": parts[0][:1], "path": parts[1], "uncommitted": False})
                for line in status.splitlines():
                    if len(line) >= 4:
                        path = line[3:]
                        files = [item for item in files if item["path"] != path]
                        files.append({"status": line[:2].strip() or "?", "path": path, "uncommitted": True})
                files.sort(key=lambda item: item["path"])
                conflict = (root / ".git" / "MERGE_HEAD").exists() if (root / ".git").is_dir() else False
                head = self._git_required(root, ["rev-parse", "HEAD"])
                owner_tip = self._git_required(project, ["rev-parse", row["owner_branch"]])
                fingerprint = [head, owner_tip, str(conflict), status, self._git_required(root, ["diff", "--binary"])]
                untracked = self._git_required(root, ["ls-files", "--others", "--exclude-standard", "-z"])
                for relative in untracked.split("\0"):
                    if relative:
                        candidate = root / relative
                        if candidate.is_file() and not candidate.is_symlink():
                            fingerprint.append(relative)
                            fingerprint.append(candidate.read_bytes().hex())
                token = hashlib.sha256("\n".join(fingerprint).encode()).hexdigest()[:16]
                return {"preview": {
                    "branch": row["branch"], "ownerBranch": row["owner_branch"],
                    "commits": commits, "files": files, "conflict": conflict,
                    "previewToken": token,
                }}
            if method == "worktree.sync":
                if not root.is_dir() or root.is_symlink():
                    raise WorktreeError("WORKTREE_MISSING", "the isolated worktree folder no longer exists")
                result = self._git(root, ["merge", "--no-edit", row["owner_branch"]])
                if result.returncode:
                    self._set_worktree_status(row["id"], "conflict")
                    raise WorktreeError("WORKTREE_CONFLICT", (result.stderr or result.stdout).strip() or "merge conflict")
                self._set_worktree_status(row["id"], "active")
                return {"outcome": {"result": "synced"}}
            if method == "worktree.merge":
                requested = str(params.get("previewToken") or "")
                preview = self._desktop_rpc("worktree.preview", {"sessionId": session_id})["preview"]
                if preview["previewToken"] != requested:
                    raise WorktreeError("WORKTREE_CHANGED_SINCE_PREVIEW", "the session or project changed after the preview")
                if not preview["commits"] and not preview["files"] and not preview["conflict"]:
                    return {"outcome": {"result": "nothingToMerge"}}
                if self._git(root, ["branch", "--show-current"]).stdout.strip() != row["branch"]:
                    raise WorktreeError("WORKTREE_SESSION_BRANCH_CHANGED", "the worktree is no longer on its own branch")
                if self._worktree_status(row).strip():
                    self._git_required(root, ["add", "-A"])
                    title = str(self.get_session(session_id)["title"] or "session")
                    self._git_required(root, ["commit", "-q", "-m", f"{title} (PI-Desktop session)"])
                merged = self._git(root, ["merge", "--no-edit", row["owner_branch"]])
                if merged.returncode:
                    self._set_worktree_status(row["id"], "conflict")
                    raise WorktreeError("WORKTREE_CONFLICT", (merged.stderr or merged.stdout).strip() or "merge conflict")
                if self._git(project, ["status", "--porcelain"]).stdout.strip():
                    raise WorktreeError("WORKTREE_PROJECT_DIRTY", "uncommitted changes in the project would be overwritten")
                landing = self._git_required(root, ["rev-parse", row["branch"]])
                self._git_required(project, ["merge", "--ff-only", "--no-edit", landing])
                self._set_worktree_status(row["id"], "merged")
                return {"outcome": {"result": "merged", "commits": len(preview["commits"]), "files": len(preview["files"])}}

        if method == "worktree.behindAll":
            counts: dict[str, int] = {}
            with self._lock:
                rows = self._connection.execute("SELECT * FROM worktrees WHERE session_id IS NOT NULL AND delegation_id IS NULL").fetchall()
            for row in rows:
                try:
                    project = Path(self.get_session(row["session_id"])["project_root"])
                    counts[row["session_id"]] = int(self._git_required(project, ["rev-list", "--count", f"{row['branch']}..{row['owner_branch']}"]) or 0)
                except (KeyError, WorktreeError, ValueError):
                    continue
            return {"counts": counts, "statusesChanged": False}

        if method in {"worktree.setupCommand.get", "worktree.setupCommand.set"}:
            project_path = str(params.get("projectPath") or "")
            project = str(self.canonical_project_root(project_path))
            if method.endswith("get"):
                return {"command": self._worktree_setup_command(project)}
            command = params.get("command")
            with self._lock, self._connection:
                if command is None or not str(command).strip():
                    self._connection.execute("DELETE FROM worktree_setup_commands WHERE project_path = ?", (project,))
                else:
                    self._connection.execute(
                        "INSERT OR REPLACE INTO worktree_setup_commands(project_path, command, updated_at_ms) VALUES (?, ?, ?)",
                        (project, str(command).strip(), self._now_ms()),
                    )
            return {"ok": True}

        if method == "projects.remove":
            path = str(params.get("path") or "").strip()
            if not path:
                raise ValueError("path is required")
            with self._lock, self._connection:
                sessions = self._connection.execute(
                    "SELECT id FROM sessions WHERE project_root = ? AND status != 'soft_deleted'", (path,)
                ).fetchall()
            for row in sessions:
                self.delete_session(row["id"], "permanent")
            return {"removed": bool(sessions), "sessionsRemoved": len(sessions)}

        if method == "permissions.resolve":
            request_id = str(params.get("requestId") or "")
            decision = str(params.get("decision") or "deny")
            if not request_id or decision not in {"allow-once", "allow-session", "deny"}:
                raise ValueError("invalid permission resolution")
            self.set_setting(request_id, {"decision": decision, "resolvedAt": self._now_ms()}, "permissions")
            return {"ok": True}

        if method == "session.fork":
            source_id = str(params.get("id") or params.get("sessionId") or "")
            source = self.get_session(source_id)
            fork = self.create_session(source["project_root"], str(params.get("title") or f"Fork of {source['title']}"))
            messages = self._session_messages(source_id)
            through = str(params.get("throughMessageId") or "")
            if through:
                index = next((i for i, message in enumerate(messages) if message.get("id") == through), -1)
                if index < 0:
                    raise KeyError("message not found")
                messages = messages[: index + 1]
            self._rewrite_session_messages(fork["id"], messages)
            created = self.get_session(fork["id"])
            return {"session": {
                "id": created["id"],
                "title": created["title"],
                "messageCount": len(messages),
                "projectPath": created["project_root"],
                "mode": created["mode"],
                "permissionMode": created["permission_mode"],
                "createdAt": datetime.fromtimestamp(created["created_at_ms"] / 1000, timezone.utc).isoformat(),
                "updatedAt": datetime.fromtimestamp(created["updated_at_ms"] / 1000, timezone.utc).isoformat(),
                "messages": messages,
            }}

        raise NotImplementedError(f"desktop RPC is not implemented: {method}")

    def _mark_review_rolled_back(self, session_id: str, message_id: str) -> None:
        with self._lock, self._connection:
            rows = self._connection.execute(
                "SELECT tm.turn_id, tm.sequence, tm.message_json FROM turn_messages tm "
                "JOIN turns t ON t.id = tm.turn_id WHERE t.session_id = ?",
                (session_id,),
            ).fetchall()
            for row in rows:
                try:
                    message = json.loads(row["message_json"])
                except (TypeError, ValueError, json.JSONDecodeError):
                    continue
                if not isinstance(message, dict) or message.get("id") != message_id:
                    continue
                tool_result = message.get("toolResult")
                details = tool_result.get("details") if isinstance(tool_result, dict) else None
                review = details.get("review") if isinstance(details, dict) else None
                if not isinstance(review, dict):
                    continue
                review["state"] = "rolledBack"
                self._connection.execute(
                    "UPDATE turn_messages SET message_json = ?, search_text = ? WHERE turn_id = ? AND sequence = ?",
                    (self._json(message), self._search_text(message), row["turn_id"], row["sequence"]),
                )

    def _usage_history(self, params: dict[str, Any]) -> dict[str, Any]:
        bucket = str(params.get("bucket") or "day")
        if bucket not in {"day", "week", "month"}:
            bucket = "day"
        with self._lock:
            rows = self._connection.execute(
                "SELECT updated_at_ms, usage_json FROM turns WHERE status = 'completed' ORDER BY updated_at_ms ASC"
            ).fetchall()
        totals = {"inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0, "reasoningTokens": 0, "turnCount": 0}
        grouped: dict[str, dict[str, Any]] = {}
        for row in rows:
            try:
                usage = json.loads(row["usage_json"] or "{}")
            except (TypeError, ValueError, json.JSONDecodeError):
                usage = {}
            if not isinstance(usage, dict):
                usage = {}
            if isinstance(usage.get("operations"), list):
                merged = {key: sum(int(item.get(key) or 0) for item in usage["operations"] if isinstance(item, dict)) for key in ("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens")}
            else:
                merged = {key: int(usage.get(key) or 0) for key in ("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens")}
            dt = datetime.fromtimestamp(row["updated_at_ms"] / 1000, timezone.utc)
            key = dt.strftime("%Y-%m") if bucket == "month" else (f"{dt.isocalendar().year}-W{dt.isocalendar().week:02d}" if bucket == "week" else dt.strftime("%Y-%m-%d"))
            item = grouped.setdefault(key, {"date": key, "timestamp": row["updated_at_ms"], **{name: 0 for name in merged}, "turnCount": 0})
            for name, value in merged.items():
                item[name] += value
                totals[name] += value
            item["turnCount"] += 1
            totals["turnCount"] += 1
        return {"bucket": bucket, "items": list(grouped.values()), "totals": totals}

    def _provider_from_row(self, row: sqlite3.Row) -> dict[str, Any]:
        data = dict(row)
        data["enabled"] = bool(data.get("enabled", 1))
        auth_kind = data.get("auth_kind") or "api_key_and_base_url"
        secret_ref = data.get("secret_ref") or ""
        has_secret = False
        if auth_kind != "none" and secret_ref:
            try:
                has_secret = bool(self.secrets.has(secret_ref) and self.secrets.get(secret_ref))
            except Exception:
                has_secret = False
        data["has_secret"] = has_secret
        return data

    def list_providers(self, include_disabled: bool = False) -> list[dict[str, Any]]:
        with self._lock:
            query = "SELECT * FROM providers" if include_disabled else "SELECT * FROM providers WHERE enabled = 1"
            rows = self._connection.execute(query).fetchall()
            providers = [self._provider_from_row(r) for r in rows]
            saved_order = self.get_setting("providers.order", "app")
            ranks = {
                provider_id: index
                for index, provider_id in enumerate(saved_order or [])
                if isinstance(provider_id, str)
            }
            providers.sort(key=lambda provider: ranks.get(provider["id"], len(ranks) + provider["created_at_ms"]))
            return providers

    def get_provider(self, id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._connection.execute("SELECT * FROM providers WHERE id = ?", (id,)).fetchone()
            return self._provider_from_row(row) if row else None

    def create_provider(
        self,
        *,
        id: str = "",
        name: str,
        vendor_key: str = "custom",
        base_url: str = "",
        api_style: str = "",
        auth_kind: str = "api_key_and_base_url",
        models_json: str = "[]",
        default_model_id: str = "",
        config_json: str = "{}",
        secret_value: str = "",
        enabled: bool = True,
    ) -> dict[str, Any]:
        name = name.strip()
        if not name:
            raise ValueError("name must not be empty")
        provider_id = id.strip() if id and id.strip() else self._id("provider")
        if len(provider_id) > 128:
            raise ValueError("provider id exceeds maximum length")
        now = self._now_ms()
        with self._lock, self._connection:
            existing = self._connection.execute("SELECT 1 FROM providers WHERE id = ?", (provider_id,)).fetchone()
            if existing:
                raise ValueError("provider already exists")
            secret_ref = None
            if auth_kind != "none" and secret_value:
                secret_ref = secret_ref_for_provider(provider_id)
                self.secrets.set(secret_ref, secret_value)
            self._connection.execute(
                """
                INSERT INTO providers (
                    id, name, vendor_key, base_url, api_style, auth_kind,
                    secret_ref, models_json, default_model_id, config_json,
                    enabled, created_at_ms, updated_at_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    provider_id, name, vendor_key or "custom", base_url or "",
                    api_style or "", auth_kind or "api_key_and_base_url", secret_ref,
                    models_json or "[]", default_model_id or "", config_json or "{}",
                    1 if enabled else 0, now, now,
                ),
            )
            row = self._connection.execute("SELECT * FROM providers WHERE id = ?", (provider_id,)).fetchone()
            return self._provider_from_row(row)

    def update_provider(
        self,
        *,
        id: str,
        name: str | None = None,
        vendor_key: str | None = None,
        base_url: str | None = None,
        api_style: str | None = None,
        auth_kind: str | None = None,
        models_json: str | None = None,
        default_model_id: str | None = None,
        config_json: str | None = None,
        secret_value: str | None = None,
        enabled: bool | None = None,
    ) -> dict[str, Any]:
        with self._lock, self._connection:
            row = self._connection.execute("SELECT * FROM providers WHERE id = ?", (id,)).fetchone()
            if not row:
                raise KeyError("provider not found")
            curr = dict(row)
            new_name = name.strip() if name is not None else curr["name"]
            if not new_name:
                raise ValueError("name must not be empty")
            new_vendor_key = vendor_key if vendor_key is not None else curr["vendor_key"]
            new_base_url = base_url if base_url is not None else curr["base_url"]
            new_api_style = api_style if api_style is not None else curr["api_style"]
            new_auth_kind = auth_kind if auth_kind is not None else curr["auth_kind"]
            new_models_json = models_json if models_json is not None else curr["models_json"]
            new_default_model_id = default_model_id if default_model_id is not None else curr["default_model_id"]
            new_config_json = config_json if config_json is not None else curr["config_json"]
            new_enabled = enabled if enabled is not None else bool(curr["enabled"])
            secret_ref = curr["secret_ref"]
            if new_auth_kind == "none":
                if secret_ref:
                    self.secrets.delete(secret_ref)
                self.secrets.delete(secret_ref_for_provider(id))
                self.secrets.delete(secret_ref_for_provider_oauth(id))
                secret_ref = None
            elif secret_value is not None:
                if secret_value:
                    secret_ref = secret_ref_for_provider(id)
                    self.secrets.set(secret_ref, secret_value)
                else:
                    if secret_ref:
                        self.secrets.delete(secret_ref)
                    self.secrets.delete(secret_ref_for_provider(id))
                    secret_ref = None
            now = self._now_ms()
            self._connection.execute(
                """
                UPDATE providers SET
                    name = ?, vendor_key = ?, base_url = ?, api_style = ?,
                    auth_kind = ?, secret_ref = ?, models_json = ?, default_model_id = ?,
                    config_json = ?, enabled = ?, updated_at_ms = ?
                WHERE id = ?
                """,
                (
                    new_name, new_vendor_key, new_base_url, new_api_style,
                    new_auth_kind, secret_ref, new_models_json, new_default_model_id,
                    new_config_json, 1 if new_enabled else 0, now, id,
                ),
            )
            updated = self._connection.execute("SELECT * FROM providers WHERE id = ?", (id,)).fetchone()
            return self._provider_from_row(updated)

    def delete_provider(self, id: str) -> bool:
        with self._lock, self._connection:
            row = self._connection.execute("SELECT * FROM providers WHERE id = ?", (id,)).fetchone()
            if not row:
                return False
            if row["secret_ref"]:
                self.secrets.delete(row["secret_ref"])
            self.secrets.delete(secret_ref_for_provider(id))
            self.secrets.delete(secret_ref_for_provider_oauth(id))
            self._connection.execute("DELETE FROM providers WHERE id = ?", (id,))
            return True

    def reorder_providers(self, *, id: str, target_id: str, placement: str) -> bool:
        if placement not in {"before", "after"}:
            raise ValueError("placement must be before or after")
        with self._lock, self._connection:
            ids = [row["id"] for row in self._connection.execute(
                "SELECT id FROM providers ORDER BY created_at_ms ASC, id ASC"
            )]
            saved = self.get_setting("providers.order", "app")
            if isinstance(saved, list):
                known = set(ids)
                ids = [value for value in saved if value in known] + [value for value in ids if value not in saved]
            try:
                source = ids.index(id)
                target = ids.index(target_id)
            except ValueError:
                return False
            if source == target:
                return True
            moved = ids.pop(source)
            destination = target + (1 if placement == "after" else 0)
            if source < destination:
                destination -= 1
            ids.insert(destination, moved)
            self.set_setting("providers.order", ids, "app")
            return True

    def list_provider_models(self, provider_id: str = "") -> list[dict[str, Any]]:
        providers = self.list_providers(include_disabled=True)
        selected = [p for p in providers if not provider_id or p["id"] == provider_id]
        result: list[dict[str, Any]] = []
        for provider in selected:
            try:
                configured = json.loads(provider.get("models_json") or "[]")
            except (TypeError, ValueError):
                configured = []
            if isinstance(configured, list):
                for model in configured:
                    if not isinstance(model, dict) or not str(model.get("id", "")).strip():
                        continue
                    result.append({
                        "providerId": provider["id"],
                        "modelId": str(model["id"]),
                        "displayName": str(model.get("name") or model.get("displayName") or model["id"]),
                        "source": "user",
                        "capabilities": model.get("capabilities", []),
                        "contextWindow": model.get("contextWindow"),
                        "discoveryState": None,
                    })
            cached = self.get_setting(f"models:{provider['id']}", "provider_models")
            if isinstance(cached, list):
                result.extend(model for model in cached if isinstance(model, dict))
        return result

    def cache_provider_models(
        self, provider_id: str, models: list[dict[str, Any]], complete: bool
    ) -> tuple[int, list[dict[str, Any]]]:
        if not self.get_provider(provider_id):
            raise KeyError("provider not found")
        normalized: list[dict[str, Any]] = []
        for model in models:
            if not isinstance(model, dict) or not str(model.get("modelId") or model.get("id") or "").strip():
                continue
            model_id = str(model.get("modelId") or model.get("id")).strip()
            normalized.append({
                "providerId": provider_id,
                "modelId": model_id,
                "displayName": str(model.get("displayName") or model.get("name") or model_id).strip() or model_id,
                "source": "discovered",
                "capabilities": model.get("capabilities", []),
                "contextWindow": model.get("contextWindow"),
                "discoveryState": "published",
            })
        current = self.get_setting(f"models:{provider_id}", "provider_models")
        current = [model for model in current if isinstance(model, dict)] if isinstance(current, list) else []
        by_id = {str(model.get("modelId", "")).lower(): model for model in current}
        if complete and normalized:
            for model in current:
                if str(model.get("modelId", "")).lower() not in {item["modelId"].lower() for item in normalized}:
                    model["discoveryState"] = "unlisted"
        for model in normalized:
            by_id[model["modelId"].lower()] = model
        merged = list(by_id.values())
        self.update_setting(f"models:{provider_id}", merged, "provider_models")
        return len(normalized), self.list_provider_models(provider_id)

    def get_setting(self, key: str, ns: str = "app") -> Any:
        with self._lock:
            row = self._connection.execute(
                "SELECT value_json FROM kv WHERE ns = ? AND key = ?", (ns, key)
            ).fetchone()
            if row:
                try:
                    return json.loads(row[0])
                except Exception:
                    return None
            return None

    def set_secret(self, secret_ref: str, value: str) -> None:
        if not secret_ref:
            raise ValueError("secret_ref required")
        self.secrets.set(secret_ref, value)

    def get_secret(self, secret_ref: str) -> str | None:
        if not secret_ref:
            raise ValueError("secret_ref required")
        return self.secrets.get(secret_ref)

    def has_secret(self, secret_ref: str) -> bool:
        if not secret_ref:
            raise ValueError("secret_ref required")
        return self.secrets.has(secret_ref)

    def delete_secret(self, secret_ref: str) -> None:
        if not secret_ref:
            raise ValueError("secret_ref required")
        self.secrets.delete(secret_ref)

    def set_setting(self, key: str, value: Any, ns: str = "app") -> None:
        with self._lock, self._connection:
            now = self._clock()
            self._connection.execute(
                """
                INSERT OR REPLACE INTO kv (ns, key, value_json, updated_at)
                VALUES (?, ?, ?, ?)
                """,
                (ns, key, json.dumps(value, separators=(",", ":"), allow_nan=False), now),
            )

    def update_setting(self, key: str, patch: dict[str, Any], ns: str = "app") -> dict[str, Any]:
        with self._lock, self._connection:
            row = self._connection.execute(
                "SELECT value_json FROM kv WHERE ns = ? AND key = ?", (ns, key)
            ).fetchone()
            try:
                current = json.loads(row[0]) if row else {}
            except (TypeError, ValueError):
                current = {}
            if not isinstance(current, dict):
                current = {}
            current.update(patch)
            self._connection.execute(
                """
                INSERT OR REPLACE INTO kv (ns, key, value_json, updated_at)
                VALUES (?, ?, ?, ?)
                """,
                (ns, key, json.dumps(current, separators=(",", ":"), allow_nan=False), self._clock()),
            )
            return current

    def get_state(self, namespace: str, key: str) -> Any:
        return self.get_setting(key, namespace)

    def get_state_entry(self, namespace: str, key: str) -> tuple[bool, Any]:
        with self._lock:
            row = self._connection.execute(
                "SELECT value_json FROM kv WHERE ns = ? AND key = ?", (namespace, key)
            ).fetchone()
            if row is None:
                return False, None
            try:
                return True, json.loads(row[0])
            except (TypeError, ValueError, json.JSONDecodeError):
                return False, None

    def update_state(
        self, namespace: str, key: str, value: Any, *, merge_object: bool = False
    ) -> Any:
        if merge_object:
            if not isinstance(value, dict):
                raise ValueError("merged state must be an object")
            return self.update_setting(key, value, namespace)
        self.set_setting(key, value, namespace)
        return value

    def delete_state(self, namespace: str, key: str) -> bool:
        with self._lock, self._connection:
            cursor = self._connection.execute(
                "DELETE FROM kv WHERE ns = ? AND key = ?", (namespace, key)
            )
            return cursor.rowcount > 0

    def set_provider_secret(self, id: str, secret_value: str) -> dict[str, Any]:
        with self._lock, self._connection:
            row = self._connection.execute("SELECT * FROM providers WHERE id = ?", (id,)).fetchone()
            if not row:
                raise KeyError("provider not found")
            ref = secret_ref_for_provider(id)
            now = self._now_ms()
            if secret_value:
                self.secrets.set(ref, secret_value)
                self._connection.execute(
                    "UPDATE providers SET secret_ref = ?, updated_at_ms = ? WHERE id = ?",
                    (ref, now, id),
                )
            else:
                self.secrets.delete(ref)
                self._connection.execute(
                    "UPDATE providers SET secret_ref = NULL, updated_at_ms = ? WHERE id = ?",
                    (now, id),
                )
            updated = self._connection.execute("SELECT * FROM providers WHERE id = ?", (id,)).fetchone()
            return self._provider_from_row(updated)

    def resolve_provider_secret(
        self,
        *,
        session_id: str,
        provider_id: str,
        purpose: str = "",
        turn_id: str = "",
        runtime_generation: int = 0,
        owner: str = "",
        lease_token: str = "",
        principal: str = "electron-main",
    ) -> dict[str, Any]:
        failure = None
        result = None
        with self._lock, self._connection:
            if principal not in {"electron-main", "agent-runtime"}:
                failure = PermissionError("unauthorized principal")
                if session_id:
                    self._append_event(
                        "audit.provider.secret",
                        session_id,
                        {
                            "principal": principal,
                            "sessionId": session_id,
                            "providerId": provider_id,
                            "purpose": purpose or "",
                            "decision": "denied",
                            "secretLength": 0,
                            "secretHash": "",
                            "reason": "unauthorized_principal",
                        },
                    )
            else:
                try:
                    if session_id:
                        self.get_session(session_id)
                    if turn_id:
                        self._turn_for_lease(
                            turn_id=turn_id,
                            session_id=session_id,
                            task_id="",
                            runtime_generation=runtime_generation,
                            owner=owner,
                            lease_token=lease_token,
                        )
                    row = self._connection.execute("SELECT * FROM providers WHERE id = ?", (provider_id,)).fetchone()
                    if not row:
                        failure = KeyError("provider not found")
                        if session_id:
                            self._append_event(
                                "audit.provider.secret",
                                session_id,
                                {
                                    "principal": principal,
                                    "sessionId": session_id,
                                    "providerId": provider_id,
                                    "purpose": purpose or "",
                                    "decision": "denied",
                                    "secretLength": 0,
                                    "secretHash": "",
                                    "reason": "provider_not_found",
                                },
                            )
                    else:
                        provider = dict(row)
                        auth_kind = provider.get("auth_kind") or "api_key_and_base_url"
                        if auth_kind == "none":
                            if session_id:
                                self._append_event(
                                    "audit.provider.secret",
                                    session_id,
                                    {
                                        "principal": principal,
                                        "sessionId": session_id,
                                        "providerId": provider_id,
                                        "purpose": purpose or "",
                                        "decision": "allowed",
                                        "secretLength": 0,
                                        "secretHash": "",
                                    },
                                )
                            result = {
                                "provider_id": provider_id,
                                "secret_value": "",
                                "auth_kind": "none",
                                "base_url": provider.get("base_url") or "",
                                "api_style": provider.get("api_style") or "",
                            }
                        else:
                            secret_ref = provider.get("secret_ref") or secret_ref_for_provider(provider_id)
                            try:
                                secret_value = self.secrets.get(secret_ref)
                            except Exception:
                                secret_value = None
                            if not secret_value:
                                failure = ValueError("PROVIDER_SECRET_MISSING")
                                if session_id:
                                    self._append_event(
                                        "audit.provider.secret",
                                        session_id,
                                        {
                                            "principal": principal,
                                            "sessionId": session_id,
                                            "providerId": provider_id,
                                            "purpose": purpose or "",
                                            "decision": "denied",
                                            "secretLength": 0,
                                            "secretHash": "",
                                            "reason": "secret_missing",
                                        },
                                    )
                            else:
                                secret_hash = hashlib.sha256(secret_value.encode("utf-8")).hexdigest()
                                if session_id:
                                    self._append_event(
                                        "audit.provider.secret",
                                        session_id,
                                        {
                                            "principal": principal,
                                            "sessionId": session_id,
                                            "providerId": provider_id,
                                            "purpose": purpose or "",
                                            "decision": "allowed",
                                            "secretLength": len(secret_value),
                                            "secretHash": secret_hash,
                                        },
                                    )
                                result = {
                                    "provider_id": provider_id,
                                    "secret_value": secret_value,
                                    "auth_kind": auth_kind,
                                    "base_url": provider.get("base_url") or "",
                                    "api_style": provider.get("api_style") or "",
                                }
                except Exception as err:
                    if failure is None:
                        failure = err
        if failure is not None:
            raise failure
        return result

    def _credential_from_row(self, row: sqlite3.Row) -> dict[str, Any]:
        data = dict(row)
        secret_ref = data.get("secret_ref") or ""
        data["has_secret"] = bool(secret_ref and self.secrets.has(secret_ref))
        return data

    def list_credentials(self, credential_type: str = "") -> list[dict[str, Any]]:
        with self._lock:
            if credential_type:
                rows = self._connection.execute(
                    "SELECT * FROM credentials WHERE credential_type = ? ORDER BY created_at_ms ASC",
                    (credential_type,),
                ).fetchall()
            else:
                rows = self._connection.execute(
                    "SELECT * FROM credentials ORDER BY created_at_ms ASC"
                ).fetchall()
            return [self._credential_from_row(r) for r in rows]

    def get_credential(self, id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._connection.execute("SELECT * FROM credentials WHERE id = ?", (id,)).fetchone()
            return self._credential_from_row(row) if row else None

    def set_credential(
        self,
        *,
        id: str,
        credential_type: str = "user",
        purpose: str = "",
        secret_value: str = "",
        description: str = "",
    ) -> dict[str, Any]:
        if not id or len(id) > 256:
            raise ValueError("credential id must contain 1 to 256 characters")
        if credential_type not in {"user", "mcp", "plugin"}:
            raise ValueError("credential_type must be user, mcp, or plugin")
        now = self._now_ms()
        ref = secret_ref_for_credential(credential_type, id, purpose)
        with self._lock, self._connection:
            if secret_value:
                self.secrets.set(ref, secret_value)
            row = self._connection.execute("SELECT * FROM credentials WHERE id = ?", (id,)).fetchone()
            if row:
                self._connection.execute(
                    "UPDATE credentials SET credential_type = ?, purpose = ?, secret_ref = ?, description = ?, updated_at_ms = ? WHERE id = ?",
                    (credential_type, purpose, ref, description, now, id),
                )
            else:
                self._connection.execute(
                    "INSERT INTO credentials(id, credential_type, purpose, secret_ref, description, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (id, credential_type, purpose, ref, description, now, now),
                )
            updated = self._connection.execute("SELECT * FROM credentials WHERE id = ?", (id,)).fetchone()
            return self._credential_from_row(updated)

    def delete_credential(self, id: str) -> bool:
        with self._lock, self._connection:
            row = self._connection.execute("SELECT * FROM credentials WHERE id = ?", (id,)).fetchone()
            if not row:
                return False
            ref = row["secret_ref"]
            if ref:
                self.secrets.delete(ref)
            self._connection.execute("DELETE FROM credentials WHERE id = ?", (id,))
            return True

    def resolve_credential(
        self,
        *,
        session_id: str,
        credential_id: str,
        purpose: str = "",
        turn_id: str = "",
        runtime_generation: int = 0,
        owner: str = "",
        lease_token: str = "",
        principal: str = "electron-main",
    ) -> dict[str, Any]:
        failure = None
        result = None
        with self._lock, self._connection:
            is_mcp = principal.startswith("mcp:")
            is_plugin = principal.startswith("plugin:")
            if principal not in {"electron-main", "agent-runtime"} and not is_mcp and not is_plugin:
                failure = PermissionError("unauthorized principal")
                if session_id:
                    self._append_event(
                        "audit.credential.resolved",
                        session_id,
                        {
                            "principal": principal,
                            "sessionId": session_id,
                            "credentialId": credential_id,
                            "purpose": purpose or "",
                            "decision": "denied",
                            "secretLength": 0,
                            "secretHash": "",
                            "reason": "unauthorized_principal",
                        },
                    )
            else:
                try:
                    if session_id:
                        self.get_session(session_id)
                    if turn_id:
                        self._turn_for_lease(
                            turn_id=turn_id,
                            session_id=session_id,
                            task_id="",
                            runtime_generation=runtime_generation,
                            owner=owner,
                            lease_token=lease_token,
                        )
                    row = self._connection.execute("SELECT * FROM credentials WHERE id = ?", (credential_id,)).fetchone()
                    if not row:
                        failure = KeyError("credential not found")
                        if session_id:
                            self._append_event(
                                "audit.credential.resolved",
                                session_id,
                                {
                                    "principal": principal,
                                    "sessionId": session_id,
                                    "credentialId": credential_id,
                                    "purpose": purpose or "",
                                    "decision": "denied",
                                    "secretLength": 0,
                                    "secretHash": "",
                                    "reason": "credential_not_found",
                                },
                            )
                    else:
                        cred = dict(row)
                        cred_type = cred.get("credential_type") or "user"
                        if is_mcp and cred_type != "mcp":
                            failure = PermissionError("unauthorized principal for user credential")
                            if session_id:
                                self._append_event(
                                    "audit.credential.resolved",
                                    session_id,
                                    {
                                        "principal": principal,
                                        "sessionId": session_id,
                                        "credentialId": credential_id,
                                        "credentialType": cred_type,
                                        "purpose": purpose or cred.get("purpose", ""),
                                        "decision": "denied",
                                        "secretLength": 0,
                                        "secretHash": "",
                                        "reason": "unauthorized_principal_for_user_credential",
                                    },
                                )
                        elif is_plugin and cred_type != "plugin":
                            failure = PermissionError("unauthorized principal for user credential")
                            if session_id:
                                self._append_event(
                                    "audit.credential.resolved",
                                    session_id,
                                    {
                                        "principal": principal,
                                        "sessionId": session_id,
                                        "credentialId": credential_id,
                                        "credentialType": cred_type,
                                        "purpose": purpose or cred.get("purpose", ""),
                                        "decision": "denied",
                                        "secretLength": 0,
                                        "secretHash": "",
                                        "reason": "unauthorized_principal_for_user_credential",
                                    },
                                )
                        elif session_id and not self.has_capability(session_id, f"credentials.{cred_type}", f"credentials.{cred_type}"):
                            required_cap = f"credentials.{cred_type}" 
                            failure = PermissionError(f"capability {required_cap} not granted")
                            self._append_event(
                                "audit.credential.resolved",
                                session_id,
                                {
                                    "principal": principal,
                                    "sessionId": session_id,
                                    "credentialId": credential_id,
                                    "credentialType": cred_type,
                                    "purpose": purpose or cred.get("purpose", ""),
                                    "decision": "denied",
                                    "secretLength": 0,
                                    "secretHash": "",
                                    "reason": f"missing_capability_{required_cap}",
                                },
                            )
                        else:
                            secret_ref = cred.get("secret_ref") or ""
                            secret_value = self.secrets.get(secret_ref)
                            if not secret_value:
                                failure = ValueError("CREDENTIAL_SECRET_MISSING")
                                if session_id:
                                    self._append_event(
                                        "audit.credential.resolved",
                                        session_id,
                                        {
                                            "principal": principal,
                                            "sessionId": session_id,
                                            "credentialId": credential_id,
                                            "credentialType": cred_type,
                                            "purpose": purpose or cred.get("purpose", ""),
                                            "decision": "denied",
                                            "secretLength": 0,
                                            "secretHash": "",
                                            "reason": "secret_missing",
                                        },
                                    )
                            else:
                                secret_hash = hashlib.sha256(secret_value.encode("utf-8")).hexdigest()
                                if session_id:
                                    self._append_event(
                                        "audit.credential.resolved",
                                        session_id,
                                        {
                                            "principal": principal,
                                            "sessionId": session_id,
                                            "credentialId": credential_id,
                                            "credentialType": cred_type,
                                            "purpose": purpose or cred.get("purpose", ""),
                                            "decision": "allowed",
                                            "secretLength": len(secret_value),
                                            "secretHash": secret_hash,
                                        },
                                    )
                                result = {
                                    "credential_id": credential_id,
                                    "credential_type": cred_type,
                                    "purpose": purpose or cred.get("purpose", ""),
                                    "secret_value": secret_value,
                                }
                except Exception as err:
                    if failure is None:
                        failure = err
        if failure is not None:
            raise failure
        return result

    def execute_network_request(
        self,
        session_id: str,
        url: str,
        method: str = "GET",
        headers: dict[str, str] | None = None,
        body: str = "",
        redirect_policy: str = "follow",
        credential_id: str = "",
        credential_purpose: str = "",
        allowed_destinations: list[str] | None = None,
        timeout_ms: int = 15000,
        idempotency_key: str = "",
        *,
        turn_id: str = "",
        task_id: str = "",
        runtime_generation: int = 0,
        owner: str = "",
        lease_token: str = "",
        principal: str = "electron-main",
        cancelled: Callable[[], bool] = lambda: False,
    ) -> dict[str, Any]:
        is_mcp = principal.startswith("mcp:")
        if principal not in {"electron-main", "agent-runtime"} and not is_mcp:
            raise PermissionError("unauthorized principal")
        session = self.get_session(session_id)
        if turn_id:
            self._turn_for_lease(
                turn_id=turn_id,
                session_id=session_id,
                task_id=task_id,
                runtime_generation=runtime_generation,
                owner=owner,
                lease_token=lease_token,
            )
        cred_ref = ""
        cred_purpose = ""
        req_headers = dict(headers or {})
        try:
            if not self.has_capability(session_id, "network.outbound", "network.outbound"):
                raise PermissionError("capability network.outbound not granted")
            if credential_id:
                resolved = self.resolve_credential(
                    session_id=session_id,
                    credential_id=credential_id,
                    purpose=credential_purpose,
                    turn_id=turn_id,
                    runtime_generation=runtime_generation,
                    owner=owner,
                    lease_token=lease_token,
                    principal=principal,
                )
                if not any(k.lower() == "authorization" for k in req_headers):
                    req_headers["Authorization"] = f"Bearer {resolved['secret_value']}"
                cred_ref = secret_ref_for_credential(resolved["credential_type"], credential_id, credential_purpose or resolved.get("purpose", ""))
                cred_purpose = credential_purpose or resolved.get("purpose", "")

            parsed = urllib.parse.urlsplit(url)
            if parsed.scheme not in {"http", "https"}:
                raise ValueError("only http(s) URLs allowed")
            host = (parsed.hostname or "").lower()
            cloud_metadata_hosts = {
                "169.254.169.254", "metadata.google.internal", "metadata",
                "instance-data", "100.100.100.200", "fd00:ec2::254",
            }
            if host in cloud_metadata_hosts:
                raise PermissionError("egress to cloud metadata host is disallowed")

            def is_allowed_dest(h: str, port: int | None, patterns: list[str]) -> bool:
                for pat in patterns:
                    p = pat.strip().lower()
                    if p.startswith("*."):
                        s = p[2:]
                        if h == s or h.endswith("." + s):
                            return True
                    elif ":" in p:
                        hp = f"{h}:{port}" if port else h
                        if hp == p:
                            return True
                    else:
                        if h == p:
                            return True
                return False

            if allowed_destinations is not None and len(allowed_destinations) > 0:
                if not is_allowed_dest(host, parsed.port, allowed_destinations):
                    raise PermissionError(f"destination {host} not allowed by network policy")

            if idempotency_key:
                req_data = f"{session_id}:{url}:{method}:{body}:{credential_id}:{idempotency_key}"
                request_hash = hashlib.sha256(req_data.encode("utf-8")).hexdigest()
                with self._lock:
                    prev = self._command_result(idempotency_key, request_hash)
                    if prev is not None:
                        return prev

            current_url = url
            current_headers = dict(req_headers)
            timeout_sec = max(0.1, timeout_ms / 1000.0)
            hop = 0
            while True:
                if cancelled():
                    raise InterruptedError("network request cancelled")
                p = urllib.parse.urlsplit(current_url)
                is_https = p.scheme == "https"
                port = p.port or (443 if is_https else 80)
                path = p.path or "/"
                if p.query:
                    path = f"{path}?{p.query}"
                conn_class = http.client.HTTPSConnection if is_https else http.client.HTTPConnection
                conn = conn_class(p.hostname, port, timeout=timeout_sec)
                try:
                    body_bytes = body.encode("utf-8") if isinstance(body, str) else (body or None)
                    conn.request(method.upper(), path, body=body_bytes, headers=current_headers)
                    resp = conn.getresponse()
                    status = resp.status
                    resp_headers = {k: v for k, v in resp.getheaders()}
                    body_data = resp.read()
                    body_text = body_data.decode("utf-8", errors="replace")
                except socket.timeout:
                    raise TimeoutError("network request timed out")
                except OSError as e:
                    raise OSError(f"network connection failed: {e}")
                finally:
                    conn.close()

                is_redirect = 300 <= status <= 399
                location = resp_headers.get("Location") or resp_headers.get("location")

                if is_redirect and redirect_policy == "error":
                    raise ValueError("REDIRECT_DISALLOWED: net.fetch redirect policy refused a 3xx response")

                if is_redirect and redirect_policy == "follow" and location:
                    if hop >= 5:
                        raise ValueError("TOO_MANY_REDIRECTS: too many redirects")
                    new_url = urllib.parse.urljoin(current_url, location)
                    new_p = urllib.parse.urlsplit(new_url)
                    new_host = (new_p.hostname or "").lower()
                    if new_host in cloud_metadata_hosts:
                        raise PermissionError("egress to cloud metadata host is disallowed")
                    if allowed_destinations and not is_allowed_dest(new_host, new_p.port, allowed_destinations):
                        raise PermissionError(f"redirect to unauthorized destination {new_host} refused")
                    if new_p.netloc != p.netloc:
                        current_headers.pop("Authorization", None)
                        current_headers.pop("authorization", None)
                    current_url = new_url
                    hop += 1
                    continue
                break

            with self._lock, self._connection:
                self._append_event(
                    "audit.network.request",
                    session_id,
                    {
                        "principal": principal,
                        "sessionId": session_id,
                        "turnId": turn_id or "",
                        "url": url,
                        "method": method.upper(),
                        "status": status,
                        "decision": "allowed",
                        "credentialRef": cred_ref,
                        "credentialPurpose": cred_purpose,
                        "redirectCount": hop,
                        "bytes": len(body_data),
                    },
                )
                result = {
                    "status": status,
                    "headers": resp_headers,
                    "body": body_text,
                    "final_url": current_url,
                    "redirect_count": hop,
                    "truncated": False,
                    "result_hash": hashlib.sha256(body_data).hexdigest(),
                    "error_code": "",
                }
                if idempotency_key:
                    self._connection.execute(
                        "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES ('', ?, ?, ?)",
                        (idempotency_key, request_hash, json.dumps(result, sort_keys=True)),
                    )
                return result
        except Exception as error:
            if not isinstance(error, (InterruptedError,)):
                with self._lock, self._connection:
                    self._append_event(
                        "audit.network.request",
                        session_id,
                        {
                            "principal": principal,
                            "sessionId": session_id,
                            "turnId": turn_id or "",
                            "url": url,
                            "method": method.upper(),
                            "status": 0,
                            "decision": "denied",
                            "credentialRef": cred_ref,
                            "credentialPurpose": cred_purpose,
                            "redirectCount": hop if "hop" in locals() else 0,
                            "bytes": 0,
                            "reason": str(error),
                        },
                    )
            raise

    def admit_browser_action(
        self,
        session_id: str,
        action: str,
        url: str = "",
        path: str = "",
        *,
        turn_id: str = "",
        task_id: str = "",
        runtime_generation: int = 0,
        owner: str = "",
        lease_token: str = "",
        principal: str = "electron-main",
        idempotency_key: str = "",
        tool_call_id: str = "",
        target_details_json: str = "",
        cancelled: Callable[[], bool] = lambda: False,
    ) -> dict[str, Any]:
        if principal not in {"electron-main", "agent-runtime"}:
            raise PermissionError("unauthorized principal")
        session = self.get_session(session_id)
        if turn_id:
            self._turn_for_lease(
                turn_id=turn_id,
                session_id=session_id,
                task_id=task_id,
                runtime_generation=runtime_generation,
                owner=owner,
                lease_token=lease_token,
            )

        act = action.strip()
        if act not in {"navigate", "snapshot", "screenshot", "click", "fill", "evaluate", "console", "cdp"}:
            raise ValueError(f"unsupported browser action: {action}")

        if act == "navigate":
            req_cap_class = "browser.open"
            allowed_caps = {("browser.open", "browser.open"), ("open", "browser.open"), ("browser", "browser.open")}
        elif act in {"snapshot", "screenshot", "console", "evaluate"}:
            req_cap_class = "browser.inspect"
            allowed_caps = {
                ("browser.inspect", "browser.inspect"), ("inspect", "browser.inspect"),
                ("browser.control", "browser.control"), ("control", "browser.control"),
            }
        else:
            req_cap_class = "browser.control"
            allowed_caps = {("browser.control", "browser.control"), ("control", "browser.control")}

        has_cap = False
        with self._lock:
            for cap_name, cap_cls in allowed_caps:
                row = self._connection.execute(
                    "SELECT 1 FROM capability_grants WHERE session_id = ? AND capability = ? AND capability_class = ? AND revoked = 0 LIMIT 1",
                    (session_id, cap_name, cap_cls),
                ).fetchone()
                if row is not None:
                    has_cap = True
                    break

        raw_url = url.strip()
        raw_path = path.strip()
        target_summary = (raw_url or raw_path) if act == "navigate" else act
        failure = None

        if not has_cap:
            failure = PermissionError(f"capability {req_cap_class} not granted")
        elif act == "navigate":
            if not raw_url and not raw_path:
                failure = ValueError("navigate requires url or path")
            elif raw_url:
                parsed = urllib.parse.urlsplit(raw_url)
                if parsed.scheme not in {"http", "https", "file"}:
                    failure = ValueError(f"disallowed URL scheme: {parsed.scheme}")
                elif parsed.scheme in {"http", "https"}:
                    host = (parsed.hostname or "").lower()
                    cloud_metadata_hosts = {
                        "169.254.169.254", "metadata.google.internal", "metadata",
                        "instance-data", "100.100.100.200", "fd00:ec2::254",
                    }
                    if host in cloud_metadata_hosts:
                        failure = PermissionError("access to cloud metadata host is disallowed")
                    else:
                        target_summary = f"{parsed.scheme}://{parsed.netloc}{parsed.path}"
                elif parsed.scheme == "file":
                    file_path = urllib.request.url2pathname(parsed.path)
                    root = Path(session["project_root"]).resolve()
                    candidate = Path(file_path).resolve()
                    try:
                        candidate.relative_to(root)
                        target_summary = f"file://{candidate}"
                    except ValueError:
                        failure = PermissionError("file target is outside project workspace")
                    if failure is None and candidate.exists():
                        try:
                            candidate.resolve().relative_to(root)
                        except ValueError:
                            failure = PermissionError("file target is outside project workspace")
            elif raw_path:
                root = Path(session["project_root"]).resolve()
                candidate = (root / raw_path).resolve()
                try:
                    candidate.relative_to(root)
                    target_summary = raw_path
                except ValueError:
                    failure = PermissionError("file target is outside project workspace")
                if failure is None and candidate.exists():
                    try:
                        candidate.resolve().relative_to(root)
                    except ValueError:
                        failure = PermissionError("file target is outside project workspace")

        if cancelled():
            raise InterruptedError("BROWSER_ACTION_CANCELLED")

        request_hash = ""
        if idempotency_key:
            req_data = f"{session_id}:{act}:{url}:{path}:{turn_id}:{idempotency_key}"
            request_hash = hashlib.sha256(req_data.encode("utf-8")).hexdigest()
            with self._lock:
                prev = self._command_result(idempotency_key, request_hash)
                if prev is not None:
                    return prev

        with self._lock, self._connection:
            if failure is not None:
                audit = self._audit_payload(
                    session, "denied", "denied", principal=principal,
                ) | {
                    "action": act,
                    "requiredCapability": req_cap_class,
                    "target": target_summary,
                    "toolCallId": tool_call_id,
                    "reason": str(failure),
                }
                self._append_event("audit.browser.denied", session_id, audit)
            else:
                admission_id = self._id("adm_browser")
                audit = self._audit_payload(
                    session, "allowed", "succeeded", principal=principal,
                ) | {
                    "action": act,
                    "requiredCapability": req_cap_class,
                    "target": target_summary,
                    "toolCallId": tool_call_id,
                    "admissionId": admission_id,
                }
                revision = self._append_event("audit.browser.action", session_id, audit)
                result = {
                    "admitted": True,
                    "sessionId": session_id,
                    "action": act,
                    "requiredCapability": req_cap_class,
                    "target": target_summary,
                    "admissionId": admission_id,
                    "eventRevision": revision,
                    "errorCode": "",
                }
                if idempotency_key:
                    self._connection.execute(
                        "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES ('', ?, ?, ?)",
                        (idempotency_key, request_hash, json.dumps(result, sort_keys=True)),
                    )
        if failure is not None:
            raise failure
        return result

    def record_artifact(
        self,
        session_id: str,
        tool_call_id: str,
        data: bytes,
        media_type: str = "image/png",
        principal: str = "electron-main",
    ) -> dict[str, Any]:
        if principal not in {"electron-main", "agent-runtime"}:
            raise PermissionError("unauthorized principal")
        self.get_session(session_id)
        return self._artifacts.put(session_id, tool_call_id, data, media_type=media_type)

    @staticmethod
    def _mcp_server_from_row(row: sqlite3.Row) -> dict[str, Any]:
        data = dict(row)
        for key, default in (
            ("args_json", []),
            ("env_json", {}),
            ("headers_json", {}),
        ):
            raw = data.pop(key, None)
            target_key = key.replace("_json", "")
            if isinstance(raw, str):
                try:
                    data[target_key] = json.loads(raw)
                except Exception:
                    data[target_key] = default
            else:
                data[target_key] = default
        data["enabled"] = bool(data.get("enabled", 1))
        return data

    @staticmethod
    def _is_mcp_server_active(server: dict[str, Any], project_path: str = "") -> bool:
        if not server.get("enabled", True):
            return False
        srv_proj = server.get("project_path") or ""
        if server.get("level") == "project" and srv_proj:
            if not project_path:
                return False
            if not HostStore._path_matches(srv_proj, project_path):
                return False
        scope_raw = server.get("scope_json") or "{}"
        try:
            scope = json.loads(scope_raw) if isinstance(scope_raw, str) else (scope_raw or {})
        except Exception:
            scope = {}
        mode = scope.get("mode", "global")
        if mode == "global":
            return True
        if mode == "projects":
            if not project_path:
                return False
            projects = scope.get("projects") or []
            return any(
                isinstance(p, str) and HostStore._path_matches(p, project_path)
                for p in projects
            )
        return True

    @staticmethod
    def _path_matches(entry: str, target: str) -> bool:
        e = entry.strip().rstrip("/\\").lower()
        t = target.strip().rstrip("/\\").lower()
        if not e or not t:
            return False
        if e == t:
            return True
        prefix = e + "/"
        return t.startswith(prefix)

    def list_mcp_servers(self, project_path: str = "", include_disabled: bool = False) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._connection.execute("SELECT * FROM mcp_servers ORDER BY created_at_ms ASC").fetchall()
            servers = [self._mcp_server_from_row(r) for r in rows]
            if not include_disabled:
                servers = [s for s in servers if s.get("enabled", True)]
            if project_path:
                servers = [s for s in servers if self._is_mcp_server_active(s, project_path)]
            return servers

    def get_mcp_server(self, server_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._connection.execute("SELECT * FROM mcp_servers WHERE id = ?", (server_id,)).fetchone()
            if not row:
                return None
            return self._mcp_server_from_row(row)

    def set_mcp_server(self, server: dict[str, Any]) -> dict[str, Any]:
        server_id = str(server.get("id") or "").strip()
        if not server_id:
            raise ValueError("id must be a non-empty string")
        label = str(server.get("label") or "").strip()
        if not label:
            raise ValueError("label must be a non-empty string")
        transport = str(server.get("transport") or "").strip().lower()
        if transport not in {"stdio", "http"}:
            raise ValueError(f"unsupported transport: {transport}")

        command = str(server.get("command") or "").strip()
        args = server.get("args") or []
        env = server.get("env") or {}
        url = str(server.get("url") or "").strip()
        headers = server.get("headers") or {}

        if transport == "stdio":
            if not command:
                raise ValueError("stdio transport requires non-empty command")
        elif transport == "http":
            if not url:
                raise ValueError("http transport requires non-empty url")
            parsed = urllib.parse.urlsplit(url)
            if parsed.scheme not in {"http", "https"}:
                raise ValueError(f"disallowed URL scheme: {parsed.scheme}")
            if not parsed.hostname:
                raise ValueError("http URL requires host")
            if parsed.username or parsed.password:
                raise ValueError("credentials in URL not allowed")
            cloud_metadata_hosts = {
                "169.254.169.254", "metadata.google.internal", "metadata",
                "instance-data", "100.100.100.200", "fd00:ec2::254",
            }
            if parsed.hostname.lower() in cloud_metadata_hosts:
                raise PermissionError("access to cloud metadata host is disallowed")

        timeout_seconds = int(server.get("timeout_seconds") or 0)
        enabled = 1 if server.get("enabled", True) else 0
        scope_json = str(server.get("scope_json") or "{}")
        description = str(server.get("description") or "")
        level = str(server.get("level") or "global")
        project_path = str(server.get("project_path") or "")
        now = self._clock()

        with self._lock, self._connection:
            existing = self._connection.execute("SELECT created_at_ms FROM mcp_servers WHERE id = ?", (server_id,)).fetchone()
            created_at_ms = existing[0] if existing else now
            self._connection.execute(
                """
                INSERT INTO mcp_servers (
                    id, label, transport, command, args_json, env_json,
                    url, headers_json, timeout_seconds, enabled, scope_json,
                    description, level, project_path, created_at_ms, updated_at_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    label = excluded.label,
                    transport = excluded.transport,
                    command = excluded.command,
                    args_json = excluded.args_json,
                    env_json = excluded.env_json,
                    url = excluded.url,
                    headers_json = excluded.headers_json,
                    timeout_seconds = excluded.timeout_seconds,
                    enabled = excluded.enabled,
                    scope_json = excluded.scope_json,
                    description = excluded.description,
                    level = excluded.level,
                    project_path = excluded.project_path,
                    updated_at_ms = excluded.updated_at_ms
                """,
                (
                    server_id, label, transport, command,
                    json.dumps(args), json.dumps(env),
                    url, json.dumps(headers), timeout_seconds, enabled,
                    scope_json, description, level, project_path,
                    created_at_ms, now,
                ),
            )
            return self.get_mcp_server(server_id)

    def delete_mcp_server(self, server_id: str) -> bool:
        with self._lock, self._connection:
            cursor = self._connection.execute("DELETE FROM mcp_servers WHERE id = ?", (server_id,))
            return cursor.rowcount > 0

    def admit_mcp_tool(
        self,
        session_id: str,
        server_id: str,
        tool_name: str,
        arguments_json: str = "",
        *,
        turn_id: str = "",
        task_id: str = "",
        runtime_generation: int = 0,
        owner: str = "",
        lease_token: str = "",
        principal: str = "electron-main",
        idempotency_key: str = "",
        tool_call_id: str = "",
        cancelled: Callable[[], bool] = lambda: False,
    ) -> dict[str, Any]:
        if principal not in {"electron-main", "agent-runtime"}:
            raise PermissionError("unauthorized principal")
        session = self.get_session(session_id)
        if turn_id:
            self._turn_for_lease(
                turn_id=turn_id,
                session_id=session_id,
                task_id=task_id,
                runtime_generation=runtime_generation,
                owner=owner,
                lease_token=lease_token,
            )

        sid = server_id.strip()
        tname = tool_name.strip()
        if not sid or not tname:
            raise ValueError("server_id and tool_name must be non-empty")

        server = self.get_mcp_server(sid)
        failure: Exception | None = None
        if server is None:
            failure = KeyError(f"mcp server not found: {sid}")
        elif not server.get("enabled", True):
            failure = PermissionError(f"mcp server {sid} is disabled")
        elif not self._is_mcp_server_active(server, session["project_root"]):
            failure = PermissionError(f"mcp server {sid} is not active in project")

        req_cap_class = "mcp.call"
        allowed_caps = {
            ("mcp.call", "mcp.call"),
            ("mcp", "mcp.call"),
            ("mcp", "mcp"),
            ("mcp.call", "tools.mcp"),
            (f"mcp.{sid}", "mcp.call"),
            (f"mcp.{sid}", f"mcp.{sid}"),
        }
        has_cap = False
        with self._lock:
            for cap_name, cap_cls in allowed_caps:
                row = self._connection.execute(
                    "SELECT 1 FROM capability_grants WHERE session_id = ? AND capability = ? AND capability_class = ? AND revoked = 0 LIMIT 1",
                    (session_id, cap_name, cap_cls),
                ).fetchone()
                if row is not None:
                    has_cap = True
                    break

        if failure is None and not has_cap:
            failure = PermissionError(f"capability {req_cap_class} not granted")

        if cancelled():
            raise InterruptedError("MCP_TOOL_CANCELLED")

        server_principal = f"mcp:{sid}"
        request_hash = ""
        if idempotency_key:
            req_data = f"{session_id}:{sid}:{tname}:{arguments_json}:{turn_id}:{idempotency_key}"
            request_hash = hashlib.sha256(req_data.encode("utf-8")).hexdigest()
            with self._lock:
                prev = self._command_result(idempotency_key, request_hash)
                if prev is not None:
                    return prev

        with self._lock, self._connection:
            if failure is not None:
                audit = self._audit_payload(
                    session, "denied", "denied", principal=principal, capability="mcp.call",
                ) | {
                    "serverId": sid,
                    "serverPrincipal": server_principal,
                    "toolName": tname,
                    "toolCallId": tool_call_id,
                    "reason": str(failure),
                }
                self._append_event("audit.mcp.denied", session_id, audit)
            else:
                admission_id = self._id("adm_mcp")
                audit = self._audit_payload(
                    session, "allowed", "succeeded", principal=principal, capability="mcp.call",
                ) | {
                    "serverId": sid,
                    "serverPrincipal": server_principal,
                    "toolName": tname,
                    "toolCallId": tool_call_id,
                    "admissionId": admission_id,
                }
                revision = self._append_event("audit.mcp.call", session_id, audit)
                result = {
                    "admitted": True,
                    "sessionId": session_id,
                    "serverId": sid,
                    "toolName": tname,
                    "requiredCapability": req_cap_class,
                    "serverPrincipal": server_principal,
                    "admissionId": admission_id,
                    "eventRevision": revision,
                    "errorCode": "",
                }
                if idempotency_key:
                    self._connection.execute(
                        "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES ('', ?, ?, ?)",
                        (idempotency_key, request_hash, json.dumps(result, sort_keys=True)),
                    )
        if failure is not None:
            raise failure
        return result

    def admit_plugin_tool(
        self,
        session_id: str,
        plugin_id: str,
        tool_name: str,
        arguments_json: str = "",
        *,
        turn_id: str = "",
        task_id: str = "",
        runtime_generation: int = 0,
        owner: str = "",
        lease_token: str = "",
        principal: str = "agent-runtime",
        idempotency_key: str = "",
        tool_call_id: str = "",
        cancelled: Callable[[], bool] = lambda: False,
    ) -> dict[str, Any]:
        if principal not in {"electron-main", "agent-runtime"}:
            raise PermissionError("unauthorized principal")
        session = self.get_session(session_id)
        if turn_id:
            self._turn_for_lease(
                turn_id=turn_id,
                session_id=session_id,
                task_id=task_id,
                runtime_generation=runtime_generation,
                owner=owner,
                lease_token=lease_token,
            )

        pid = plugin_id.strip()
        tname = tool_name.strip()
        if not pid or not tname:
            raise ValueError("plugin_id and tool_name must be non-empty")

        req_cap_class = "plugin.call"
        allowed_caps = {
            ("plugin.call", "plugin.call"),
            ("plugin", "plugin.call"),
            ("plugin", "plugin"),
            ("plugin.call", "tools.plugin"),
            (f"plugin.{pid}", "plugin.call"),
            (f"plugin.{pid}", f"plugin.{pid}"),
        }
        has_cap = False
        with self._lock:
            for cap_name, cap_cls in allowed_caps:
                row = self._connection.execute(
                    "SELECT 1 FROM capability_grants WHERE session_id = ? AND capability = ? AND capability_class = ? AND revoked = 0 LIMIT 1",
                    (session_id, cap_name, cap_cls),
                ).fetchone()
                if row is not None:
                    has_cap = True
                    break

        failure: Exception | None = None
        if not has_cap:
            failure = PermissionError(f"capability {req_cap_class} not granted")

        if cancelled():
            raise InterruptedError("PLUGIN_TOOL_CANCELLED")

        plugin_principal = f"plugin:{pid}"
        request_hash = ""
        if idempotency_key:
            req_data = f"{session_id}:{pid}:{tname}:{arguments_json}:{turn_id}:{idempotency_key}"
            request_hash = hashlib.sha256(req_data.encode("utf-8")).hexdigest()
            with self._lock:
                prev = self._command_result(idempotency_key, request_hash)
                if prev is not None:
                    return prev

        with self._lock, self._connection:
            if failure is not None:
                audit = self._audit_payload(
                    session, "denied", "denied", principal=principal, capability="plugin.call",
                ) | {
                    "pluginId": pid,
                    "pluginPrincipal": plugin_principal,
                    "toolName": tname,
                    "toolCallId": tool_call_id,
                    "reason": str(failure),
                }
                self._append_event("audit.plugin.denied", session_id, audit)
            else:
                admission_id = self._id("adm_plugin")
                audit = self._audit_payload(
                    session, "allowed", "succeeded", principal=principal, capability="plugin.call",
                ) | {
                    "pluginId": pid,
                    "pluginPrincipal": plugin_principal,
                    "toolName": tname,
                    "toolCallId": tool_call_id,
                    "admissionId": admission_id,
                }
                revision = self._append_event("audit.plugin.call", session_id, audit)
                result = {
                    "admitted": True,
                    "sessionId": session_id,
                    "pluginId": pid,
                    "toolName": tname,
                    "requiredCapability": req_cap_class,
                    "pluginPrincipal": plugin_principal,
                    "admissionId": admission_id,
                    "eventRevision": revision,
                    "errorCode": "",
                }
                if idempotency_key:
                    self._connection.execute(
                        "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES ('', ?, ?, ?)",
                        (idempotency_key, request_hash, json.dumps(result, sort_keys=True)),
                    )
        if failure is not None:
            raise failure
        return result

    def transcript(self, session_id: str) -> list[sqlite3.Row]:
        with self._lock:
            self.get_session(session_id)
            return self._connection.execute(
                """
                SELECT turn_messages.* FROM turn_messages
                JOIN turns ON turns.id = turn_messages.turn_id
                WHERE turns.session_id = ?
                ORDER BY turns.created_at_ms, turns.rowid, turn_messages.sequence
                """,
                (session_id,),
            ).fetchall()

    def active_session_turn(self, session_id: str) -> sqlite3.Row | None:
        with self._lock:
            return self._connection.execute(
                "SELECT id, status FROM turns WHERE session_id = ? "
                "AND status IN ('running', 'cancellation_requested') LIMIT 1",
                (session_id,),
            ).fetchone()

    @contextmanager
    def session_transcript_window(self, session_id: str, before: int | None, around: str, limit: int):
        with self._lock, self._connection:
            self._connection.execute("BEGIN")
            session = self.get_session(session_id)
            source = "FROM turn_messages m JOIN turns t ON t.id = m.turn_id WHERE t.session_id = ?"
            order = "t.created_at_ms, t.rowid, m.sequence"
            count = self._connection.execute(f"SELECT COUNT(*) {source}", (session_id,)).fetchone()[0]
            focus = None
            if around:
                target = self._connection.execute(
                    f"SELECT position, message_json FROM (SELECT ROW_NUMBER() OVER (ORDER BY {order}) - 1 "
                    f"AS position, m.message_json {source}) WHERE json_extract(message_json, '$.id') = ? "
                    "ORDER BY position DESC LIMIT 1",
                    (session_id, around),
                ).fetchone()
                if target is None:
                    yield None
                    return
                pivot = target["position"]
                focus = json.loads(target["message_json"])
                start = max(0, pivot - limit // 2)
                end = min(count, start + limit)
            else:
                end = min(count, before) if before is not None else count
                start = max(0, end - limit)
                pivot = end

            reverse = "t.created_at_ms DESC, t.rowid DESC, m.sequence DESC"
            left = self._connection.execute(
                f"SELECT m.message_json {source} ORDER BY {reverse} LIMIT ? OFFSET ?",
                (session_id, pivot - start, count - pivot),
            )
            right = self._connection.execute(
                f"SELECT m.message_json {source} ORDER BY {order} LIMIT ? OFFSET ?",
                (session_id, end - pivot - 1, pivot + 1),
            ) if focus is not None else ()
            parent = None
            if focus and focus.get("parentToolCallId"):
                row = self._connection.execute(
                    f"SELECT m.message_json {source} AND json_extract(m.message_json, '$.toolCallId') = ? "
                    "AND json_extract(m.message_json, '$.role') = 'tool' "
                    f"ORDER BY {reverse} LIMIT 1",
                    (session_id, focus["parentToolCallId"]),
                ).fetchone()
                if row is not None:
                    parent = json.loads(row["message_json"])
            yield session, count, pivot, focus, left, right, parent

    def append_compaction(self, session_id: str, compaction: dict[str, Any]) -> dict[str, Any]:
        compaction_id = str(compaction.get("id") or "").strip()
        summary = str(compaction.get("summary") or "").strip()
        through_msg_id = str(compaction.get("throughMessageId") or compaction.get("through_message_id") or "").strip()
        tokens_before = compaction.get("tokensBefore") if compaction.get("tokensBefore") is not None else compaction.get("tokens_before")
        if not compaction_id or not summary or not through_msg_id or tokens_before is None or int(tokens_before) < 0:
            raise ValueError("invalid compaction record")
        tokens_before = int(tokens_before)
        first_kept = compaction.get("firstKeptMessageId") or compaction.get("first_kept_message_id")
        first_kept_str = str(first_kept).strip() if first_kept else None
        usage = compaction.get("usage")
        retained_tail = compaction.get("retainedTail") or compaction.get("retained_tail")
        details = compaction.get("details")
        provider_id = compaction.get("providerId") or compaction.get("provider_id")
        model_id = compaction.get("modelId") or compaction.get("model_id")
        now_ms = self._clock()
        created_at_ms = now_ms
        created_at_val = compaction.get("createdAt") or compaction.get("created_at")
        if isinstance(created_at_val, str) and created_at_val.strip():
            try:
                dt = datetime.fromisoformat(created_at_val.replace("Z", "+00:00"))
                created_at_ms = int(dt.timestamp() * 1000)
            except Exception:
                created_at_ms = now_ms
        elif isinstance(compaction.get("createdAtMs"), int):
            created_at_ms = compaction["createdAtMs"]

        with self._lock, self._connection:
            self.get_session(session_id)
            seq_row = self._connection.execute(
                "SELECT COALESCE(MAX(sequence), 0) + 1 FROM session_compactions WHERE session_id = ?",
                (session_id,),
            ).fetchone()
            seq = seq_row[0] if seq_row else 1
            self._connection.execute(
                """
                INSERT INTO session_compactions (
                    id, session_id, summary, first_kept_message_id, through_message_id,
                    tokens_before, usage_json, retained_tail_json, details_json,
                    provider_id, model_id, created_at_ms, sequence
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    compaction_id,
                    session_id,
                    summary,
                    first_kept_str,
                    through_msg_id,
                    tokens_before,
                    self._json(usage) if usage is not None else None,
                    self._json(retained_tail) if retained_tail is not None else None,
                    self._json(details) if details is not None else None,
                    str(provider_id) if provider_id else None,
                    str(model_id) if model_id else None,
                    created_at_ms,
                    seq,
                ),
            )
            created_iso = datetime.fromtimestamp(created_at_ms / 1000, timezone.utc).isoformat().replace("+00:00", "Z")
            record: dict[str, Any] = {
                "id": compaction_id,
                "sessionId": session_id,
                "summary": summary,
                "throughMessageId": through_msg_id,
                "tokensBefore": tokens_before,
                "createdAt": created_iso,
            }
            if first_kept_str:
                record["firstKeptMessageId"] = first_kept_str
            if usage is not None:
                record["usage"] = usage
            if retained_tail is not None:
                record["retainedTail"] = retained_tail
            if details is not None:
                record["details"] = details
            if provider_id:
                record["providerId"] = str(provider_id)
            if model_id:
                record["modelId"] = str(model_id)
            return record

    def list_compactions(self, session_id: str, *, display: bool = False) -> list[dict[str, Any]]:
        with self._lock:
            self.get_session(session_id)
            columns = (
                "id, session_id, summary, through_message_id, tokens_before, created_at_ms, "
                "first_kept_message_id, NULL AS usage_json, NULL AS retained_tail_json, details_json, "
                "provider_id, model_id" if display else "*"
            )
            rows = self._connection.execute(
                f"""
                SELECT {columns} FROM session_compactions
                WHERE session_id = ?
                ORDER BY sequence ASC
                """,
                (session_id,),
            ).fetchall()
            compactions = []
            for row in rows:
                created_iso = datetime.fromtimestamp(row["created_at_ms"] / 1000, timezone.utc).isoformat().replace("+00:00", "Z")
                record: dict[str, Any] = {
                    "id": row["id"],
                    "sessionId": row["session_id"],
                    "summary": row["summary"],
                    "throughMessageId": row["through_message_id"],
                    "tokensBefore": row["tokens_before"],
                    "createdAt": created_iso,
                }
                if row["first_kept_message_id"]:
                    record["firstKeptMessageId"] = row["first_kept_message_id"]
                if row["usage_json"]:
                    record["usage"] = json.loads(row["usage_json"])
                if row["retained_tail_json"]:
                    record["retainedTail"] = json.loads(row["retained_tail_json"])
                if row["details_json"]:
                    record["details"] = json.loads(row["details_json"])
                if row["provider_id"]:
                    record["providerId"] = row["provider_id"]
                if row["model_id"]:
                    record["modelId"] = row["model_id"]
                compactions.append(record)
            return compactions

    def get_session_detail(
        self, session_id: str, *, exclude_turn_id: str = "", exclude_user_message_id: str = ""
    ) -> dict[str, Any]:
        session = self.get_session(session_id)
        compactions = self.list_compactions(session_id)
        messages = []
        for row in self.transcript(session_id):
            message = json.loads(row["message_json"])
            if (exclude_turn_id and exclude_user_message_id and row["turn_id"] == exclude_turn_id
                    and message.get("role") == "user" and message.get("id") == exclude_user_message_id):
                continue
            messages.append(message)
        return {
            **dict(session),
            "messages": messages,
            "compactions": compactions,
            "compaction": compactions[-1] if compactions else None,
        }

    def worktree_summary(self, session_id: str) -> dict[str, Any] | None:
        with self._lock:
            return self._worktree_for_session(session_id)

    def _task_event(self, row, status: str) -> None:
        self._append_event(
            {"error": "task.failed"}.get(status, "task." + status), row["session_id"],
            {"taskId": row["id"], "turnId": row["turn_id"],
             "parentToolCallId": row["parent_tool_call_id"], "status": status,
             "runtimeGeneration": row["runtime_generation"]},
        )

    def _fence_tasks(self, turn_id: str, status: str, reason: str) -> None:
        rows = self._connection.execute(
            "SELECT * FROM tasks WHERE turn_id = ? AND status IN ('running', 'cancellation_requested')",
            (turn_id,),
        ).fetchall()
        for row in rows:
            self._connection.execute(
                "UPDATE tasks SET status = ?, error_code = ? WHERE id = ?",
                (status, reason, row["id"]),
            )
            self._task_event(row, status)

    def begin_task(self, turn_id: str, session_id: str, task_id: str,
                   parent_tool_call_id: str, runtime_generation: int,
                   owner: str, lease_token: str) -> dict[str, Any]:
        if not all(isinstance(value, str) and 0 < len(value) <= 256
                   for value in (task_id, parent_tool_call_id)):
            raise ValueError("Task identities must contain 1 to 256 characters")
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            parent = self._connection.execute("SELECT * FROM turns WHERE id = ?", (turn_id,)).fetchone()
            self._turn_for_lease(turn_id, session_id, (parent["task_id"] or "") if parent else "",
                                 runtime_generation, owner, lease_token)
            previous = self._connection.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if previous:
                if (previous["turn_id"], previous["session_id"], previous["parent_tool_call_id"]) != (
                    turn_id, session_id, parent_tool_call_id
                ):
                    raise RuntimeError("IDEMPOTENCY_CONFLICT")
                return dict(previous)
            if self._connection.execute(
                "SELECT 1 FROM tasks WHERE turn_id = ? AND status IN ('running', 'cancellation_requested')",
                (turn_id,),
            ).fetchone():
                raise OverflowError("TASK_LIMIT")
            if self._connection.execute(
                "SELECT 1 FROM tasks WHERE turn_id = ? AND parent_tool_call_id = ?",
                (turn_id, parent_tool_call_id),
            ).fetchone():
                raise RuntimeError("IDEMPOTENCY_CONFLICT")
            self._connection.execute(
                "INSERT INTO tasks(id, session_id, turn_id, parent_tool_call_id, runtime_generation, "
                "owner, lease_token, lease_expires_at_ms, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running')",
                (task_id, session_id, turn_id, parent_tool_call_id, runtime_generation,
                 "task:" + task_id, secrets.token_hex(32), parent["lease_expires_at_ms"]),
            )
            row = self._connection.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            self._task_event(row, "started")
            return dict(row)

    def get_task(self, session_id: str, task_id: str) -> dict[str, Any]:
        with self._lock:
            row = self._connection.execute(
                "SELECT * FROM tasks WHERE id = ? AND session_id = ?", (task_id, session_id)
            ).fetchone()
            if row is None:
                raise KeyError("task not found")
            return dict(row)

    def _task_for_lease(self, turn_id: str, session_id: str, task_id: str,
                        runtime_generation: int, owner: str, lease_token: str,
                        *, cancelled: bool = False):
        row = self.get_task(session_id, task_id)
        if row["turn_id"] != turn_id:
            raise PermissionError("TASK_TURN")
        if row["runtime_generation"] != runtime_generation:
            raise PermissionError("RUNTIME_GENERATION")
        if row["owner"] != owner or row["lease_token"] != lease_token:
            raise PermissionError("TASK_LEASE")
        parent = self._connection.execute("SELECT * FROM turns WHERE id = ?", (turn_id,)).fetchone()
        if row["status"] == "cancellation_requested" and parent["status"] == "cancellation_requested" and cancelled:
            return row
        if row["status"] != "running" or parent["status"] != "running":
            raise PermissionError("TASK_" + row["status"].upper())
        if self._clock() >= min(row["lease_expires_at_ms"], parent["lease_expires_at_ms"]):
            self._fence_tasks(turn_id, "interrupted", "lease_expired")
            self._connection.commit()
            raise PermissionError("LEASE_EXPIRED")
        return row

    def renew_task_lease(self, turn_id: str, session_id: str, task_id: str,
                         runtime_generation: int, owner: str, lease_token: str) -> dict[str, Any]:
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            self._task_for_lease(turn_id, session_id, task_id, runtime_generation, owner, lease_token)
            parent = self._connection.execute("SELECT * FROM turns WHERE id = ?", (turn_id,)).fetchone()
            self._connection.execute(
                "UPDATE tasks SET lease_token = ?, lease_expires_at_ms = ? WHERE id = ?",
                (secrets.token_hex(32), min(self._clock() + self._lease_duration_ms,
                                          parent["lease_expires_at_ms"]), task_id),
            )
            return self.get_task(session_id, task_id)

    def commit_task_result(self, turn_id: str, session_id: str, task_id: str,
                           runtime_generation: int, owner: str, lease_token: str,
                           status: str, report: str, error_code: str = "") -> dict[str, Any]:
        if status not in {"completed", "error", "cancelled"}:
            raise ValueError("invalid Task terminal status")
        if len(report) > 12000 or len(error_code) > 256:
            raise ValueError("Task result exceeds its bound")
        digest = hashlib.sha256(self._json([status, report, error_code]).encode()).hexdigest()
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            row = self.get_task(session_id, task_id)
            if (row["turn_id"], row["runtime_generation"], row["owner"], row["lease_token"]) != (
                turn_id, runtime_generation, owner, lease_token
            ):
                raise PermissionError("TASK_LEASE")
            if row["proposal_hash"] == digest:
                return row
            self._task_for_lease(turn_id, session_id, task_id, runtime_generation, owner,
                                 lease_token, cancelled=status == "cancelled")
            self._connection.execute(
                "UPDATE tasks SET status = ?, report = ?, error_code = ?, proposal_hash = ? WHERE id = ?",
                (status, report, error_code, digest, task_id),
            )
            self._task_event(row, status)
            return self.get_task(session_id, task_id)

    def _recover_running_turns(self) -> None:
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            rows = self._connection.execute(
                "SELECT * FROM turns WHERE status IN ('running', 'cancellation_requested') "
                "ORDER BY created_at_ms"
            ).fetchall()
            for row in rows:
                self._interrupt_turn(row, "host_restart")

    def _interrupt_turn(self, row: sqlite3.Row, reason: str) -> None:
        if row["status"] not in ACTIVE_TURN_STATUSES:
            return
        now = self._clock()
        self._connection.execute(
            "UPDATE turns SET status = 'interrupted', error_code = ?, updated_at_ms = ? WHERE id = ?",
            (reason, now, row["id"]),
        )
        self._fence_tasks(row["id"], "interrupted", reason)
        payload = {
            "turnId": row["id"],
            "status": "interrupted",
            "reason": reason,
            "runtimeGeneration": row["runtime_generation"],
        }
        if row["task_id"]:
            payload["taskId"] = row["task_id"]
        self._append_event("turn.interrupted", row["session_id"], payload)

    def _turn_admission(self, row: sqlite3.Row, *, found: bool = True) -> dict[str, Any]:
        queue_position = 0
        if row["status"] == "queued":
            queue_position = int(self._connection.execute(
                "SELECT COUNT(*) FROM turns WHERE session_id = ? AND status = 'queued' "
                "AND (created_at_ms < ? OR (created_at_ms = ? AND id <= ?))",
                (row["session_id"], row["created_at_ms"], row["created_at_ms"], row["id"]),
            ).fetchone()[0])
        return {
            "found": found,
            "id": row["id"],
            "session_id": row["session_id"],
            "task_id": row["task_id"] or "",
            "runtime_generation": row["runtime_generation"],
            "owner": row["owner"],
            "lease_token": row["lease_token"] if row["status"] == "running" else "",
            "lease_expires_at_ms": row["lease_expires_at_ms"] if row["status"] == "running" else 0,
            "status": row["status"],
            "queue_position": queue_position,
        }

    @staticmethod
    def _empty_admission() -> dict[str, Any]:
        return {
            "found": False,
            "id": "",
            "session_id": "",
            "task_id": "",
            "runtime_generation": 0,
            "owner": "",
            "lease_token": "",
            "lease_expires_at_ms": 0,
            "status": "idle",
            "queue_position": 0,
        }

    def _turn_for_lease(
        self,
        turn_id: str,
        session_id: str,
        task_id: str,
        runtime_generation: int,
        owner: str,
        lease_token: str,
        *,
        allow_cancellation: bool = False,
    ) -> sqlite3.Row:
        row = self._connection.execute(
            "SELECT * FROM turns WHERE id = ? AND session_id = ?",
            (turn_id, session_id),
        ).fetchone()
        if row is None:
            raise KeyError("turn not found")
        if row["task_id"] or task_id:
            if row["task_id"] != task_id:
                raise PermissionError("TURN_TASK")
        if row["status"] == "interrupted":
            raise PermissionError("TURN_INTERRUPTED")
        if row["status"] == "cancellation_requested" and not allow_cancellation:
            raise PermissionError("TURN_CANCELLED")
        if row["status"] not in {"running", "cancellation_requested"}:
            raise PermissionError("TURN_TERMINAL")
        if row["runtime_generation"] != runtime_generation:
            raise PermissionError("RUNTIME_GENERATION")
        if row["owner"] != owner:
            raise PermissionError("TURN_OWNER")
        if row["lease_token"] != lease_token:
            raise PermissionError("TURN_LEASE")
        if self._clock() >= row["lease_expires_at_ms"] and not allow_cancellation:
            self._interrupt_turn(row, "lease_expired")
            # Preserve the terminal fence even though the caller receives an RPC error.
            self._connection.commit()
            raise PermissionError("LEASE_EXPIRED")
        return row

    def _renew_turn_lease(
        self,
        turn_id: str,
        session_id: str,
        task_id: str,
        runtime_generation: int,
        owner: str,
        lease_token: str,
        event_type: str,
    ) -> dict[str, Any]:
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            row = self._turn_for_lease(
                turn_id, session_id, task_id, runtime_generation, owner, lease_token
            )
            next_token = secrets.token_hex(32)
            now = self._clock()
            expires = now + self._lease_duration_ms
            self._connection.execute(
                "UPDATE turns SET lease_token = ?, lease_expires_at_ms = ?, updated_at_ms = ? WHERE id = ?",
                (next_token, expires, now, turn_id),
            )
            self._append_event(
                event_type,
                session_id,
                {
                    "turnId": turn_id,
                    "runtimeGeneration": runtime_generation,
                    **({"taskId": task_id} if task_id else {}),
                },
            )
            return dict(self._connection.execute("SELECT * FROM turns WHERE id = ?", (turn_id,)).fetchone())

    def renew_turn_lease(
        self,
        turn_id: str,
        session_id: str,
        task_id: str,
        runtime_generation: int,
        owner: str,
        lease_token: str,
    ) -> dict[str, Any]:
        return self._renew_turn_lease(
            turn_id, session_id, task_id, runtime_generation, owner, lease_token,
            "turn.lease_renewed",
        )

    def reconnect_turn(
        self,
        turn_id: str,
        session_id: str,
        task_id: str,
        runtime_generation: int,
        owner: str,
        lease_token: str,
    ) -> dict[str, Any]:
        return self._renew_turn_lease(
            turn_id, session_id, task_id, runtime_generation, owner, lease_token,
            "turn.reconnected",
        )

    def begin_turn(
        self,
        session_id: str,
        *,
        runtime_generation: int,
        owner: str,
        task_id: str = "",
        idempotency_key: str = "",
        user_message: dict[str, Any] | None = None,
        session_message_id: str = "",
    ) -> dict[str, Any]:
        if not session_id or len(session_id) > 256:
            raise ValueError("session_id must contain 1 to 256 characters")
        if type(runtime_generation) is not int or runtime_generation <= 0:
            raise ValueError("runtime_generation must be a positive integer")
        if not owner or len(owner) > 256:
            raise ValueError("owner must contain 1 to 256 characters")
        if len(task_id) > 256:
            raise ValueError("task_id must not exceed 256 characters")
        if user_message is not None:
            self._validate_turn_message(user_message)
            content = user_message.get("content")
            created_at = user_message.get("createdAt")
            if (task_id or user_message["role"] != "user" or user_message.get("status") != "complete"
                    or len(user_message["id"]) > 256 or not user_message["id"].strip()
                    or not isinstance(content, str) or not content.strip()
                    or not isinstance(created_at, str) or len(created_at) > 40):
                raise ValueError("invalid admitted user message")
            if datetime.fromisoformat(created_at.replace("Z", "+00:00")).tzinfo is None:
                raise ValueError("admitted user message timestamp requires a timezone")
        if session_message_id and (user_message is None or len(session_message_id) > 256):
            raise ValueError("invalid collaboration prompt")
        request_hash = self._command_request_hash(
            idempotency_key,
            {
                "operation": "BeginTurn",
                "sessionId": session_id,
                "runtimeGeneration": runtime_generation,
                "owner": owner,
                "taskId": task_id,
                **({"userMessage": user_message} if user_message is not None else {}),
                **({"sessionMessageId": session_message_id} if session_message_id else {}),
            },
        )
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            self.get_session(session_id)
            previous = self._command_result(idempotency_key, request_hash)
            if previous is not None:
                return previous
            running = self._connection.execute(
                "SELECT * FROM turns WHERE session_id = ? AND status IN ('running', 'cancellation_requested') LIMIT 1",
                (session_id,),
            ).fetchone()
            if running is not None:
                if self._clock() >= running["lease_expires_at_ms"]:
                    self._interrupt_turn(running, "lease_expired")
                elif running["runtime_generation"] != runtime_generation:
                    self._interrupt_turn(running, "runtime_replaced")
                else:
                    raise RuntimeError("TURN_BUSY")
            queued = self._connection.execute(
                "SELECT 1 FROM turns WHERE session_id = ? AND status = 'queued' LIMIT 1",
                (session_id,),
            ).fetchone()
            if queued is not None:
                raise RuntimeError("TURN_QUEUE_PENDING")
            if user_message is not None and self._connection.execute(
                """SELECT 1 FROM turn_messages m JOIN turns t ON t.id = m.turn_id
                   WHERE t.session_id = ? AND json_extract(m.message_json, '$.id') = ? LIMIT 1""",
                (session_id, user_message["id"]),
            ).fetchone():
                raise RuntimeError("IDEMPOTENCY_CONFLICT")
            now = self._next_turn_created_at(session_id)
            turn_id = self._id("turn")
            lease_token = secrets.token_hex(32)
            self._connection.execute(
                """
                INSERT INTO turns(
                    id, session_id, task_id, runtime_generation, owner, lease_token,
                    lease_expires_at_ms, status, created_at_ms, updated_at_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)
                """,
                (
                    turn_id, session_id, task_id or None, runtime_generation, owner, lease_token,
                    now + self._lease_duration_ms, now, now,
                ),
            )
            if user_message is not None:
                self._upsert_turn_message(turn_id, user_message)
            if session_message_id:
                self._collaboration_bind_locked(session_message_id, turn_id)
            self._append_event(
                "turn.started",
                session_id,
                {
                    "turnId": turn_id,
                    "runtimeGeneration": runtime_generation,
                    **({"taskId": task_id} if task_id else {}),
                },
            )
            result = self._turn_admission(self._connection.execute(
                "SELECT * FROM turns WHERE id = ?", (turn_id,)
            ).fetchone())
            if idempotency_key:
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) "
                    "VALUES ('', ?, ?, ?)",
                    (idempotency_key, request_hash, self._json(result)),
                )
            return result

    @staticmethod
    def _validate_turn_message(message: object) -> dict[str, Any]:
        if not isinstance(message, dict):
            raise ValueError("turn messages must be JSON objects")
        role = message.get("role")
        if role not in {"user", "assistant", "system", "tool"}:
            raise ValueError("turn messages have an unsupported role")
        if not isinstance(message.get("id"), str) or not message["id"]:
            raise ValueError("turn messages require an id")
        if role == "tool":
            if not isinstance(message.get("toolCallId"), str) or not message["toolCallId"]:
                raise ValueError("tool messages require a toolCallId")
            if not isinstance(message.get("toolName"), str) or not message["toolName"]:
                raise ValueError("tool messages require a toolName")
        elif "toolCallId" in message or "toolName" in message or "tool_calls" in message:
            raise ValueError("tool call fields require a tool message")
        return message

    def _message_row(self, session_id: str, message_id: str) -> sqlite3.Row | None:
        rows = self._connection.execute(
            """SELECT tm.* FROM turn_messages tm
               JOIN turns t ON t.id = tm.turn_id
               WHERE t.session_id = ? ORDER BY t.created_at_ms, t.rowid, tm.sequence""",
            (session_id,),
        ).fetchall()
        for row in rows:
            try:
                if json.loads(row["message_json"]).get("id") == message_id:
                    return row
            except (TypeError, ValueError, json.JSONDecodeError):
                continue
        return None

    def _upsert_turn_message(self, turn_id: str, message: dict[str, Any]) -> bool:
        encoded = self._json(message)
        existing = self._connection.execute(
            "SELECT turn_id, sequence, message_json FROM turn_messages WHERE turn_id = ?",
            (turn_id,),
        ).fetchall()
        message_id = message["id"]
        for row in existing:
            try:
                previous = json.loads(row["message_json"])
            except (TypeError, ValueError, json.JSONDecodeError):
                continue
            if previous.get("id") != message_id:
                continue
            if previous.get("status") == "streaming" and message.get("status") != "streaming":
                self._connection.execute(
                    "UPDATE turn_messages SET message_json = ?, search_text = ? WHERE turn_id = ? AND sequence = ?",
                    (encoded, self._search_text(message), turn_id, row["sequence"]),
                )
            return False
        sequence = self._connection.execute(
            "SELECT COALESCE(MAX(sequence), -1) + 1 FROM turn_messages WHERE turn_id = ?",
            (turn_id,),
        ).fetchone()[0]
        self._connection.execute(
            "INSERT INTO turn_messages(turn_id, sequence, message_json, search_text) VALUES (?, ?, ?, ?)",
            (turn_id, sequence, encoded, self._search_text(message)),
        )
        return True

    @staticmethod
    def _raw_search_text(message: dict[str, Any]) -> str:
        content = message.get("content", "")
        if isinstance(content, str):
            return content
        if isinstance(content, list):
            return " ".join(
                part.get("text", "")
                for part in content
                if isinstance(part, dict) and "text" in part
            )
        return ""

    @staticmethod
    def _search_text(message: dict[str, Any]) -> str:
        """Lowercased text a session search matches, kept in step with message_json."""
        return HostStore._raw_search_text(message).lower()

    def _search_match(
        self, message: dict[str, Any], query: str, q_lower: str
    ) -> dict[str, Any] | None:
        text = self._raw_search_text(message)
        pos = text.lower().find(q_lower)
        if pos < 0:
            return None
        budget = 180
        start = max(0, pos - budget // 3)
        end = min(len(text), max(start + budget, pos + len(query)))
        snippet = f"{'…' if start > 0 else ''}{text[start:end]}{'…' if end < len(text) else ''}"
        return {
            "messageId": str(message.get("id", "")),
            "role": message.get("role", ""),
            "createdAt": message.get("createdAt"),
            "snippet": snippet,
        }

    def _clear_inflight_if_message(self, session_id: str, message_id: str) -> None:
        row = self._connection.execute(
            "SELECT value_json FROM kv WHERE ns = 'session_inflight' AND key = ?",
            (session_id,),
        ).fetchone()
        if row is None:
            return
        try:
            checkpoint = json.loads(row["value_json"])
        except (TypeError, ValueError, json.JSONDecodeError):
            return
        if isinstance(checkpoint, dict) and isinstance(checkpoint.get("message"), dict) and checkpoint["message"].get("id") == message_id:
            self._connection.execute(
                "DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?", (session_id,)
            )

    def append_message(
        self, session_id: str, message: dict[str, Any], turn_id: str = ""
    ) -> dict[str, Any]:
        message = self._validate_turn_message(message)
        if not session_id or not message["id"]:
            raise ValueError("session_id and message id are required")
        with self._lock, self._connection:
            self.get_session(session_id)
            resolved_turn_id = turn_id.strip()
            if not resolved_turn_id:
                raise ValueError("turn_id is required for transcript messages")
            turn = self._connection.execute(
                "SELECT id FROM turns WHERE id = ? AND session_id = ?",
                (resolved_turn_id, session_id),
            ).fetchone()
            if turn is None:
                raise KeyError("turn not found")
            existing = self._message_row(session_id, message["id"])
            if existing is not None and existing["turn_id"] != resolved_turn_id:
                return {"ok": True, "duplicate": True}
            inserted = self._upsert_turn_message(resolved_turn_id, message)
            if message["role"] == "assistant" and message.get("status") != "streaming":
                self._clear_inflight_if_message(session_id, message["id"])
            return {"ok": True, "duplicate": not inserted}

    @staticmethod
    def _usage_operations(usage: Any) -> list[dict[str, Any]]:
        if not isinstance(usage, dict):
            return []
        records = usage.get("operations")
        if isinstance(records, list) and records:
            return [record for record in records if isinstance(record, dict)]
        if isinstance(usage.get("operationId"), str) and usage["operationId"]:
            return [{key: value for key, value in usage.items() if key not in {"operations", "aggregation"}}]
        return []

    @classmethod
    def _validate_usage(cls, usage: Any) -> None:
        records = cls._usage_operations(usage)
        if not records:
            raise ValueError("usage requires a physical operation identity")
        token_fields = ("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "totalTokens")
        for record in records:
            if not isinstance(record.get("operationId"), str) or not record["operationId"]:
                raise ValueError("usage operationId required")
            for field in token_fields:
                if field in record and (type(record[field]) is not int or record[field] < 0):
                    raise ValueError("invalid usage token count")

    @classmethod
    def _merge_usage(cls, existing: Any, incoming: Any) -> Any:
        left = cls._usage_operations(existing)
        right = cls._usage_operations(incoming)
        if not left and not right:
            return incoming
        records: list[dict[str, Any]] = []
        for record in [*left, *right]:
            operation_id = record.get("operationId")
            if not isinstance(operation_id, str):
                continue
            previous = next((item for item in records if item.get("operationId") == operation_id), None)
            if previous is None:
                records.append(record)
                continue
            current_total = int(record.get("totalTokens") or 0)
            previous_total = int(previous.get("totalTokens") or 0)
            current_cost = record.get("cost") if isinstance(record.get("cost"), dict) else None
            previous_cost = previous.get("cost") if isinstance(previous.get("cost"), dict) else None
            current_known = isinstance(current_cost, dict) and all(
                isinstance(current_cost.get(key), (int, float)) and math.isfinite(current_cost[key]) and current_cost[key] >= 0
                for key in ("input", "output", "cacheRead", "cacheWrite", "total")
            ) and record.get("costStatus") != "unknown"
            previous_known = isinstance(previous_cost, dict) and all(
                isinstance(previous_cost.get(key), (int, float)) and math.isfinite(previous_cost[key]) and previous_cost[key] >= 0
                for key in ("input", "output", "cacheRead", "cacheWrite", "total")
            ) and previous.get("costStatus") != "unknown"
            if current_total > previous_total or (current_total == previous_total and (not previous_known or (current_known and record.get("costStatus") == "reported"))):
                records[records.index(previous)] = record
        if not records:
            return incoming
        token_fields = ("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "totalTokens")
        merged: dict[str, Any] = {}
        for field in token_fields:
            left_total = sum(int(record.get(field) or 0) for record in left)
            right_total = sum(int(record.get(field) or 0) for record in right)
            existing_total = int(existing.get(field) or 0) if isinstance(existing, dict) else 0
            incoming_total = int(incoming.get(field) or 0) if isinstance(incoming, dict) else 0
            residual = max(existing_total - left_total, incoming_total - right_total, 0)
            total = sum(int(record.get(field) or 0) for record in records) + residual
            if total or field in {"inputTokens", "outputTokens", "totalTokens"} or (isinstance(existing, dict) and field in existing) or (isinstance(incoming, dict) and field in incoming):
                merged[field] = total
        costs = [record.get("cost") for record in records]
        has_legacy = any(
            (isinstance(existing, dict) and int(existing.get(field) or 0) > sum(int(record.get(field) or 0) for record in left))
            or (isinstance(incoming, dict) and int(incoming.get(field) or 0) > sum(int(record.get(field) or 0) for record in right))
            for field in token_fields
        )
        if not has_legacy and all(isinstance(cost, dict) and all(isinstance(cost.get(key), (int, float)) and math.isfinite(cost[key]) and cost[key] >= 0 for key in ("input", "output", "cacheRead", "cacheWrite", "total")) for cost in costs):
            merged["cost"] = {key: sum(float(cost[key]) for cost in costs) for key in ("input", "output", "cacheRead", "cacheWrite", "total")}
            merged["costStatus"] = "reported" if all(record.get("costStatus") == "reported" for record in records) else "estimated"
        else:
            merged["costStatus"] = "unknown"
        merged["aggregation"] = "aggregate"
        merged["operations"] = records
        return merged

    def record_usage(self, session_id: str, turn_id: str, usage: Any) -> bool:
        self._validate_usage(usage)
        with self._lock, self._connection:
            row = self._connection.execute(
                "SELECT usage_json, result_json FROM turns WHERE id = ? AND session_id = ?",
                (turn_id, session_id),
            ).fetchone()
            if row is None:
                return False
            existing = json.loads(row["usage_json"]) if row["usage_json"] else None
            merged = self._merge_usage(existing, usage)
            encoded = self._json(merged)
            self._connection.execute(
                "UPDATE turns SET usage_json = ? WHERE id = ? AND session_id = ?",
                (encoded, turn_id, session_id),
            )
            if row["result_json"]:
                result = json.loads(row["result_json"])
                result["usage"] = merged
                self._connection.execute(
                    "UPDATE turns SET result_json = ? WHERE id = ?", (self._json(result), turn_id)
                )
            return True

    def list_notifications(self, *, unread_only: bool = False, limit: int = 50) -> dict[str, Any]:
        limit = max(1, min(int(limit or 50), 512))
        with self._lock:
            where = "WHERE tn.read_at IS NULL" if unread_only else ""
            rows = self._connection.execute(
                f"""SELECT tn.turn_id, tn.notification_json, tn.read_at, t.session_id,
                           t.status, t.error_code, t.updated_at_ms, s.title
                    FROM turn_notifications tn
                    JOIN turns t ON t.id = tn.turn_id
                    JOIN sessions s ON s.id = t.session_id
                    {where}
                    ORDER BY t.updated_at_ms DESC, tn.turn_id DESC LIMIT ?""",
                (limit,),
            ).fetchall()
            notifications = []
            for row in rows:
                try:
                    raw = json.loads(row["notification_json"])
                except (TypeError, ValueError):
                    raw = {}
                status = str(raw.get("status") or row["status"] or "")
                notifications.append({
                    "id": f"turn:{row['turn_id']}",
                    "kind": "task.failed" if status == "error" else "task.completed",
                    "sessionId": row["session_id"],
                    "sessionTitle": row["title"],
                    "turnId": row["turn_id"],
                    "errorCode": raw.get("errorCode") or row["error_code"],
                    "createdAt": datetime.fromtimestamp(row["updated_at_ms"] / 1000, timezone.utc).isoformat(),
                    "readAt": datetime.fromtimestamp(row["read_at"] / 1000, timezone.utc).isoformat() if row["read_at"] else None,
                })
            unread = self._connection.execute(
                "SELECT COUNT(*) FROM turn_notifications WHERE read_at IS NULL"
            ).fetchone()[0]
            return {"notifications": notifications, "unreadCount": unread}

    def mark_notification_read(self, notification_id: str) -> bool:
        if not notification_id.startswith("turn:"):
            return False
        turn_id = notification_id.removeprefix("turn:")
        with self._lock, self._connection:
            return self._connection.execute(
                "UPDATE turn_notifications SET read_at = COALESCE(read_at, ?) WHERE turn_id = ?",
                (self._now_ms(), turn_id),
            ).rowcount > 0

    def mark_all_notifications_read(self) -> None:
        with self._lock, self._connection:
            self._connection.execute(
                "UPDATE turn_notifications SET read_at = COALESCE(read_at, ?)", (self._now_ms(),)
            )

    def clear_notifications(self) -> None:
        with self._lock, self._connection:
            self._connection.execute("DELETE FROM turn_notifications")

    def save_inflight_message(
        self, session_id: str, turn_id: str, message: dict[str, Any]
    ) -> bool:
        message = self._validate_turn_message(message)
        if message["role"] != "assistant":
            raise ValueError("in-flight checkpoint must be an assistant message")
        if not str(message.get("content") or "").strip() and not str(message.get("thinking") or "").strip():
            return False
        with self._lock, self._connection:
            self.get_session(session_id)
            if turn_id:
                turn = self._connection.execute(
                    "SELECT 1 FROM turns WHERE id = ? AND session_id = ?", (turn_id, session_id)
                ).fetchone()
                if turn is None:
                    raise KeyError("turn not found")
            existing = self._message_row(session_id, message["id"])
            if existing is not None:
                previous = json.loads(existing["message_json"])
                if previous.get("status") != "streaming":
                    self._clear_inflight_if_message(session_id, message["id"])
                    return False
            self.set_setting(
                session_id,
                {"turnId": turn_id, "message": message, "savedAt": self._clock()},
                "session_inflight",
            )
            return True

    def recover_inflight_messages(self, *, session_id: str | None = None) -> int:
        recovered = 0
        with self._lock, self._connection:
            if session_id:
                rows = self._connection.execute(
                    "SELECT key, value_json FROM kv WHERE ns = 'session_inflight' AND key = ?",
                    (session_id,),
                ).fetchall()
            else:
                rows = self._connection.execute(
                    "SELECT key, value_json FROM kv WHERE ns = 'session_inflight'"
                ).fetchall()
            for row in rows:
                session_id = row["key"]
                try:
                    checkpoint = json.loads(row["value_json"])
                    message = self._validate_turn_message(checkpoint["message"])
                    turn_id = str(checkpoint.get("turnId") or "")
                except (KeyError, TypeError, ValueError, json.JSONDecodeError):
                    self._connection.execute(
                        "DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?", (session_id,)
                    )
                    continue
                session = self._connection.execute("SELECT 1 FROM sessions WHERE id = ?", (session_id,)).fetchone()
                turn = self._connection.execute(
                    "SELECT status FROM turns WHERE id = ? AND session_id = ?", (turn_id, session_id)
                ).fetchone() if turn_id else None
                if session is None or turn is None:
                    self._connection.execute(
                        "DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?", (session_id,)
                    )
                    continue
                existing = self._message_row(session_id, message["id"])
                if existing is not None:
                    previous = json.loads(existing["message_json"])
                    if previous.get("status") != "streaming":
                        self._connection.execute(
                            "DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?", (session_id,)
                        )
                        continue
                message = {**message, "status": "complete" if turn["status"] == "completed" else "aborted"}
                self._upsert_turn_message(turn_id, message)
                self._connection.execute(
                    "DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?", (session_id,)
                )
                recovered += 1
        return recovered

    def commit_turn_result(self, proposal: dict[str, Any]) -> dict[str, Any]:
        required = ("turnId", "sessionId", "runtimeGeneration", "owner", "leaseToken", "status", "messages")
        if any(key not in proposal for key in required):
            raise ValueError("turn result proposal is incomplete")
        if proposal["status"] not in {"completed", "error", "cancelled"}:
            raise ValueError("turn result status must be completed, error, or cancelled")
        if not isinstance(proposal["messages"], list) or not proposal["messages"]:
            raise ValueError("turn result must contain messages")
        messages = [self._validate_turn_message(message) for message in proposal["messages"]]
        proposal_hash = hashlib.sha256(self._json(proposal).encode("utf-8")).hexdigest()
        turn_id = str(proposal["turnId"])
        session_id = str(proposal["sessionId"])
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            row = self._connection.execute(
                "SELECT * FROM turns WHERE id = ? AND session_id = ?", (turn_id, session_id)
            ).fetchone()
            if row is None:
                raise KeyError("turn not found")
            if row["status"] not in {"running", "cancellation_requested"}:
                if row["proposal_hash"] == proposal_hash and row["result_json"]:
                    return json.loads(row["result_json"])
                if row["status"] == "cancellation_requested":
                    raise PermissionError("TURN_CANCELLED")
                if row["status"] == "interrupted":
                    raise PermissionError("TURN_INTERRUPTED")
                if row["status"] == "cancelled":
                    raise PermissionError("TURN_CANCELLED")
                raise RuntimeError("IDEMPOTENCY_CONFLICT")
            self._turn_for_lease(
                turn_id,
                session_id,
                str(proposal.get("taskId") or ""),
                proposal["runtimeGeneration"],
                proposal["owner"],
                proposal["leaseToken"],
                # A cancelled result is valid only after Host has durably
                # recorded cancellation_requested. Never let it bypass an
                # expired lease on a still-running turn.
                allow_cancellation=(
                    row["status"] == "cancellation_requested"
                    and proposal["status"] == "cancelled"
                ),
            )
            if row["status"] == "cancellation_requested" and proposal["status"] != "cancelled":
                raise PermissionError("TURN_CANCELLED")
            if self._connection.execute(
                "SELECT 1 FROM tasks WHERE turn_id = ? AND status IN ('running', 'cancellation_requested')",
                (turn_id,),
            ).fetchone():
                raise PermissionError("TASKS_ACTIVE")
            usage = proposal.get("usage")
            notification = proposal.get("notification")
            if usage is None and row["usage_json"]:
                usage = json.loads(row["usage_json"])
            if usage is not None:
                if self._usage_operations(usage):
                    self._validate_usage(usage)
                usage = self._merge_usage(
                    json.loads(row["usage_json"]) if row["usage_json"] else None,
                    usage,
                )
            usage_json = self._json(usage) if usage is not None else None
            notification_json = self._json(notification) if notification is not None else None
            now = self._clock()
            for message in messages:
                self._upsert_turn_message(turn_id, message)
            if usage_json is not None:
                self._connection.execute(
                    """
                    INSERT INTO turn_usage(turn_id, usage_json) VALUES (?, ?)
                    ON CONFLICT(turn_id) DO UPDATE SET usage_json = excluded.usage_json
                    """,
                    (turn_id, usage_json),
                )
            if notification_json is not None:
                self._connection.execute(
                    """
                    INSERT INTO turn_notifications(turn_id, notification_json) VALUES (?, ?)
                    ON CONFLICT(turn_id) DO UPDATE SET notification_json = excluded.notification_json
                    """,
                    (turn_id, notification_json),
                )
            error_code = proposal.get("errorCode")
            result = {
                "turnId": turn_id,
                "sessionId": session_id,
                "taskId": row["task_id"] or "",
                "status": proposal["status"],
                "runtimeGeneration": row["runtime_generation"],
                "messages": messages,
                "usage": usage,
                "notification": notification,
                "errorCode": error_code,
                "resultHash": proposal_hash,
            }
            self._connection.execute(
                """
                UPDATE turns SET status = ?, proposal_hash = ?, result_json = ?,
                    usage_json = ?, notification_json = ?, error_code = ?, updated_at_ms = ?
                WHERE id = ?
                """,
                (
                    proposal["status"], proposal_hash, self._json(result), usage_json,
                    notification_json, error_code, now, turn_id,
                ),
            )
            self._append_event(
                {
                    "completed": "turn.completed",
                    "error": "turn.failed",
                    "cancelled": "turn.cancelled",
                }[proposal["status"]],
                session_id,
                {
                    "turnId": turn_id,
                    "status": proposal["status"],
                    **({"errorCode": error_code} if isinstance(error_code, str) else {}),
                },
            )
            event_revision = self._current_revision()
            result["eventRevision"] = event_revision
            self._connection.execute(
                "UPDATE turns SET result_json = ? WHERE id = ?",
                (self._json(result), turn_id),
            )
            for message in messages:
                if message["role"] == "assistant" and message.get("status") != "streaming":
                    self._clear_inflight_if_message(session_id, message["id"])
            self._collaboration_settle_locked(turn_id)
            return result

    def end_turn_compat(
        self,
        turn_id: str,
        *,
        status: str = "completed",
        error_code: str | None = None,
        usage: Any = None,
        create_notification: bool = True,
        recover_inflight: bool = False,
    ) -> dict[str, Any]:
        """Close a legacy desktop turn that has no transcript proposal."""
        if not turn_id or len(turn_id) > 256:
            raise ValueError("turn_id must contain 1 to 256 characters")
        status = {
            "cancelled": "aborted",
            "canceled": "aborted",
            "interrupted": "aborted",
        }.get(status, status)
        if status not in {"completed", "error", "aborted"}:
            raise ValueError("turn status must be completed, error, or aborted")
        if error_code is not None and len(error_code) > 256:
            raise ValueError("error_code must not exceed 256 characters")
        if usage is not None and not isinstance(usage, dict):
            raise ValueError("usage must be a JSON object")
        recovered: dict[str, Any] | None = None
        notification: dict[str, Any] | None = None
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            row = self._connection.execute(
                "SELECT * FROM turns WHERE id = ?", (turn_id,)
            ).fetchone()
            if row is None:
                raise KeyError("turn not found")
            existing_usage = json.loads(row["usage_json"]) if row["usage_json"] else None
            merged_usage = self._merge_usage(existing_usage, usage) if usage is not None else existing_usage
            if self._usage_operations(merged_usage):
                self._validate_usage(merged_usage)
            updated = row["status"] in {"running", "cancellation_requested"}
            if updated:
                now = self._clock()
                result = {
                    "turnId": turn_id,
                    "sessionId": row["session_id"],
                    "taskId": row["task_id"] or "",
                    "status": status,
                    "runtimeGeneration": row["runtime_generation"],
                    "messages": [],
                    "usage": merged_usage,
                    "notification": None,
                    "errorCode": error_code,
                    "resultHash": hashlib.sha256(
                        self._json([turn_id, status, error_code, merged_usage]).encode("utf-8")
                    ).hexdigest(),
                }
                usage_json = self._json(merged_usage) if merged_usage is not None else None
                self._connection.execute(
                    """UPDATE turns SET status = ?, result_json = ?, usage_json = ?,
                       error_code = ?, updated_at_ms = ? WHERE id = ?""",
                    (status, self._json(result), usage_json, error_code, now, turn_id),
                )
                if usage_json is not None:
                    self._connection.execute(
                        """INSERT INTO turn_usage(turn_id, usage_json) VALUES (?, ?)
                           ON CONFLICT(turn_id) DO UPDATE SET usage_json = excluded.usage_json""",
                        (turn_id, usage_json),
                    )
                self._append_event(
                    {"completed": "turn.completed", "error": "turn.failed", "aborted": "turn.cancelled"}[status],
                    row["session_id"],
                    {
                        "turnId": turn_id,
                        "status": status,
                        **({"errorCode": error_code} if error_code else {}),
                    },
                )
                if create_notification and status in {"completed", "error"}:
                    notification_json = self._json({"status": status, "errorCode": error_code})
                    inserted = self._connection.execute(
                        """INSERT INTO turn_notifications(turn_id, notification_json)
                           VALUES (?, ?)
                           ON CONFLICT(turn_id) DO NOTHING""",
                        (turn_id, notification_json),
                    ).rowcount
                    if inserted:
                        session = self._connection.execute(
                            "SELECT title FROM sessions WHERE id = ?", (row["session_id"],)
                        ).fetchone()
                        notification = {
                            "id": f"turn:{turn_id}",
                            "kind": "task.failed" if status == "error" else "task.completed",
                            "sessionId": row["session_id"],
                            "sessionTitle": session["title"] if session else "",
                            "turnId": turn_id,
                            "createdAt": datetime.fromtimestamp(now / 1000, timezone.utc).isoformat(),
                            "readAt": None,
                            **({"errorCode": error_code} if error_code else {}),
                        }
                self._collaboration_settle_locked(turn_id)
            elif usage is not None and merged_usage != existing_usage:
                usage_json = self._json(merged_usage)
                self._connection.execute(
                    "UPDATE turns SET usage_json = ?, updated_at_ms = ? WHERE id = ?",
                    (usage_json, self._clock(), turn_id),
                )
                self._connection.execute(
                    """INSERT INTO turn_usage(turn_id, usage_json) VALUES (?, ?)
                       ON CONFLICT(turn_id) DO UPDATE SET usage_json = excluded.usage_json""",
                    (turn_id, usage_json),
                )

        if recover_inflight:
            recovered = self._recover_inflight_for_turn(row["session_id"], turn_id)
        return {"ok": updated, **({"notification": notification} if notification else {}),
                **({"recovered": recovered} if recovered else {})}

    def _recover_inflight_for_turn(self, session_id: str, turn_id: str) -> dict[str, Any] | None:
        found, checkpoint = self.get_state_entry("session_inflight", session_id)
        if not found or not isinstance(checkpoint, dict):
            return None
        message = checkpoint.get("message")
        if not isinstance(message, dict) or str(checkpoint.get("turnId") or "") != turn_id:
            return None
        message_id = str(message.get("id") or "")
        if not message_id or self.recover_inflight_messages(session_id=session_id) != 1:
            return None
        for row in self._connection.execute(
            "SELECT message_json FROM turn_messages WHERE turn_id = ? ORDER BY sequence",
            (turn_id,),
        ).fetchall():
            try:
                value = json.loads(row["message_json"])
            except (TypeError, ValueError, json.JSONDecodeError):
                continue
            if value.get("id") == message_id:
                return value
        return None

    def get_turn(self, turn_id: str) -> sqlite3.Row:
        with self._lock:
            row = self._connection.execute(
                "SELECT * FROM turns WHERE id = ?", (turn_id,)
            ).fetchone()
        if row is None:
            raise KeyError("turn not found")
        return row
    def grant_capability(
        self, session_id: str, project_root: str, capability: str, capability_class: str,
        idempotency_key: str = "",
    ) -> sqlite3.Row | dict[str, Any]:
        failure = None
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            provided_root = (project_root or "").strip()
            resolved_root: Path | None = None
            if provided_root:
                resolved_root = self.canonical_project_root(provided_root)
            root_for_hash = str(resolved_root) if resolved_root is not None else ""
            request_hash = self._command_request_hash(
                idempotency_key,
                {
                    "operation": "GrantCapability", "sessionId": session_id,
                    "projectRoot": root_for_hash, "capability": capability,
                    "capabilityClass": capability_class,
                },
            )
            previous = self._command_result(idempotency_key, request_hash)
            if previous is not None:
                return previous
            session = self.get_session(session_id)
            try:
                root = resolved_root if resolved_root is not None else self._session_workspace(session)
                if provided_root and str(root) != str(session["project_root"] or ""):
                    raise PermissionError("capability grant project does not match session")
                if (capability, capability_class) not in {
                    ("read", "workspace.read"), ("write", "workspace.write"),
                    ("edit", "workspace.edit"), ("shell", "workspace.shell"),
                    ("provider.secret", "provider.secret"), ("credentials.provider", "credentials.provider"),
                    ("network.outbound", "network.outbound"),
                    ("credentials.user", "credentials.user"),
                    ("credentials.mcp", "credentials.mcp"),
                    ("browser.open", "browser.open"),
                    ("browser.inspect", "browser.inspect"),
                    ("browser.control", "browser.control"),
                    ("open", "browser.open"),
                    ("inspect", "browser.inspect"),
                    ("control", "browser.control"),
                    ("browser", "browser.open"),
                    ("mcp.call", "mcp.call"),
                    ("mcp", "mcp.call"),
                    ("mcp", "mcp"),
                    ("mcp.call", "tools.mcp"),
                    ("plugin.call", "plugin.call"),
                    ("plugin", "plugin.call"),
                    ("plugin", "plugin"),
                    ("plugin.call", "tools.plugin"),
                    ("credentials.plugin", "credentials.plugin"),
                } and not (
                    (capability.startswith("mcp.") and capability_class in {"mcp.call", capability})
                    or (capability.startswith("plugin.") and capability_class in {"plugin.call", capability})
                ):
                    raise PermissionError("unsupported workspace capability")
            except (PermissionError, ValueError, OSError) as error:
                failure = error
                self._append_event(
                    "audit.capability.denied", session_id,
                    self._audit_payload(session, "denied", "denied", capability=capability if capability in {"read", "write", "edit", "shell", "provider.secret", "credentials.provider", "network.outbound", "credentials.user", "credentials.mcp", "browser.open", "browser.inspect", "browser.control", "open", "inspect", "control", "browser"} else "read") | {"operation": "grant", "reason": "invalid_scope"},
                )
            else:
                now = self._now_ms()
                grant_id = self._id("grant")
                self._connection.execute(
                    "INSERT INTO capability_grants(id, session_id, project_root, capability, capability_class, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
                    (grant_id, session_id, str(root), capability, capability_class, now),
                )
                self._append_event(
                    "capability.granted", session_id,
                    self._audit_payload(session, "allowed", "granted", capability=capability) | {"grantId": grant_id},
                )
                result = self._connection.execute(
                    "SELECT * FROM capability_grants WHERE id = ?", (grant_id,)
                ).fetchone()
                if idempotency_key:
                    self._connection.execute(
                        "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES ('', ?, ?, ?)",
                        (idempotency_key, request_hash, json.dumps(dict(result), sort_keys=True)),
                    )
                return result
        raise failure

    def revoke_capability(
        self, session_id: str, project_root: str, grant_id: str
    ) -> sqlite3.Row:
        failure = None
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            session = self.get_session(session_id)
            try:
                provided_root = (project_root or "").strip()
                root = self.canonical_project_root(provided_root) if provided_root else None
                if root is None:
                    root = self._session_workspace(session)
                if provided_root and str(root) != str(session["project_root"] or ""):
                    raise PermissionError("capability revocation project does not match session")
                if not grant_id or len(grant_id) > 256:
                    raise ValueError("grant_id must contain 1 to 256 characters")
                row = self._connection.execute(
                    "SELECT * FROM capability_grants WHERE id = ? AND session_id = ? AND project_root = ?",
                    (grant_id, session_id, str(root) if provided_root else session["project_root"] or str(root)),
                ).fetchone()
                if row is None:
                    raise PermissionError("capability grant does not match session scope")
            except (PermissionError, ValueError, OSError) as error:
                failure = error
                self._append_event(
                    "audit.capability.denied", session_id,
                    self._audit_payload(session, "denied", "denied") | {"operation": "revoke", "reason": "invalid_scope"},
                )
            else:
                if not row["revoked"]:
                    self._connection.execute(
                        "UPDATE capability_grants SET revoked = 1 WHERE id = ?", (grant_id,)
                    )
                    self._append_event(
                        "capability.revoked", session_id,
                        self._audit_payload(session, "allowed", "revoked", capability=row["capability"]) | {"grantId": grant_id},
                    )
                return self._connection.execute(
                    "SELECT * FROM capability_grants WHERE id = ?", (grant_id,)
                ).fetchone()
        raise failure

    def has_capability(self, session_id: str, capability: str, capability_class: str) -> bool:
        with self._lock:
            row = self._connection.execute(
                "SELECT 1 FROM capability_grants WHERE session_id = ? AND capability = ? AND capability_class = ? AND revoked = 0 LIMIT 1",
                (session_id, capability, capability_class),
            ).fetchone()
        return row is not None

    execute_write = execute_write
    execute_edit = execute_edit
    execute_shell = execute_shell

    def execute_search(
        self, session_id: str, tool_name: str, tool_call_id: str, args: dict[str, Any], idempotency_key: str,
        *, turn_id: str = "", task_id: str = "", runtime_generation: int = 0, owner: str = "",
        lease_token: str = "", principal: str = "electron-main", cancelled: Callable[[], bool] = lambda: False,
    ) -> dict[str, Any]:
        session = self.get_session(session_id)
        if tool_name not in {"Glob", "Grep"}:
            raise ValueError("unsupported search tool")
        if not turn_id:
            raise PermissionError("TURN_LEASE")
        if not idempotency_key or len(idempotency_key) > 256 or not tool_call_id or len(tool_call_id) > 256:
            raise ValueError("tool call and idempotency keys must contain 1 to 256 characters")
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            delegated = bool(task_id and self._connection.execute("SELECT 1 FROM tasks WHERE id = ?", (task_id,)).fetchone())
            request_hash = hashlib.sha256(self._json({
                "tool": tool_name, "toolCallId": tool_call_id, "args": args,
                "turnId": turn_id, "taskId": task_id, "runtimeGeneration": runtime_generation,
                "owner": owner, "principal": principal,
            }).encode()).hexdigest()
            previous = self._connection.execute(
                "SELECT request_hash, result_json FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
                (session_id, idempotency_key),
            ).fetchone()
            admitted = False
            failure: Exception | None = None
            result_fields: dict[str, Any] | None = None
            snapshots: list[tuple[Path, bytes, set[int]]] = []
            try:
                if principal != "agent-runtime":
                    raise PermissionError("search requires an admitted Runtime Principal")
                if previous is not None:
                    if previous["request_hash"] != request_hash:
                        raise RuntimeError("IDEMPOTENCY_CONFLICT")
                    # Authenticated Main can recover this exact completed call after
                    # revocation/restart, without admitting new filesystem access.
                    return json.loads(previous["result_json"])
                if delegated:
                    self._task_for_lease(turn_id, session_id, task_id, runtime_generation, owner, lease_token)
                if turn_id:
                    if not task_id and runtime_generation <= 0:
                        raise ValueError("Turn tool calls require lease ownership")
                    if not delegated:
                        self._turn_for_lease(turn_id, session_id, task_id, runtime_generation, owner, lease_token)
                if not self.has_capability(session_id, "read", "workspace.read"):
                    raise PermissionError("workspace.read capability is not granted")
                if cancelled():
                    raise InterruptedError("SEARCH_CANCELLED")
                admitted = True
                result_fields = search_workspace(
                    str(self._session_workspace(session)), tool_name, args, cancelled, self._protected_paths,
                    lambda path, data, seen: snapshots.append((path, data, seen)),
                )
                if cancelled():
                    raise InterruptedError("SEARCH_CANCELLED")
            except (InterruptedError, PermissionError, ValueError, OSError, RuntimeError) as error:
                failure = error
            denied = not admitted or isinstance(failure, (PermissionError, ValueError, RuntimeError))
            outcome = (
                "succeeded" if failure is None else
                "cancelled" if isinstance(failure, InterruptedError) else
                "denied" if denied else "failed"
            )
            audit = self._audit_payload(
                session,
                "denied" if denied else "allowed",
                outcome,
                principal=principal,
            ) | {
                "toolName": tool_name, "toolCallId": tool_call_id, "requestHash": request_hash,
            }
            if failure is not None:
                audit["reason"] = (
                    "permission_denied" if isinstance(failure, PermissionError) else
                    "invalid_argument" if isinstance(failure, ValueError) else
                    "idempotency_conflict" if isinstance(failure, RuntimeError) else
                    "cancelled" if isinstance(failure, InterruptedError) else
                    "search_timeout" if isinstance(failure, TimeoutError) else
                    "not_found" if isinstance(failure, FileNotFoundError) else "search_failed"
                )
            if result_fields is not None and failure is None:
                for path, data, seen in snapshots:
                    self.record_workspace_snapshot(session_id, str(path), tag_of_bytes(data), data, seen)
                payload = {"status": "succeeded", "content": [], **result_fields}
                encoded = self._json(payload).encode()
                payload["sha256"] = hashlib.sha256(encoded).hexdigest()
                audit.update({"resultHash": payload["sha256"], "count": payload.get("count", 0)})
            self._append_event("audit.read", session_id, audit)
            if failure is None and result_fields is not None:
                revision = self._append_event("tool.succeeded", session_id, {
                    "toolCallId": tool_call_id, "toolName": tool_name, "count": payload.get("count", 0),
                })
                payload["eventRevision"] = revision
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES (?, ?, ?, ?)",
                    (session_id, idempotency_key, request_hash, self._json(payload)),
                )
                return payload
        if failure is not None:
            raise failure
        raise RuntimeError("SEARCH_RESULT_MISSING")

    def record_workspace_snapshot(
        self, session_id: str, path: str, tag: str, content: bytes, seen_lines: set[int] | None = None,
    ) -> None:
        if len(content) > 16 * 1024 * 1024:
            return
        previous = self.workspace_snapshot(session_id, path, tag)
        if previous is not None and bytes(previous["content"]) == content:
            old_seen = previous["seen_lines_json"]
            seen_lines = None if old_seen is None or seen_lines is None else seen_lines | set(json.loads(old_seen))
        self._connection.execute(
            "INSERT OR REPLACE INTO workspace_snapshots(session_id, path, tag, content, sha256, seen_lines_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (session_id, path, tag, content, hashlib.sha256(content).hexdigest(),
             json.dumps(sorted(seen_lines)) if seen_lines is not None else None, self._clock()),
        )

    def workspace_snapshot(self, session_id: str, path: str, tag: str) -> sqlite3.Row | None:
        return self._connection.execute(
            "SELECT * FROM workspace_snapshots WHERE session_id = ? AND path = ? AND tag = ?",
            (session_id, path, tag.upper()),
        ).fetchone()

    def execute_read(
        self,
        session_id: str,
        tool_call_id: str,
        args: dict[str, Any],
        idempotency_key: str,
        *,
        turn_id: str = "",
        task_id: str = "",
        runtime_generation: int = 0,
        owner: str = "",
        lease_token: str = "",
        principal: str = "electron-main",
        cancelled: Callable[[], bool] = lambda: False,
    ) -> dict[str, Any]:
        session = self.get_session(session_id)
        if not idempotency_key or len(idempotency_key) > 256:
            raise ValueError("idempotency_key must contain 1 to 256 characters")
        if not tool_call_id or len(tool_call_id) > 256:
            raise ValueError("tool_call_id must contain 1 to 256 characters")
        # Serialize the check, side effect, and result insert so one key cannot
        # execute twice when duplicate requests arrive concurrently.
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            delegated = bool(task_id and self._connection.execute(
                "SELECT 1 FROM tasks WHERE id = ?", (task_id,)
            ).fetchone())
            request_hash = hashlib.sha256(json.dumps(
                {"tool": "Read", "toolCallId": tool_call_id, "args": args,
                 **({"turnId": turn_id, "taskId": task_id} if delegated else {})},
                sort_keys=True, separators=(",", ":"),
            ).encode()).hexdigest()
            previous = self._connection.execute(
                "SELECT request_hash, result_json FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
                (session_id, idempotency_key),
            ).fetchone()
            if previous is not None and previous["request_hash"] == request_hash and not delegated:
                return json.loads(previous["result_json"])
            admitted = False
            failure = None
            try:
                if delegated:
                    self._task_for_lease(turn_id, session_id, task_id, runtime_generation, owner, lease_token)
                    if previous is not None and previous["request_hash"] == request_hash:
                        return json.loads(previous["result_json"])
                if previous is not None:
                    raise RuntimeError("IDEMPOTENCY_CONFLICT")
                if turn_id:
                    if not task_id and runtime_generation <= 0:
                        raise ValueError("Turn tool calls require lease ownership")
                    if not delegated:
                        self._turn_for_lease(turn_id, session_id, task_id, runtime_generation, owner, lease_token)
                if not self.has_capability(session_id, "read", "workspace.read"):
                    raise PermissionError("workspace.read capability is not granted")
                admitted = True
                raw_path = args.get("path")
                if not isinstance(raw_path, str) or not raw_path or "\x00" in raw_path:
                    raise ValueError("Read path must be a non-empty string")
                root = self._session_workspace(session)
                candidate = (root / raw_path).resolve(strict=True)
                if candidate != root and root not in candidate.parents:
                    raise PermissionError("Read path escapes the session project")
                max_bytes = args.get("maxBytes", 1_048_576)
                if type(max_bytes) is not int or max_bytes <= 0 or max_bytes > 1_048_576:
                    raise ValueError("maxBytes must be between 1 and 1048576")
                if cancelled():
                    raise InterruptedError("READ_CANCELLED")
                data = self._read_file(candidate, max_bytes)
                if cancelled():
                    raise InterruptedError("READ_CANCELLED")
                truncated = len(data) > max_bytes
                data = data[:max_bytes]
                result = {
                    "status": "succeeded",
                    "content": [{"kind": "text", "text": data.decode("utf-8", errors="replace")}],
                    "truncated": truncated,
                    "toolCallId": tool_call_id,
                    "sha256": hashlib.sha256(data).hexdigest(),
                    "size": len(data),
                }
                if not truncated:
                    try:
                        tag = tag_of_bytes(data)
                    except UnicodeDecodeError:
                        # Binary Reads remain artifacts and are not editable text snapshots.
                        pass
                    else:
                        result["tag"] = tag
                        result["header"] = section_header(str(raw_path), tag)
                        normalized, _, _, _ = normalize_text(data)
                        self.record_workspace_snapshot(
                            session_id, str(candidate), tag, data,
                            set(range(1, len(split_lines(normalized)) + 1)),
                        )
                if needs_artifact(data):
                    result["artifact"] = self._artifacts.put(
                        session_id, tool_call_id, data, cancelled=cancelled,
                    )
                    result["content"] = [{"kind": "text", "text": "Read output is stored as an immutable Artifact."}]
            except InterruptedError:
                raise
            except (PermissionError, ValueError, OSError, RuntimeError) as error:
                failure = error
                result = None
            denied = not admitted or isinstance(failure, (PermissionError, ValueError, RuntimeError))
            audit = self._audit_payload(
                session,
                "denied" if denied else "allowed",
                "succeeded" if failure is None else ("denied" if denied else "failed"),
                principal=principal,
            ) | {"toolCallId": tool_call_id, "requestHash": request_hash}
            summary = {}
            if isinstance(args.get("path"), str):
                summary["pathHash"] = hashlib.sha256(args["path"].encode(errors="surrogatepass")).hexdigest()
            limit = args.get("maxBytes", 1_048_576)
            if type(limit) is int and 0 < limit <= 1_048_576:
                summary["maxBytes"] = limit
            audit["argumentSummary"] = summary
            if failure is not None:
                audit["reason"] = (
                    "permission_denied" if isinstance(failure, PermissionError) else
                    "invalid_argument" if isinstance(failure, ValueError) else
                    "idempotency_conflict" if isinstance(failure, RuntimeError) else
                    "not_found" if isinstance(failure, FileNotFoundError) else "unsafe_path_or_io"
                )
            else:
                audit.update({"size": result["size"], "sha256": result["sha256"]})
            self._append_event("audit.read", session_id, audit)
            if failure is None:
                revision = self._append_event(
                    "tool.succeeded",
                    session_id,
                    {"toolCallId": tool_call_id, "toolName": "Read", "size": result["size"]},
                )
                result["eventRevision"] = revision
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES (?, ?, ?, ?)",
                    (session_id, idempotency_key, request_hash, json.dumps(result, sort_keys=True)),
                )
                return result
        # Denials are durable even though the caller receives an RPC error.
        raise failure

    def read_artifact(
        self, session_id: str, artifact_id: str, offset: int, length: int,
        *, principal: str = "electron-main",
        cancelled: Callable[[], bool] = lambda: False,
    ) -> dict:
        with self._lock:
            self.get_session(session_id)
            return self._artifacts.read(
                session_id, artifact_id, offset, length, principal=principal, cancelled=cancelled,
            )

    @staticmethod
    def _audit_payload(
        session: sqlite3.Row, decision: str, outcome: str, *, principal: str = "electron-main",
        capability: str = "read",
    ) -> dict[str, Any]:
        return {
            "principal": principal,
            "sessionId": session["id"],
            "projectRootHash": hashlib.sha256(session["project_root"].encode()).hexdigest(),
            "capability": capability,
            "capabilityClass": (
                capability
                if capability in {
                    "provider.secret", "credentials.provider", "network.outbound",
                    "credentials.user", "credentials.mcp", "browser.open", "browser.inspect",
                    "browser.control", "mcp.call", "mcp", "plugin.call", "plugin", "credentials.plugin",
                } or capability.startswith("browser.") or capability.startswith("mcp.") or capability.startswith("plugin.")
                else f"workspace.{capability}"
            ),
            "decision": decision,
            "outcome": outcome,
        }

    @staticmethod
    def _read_file(candidate: Path, max_bytes: int) -> bytes:
        # Anchor every directory by descriptor; resolve() alone has a symlink race.
        directory = os.open(candidate.anchor, os.O_RDONLY | os.O_DIRECTORY)
        try:
            for part in candidate.parts[1:-1]:
                next_directory = os.open(
                    part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory
                )
                os.close(directory)
                directory = next_directory
            fd = os.open(
                candidate.name,
                os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                dir_fd=directory,
            )
            with os.fdopen(fd, "rb") as file:
                if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
                    raise ValueError("Read path must be a regular file")
                return file.read(max_bytes + 1)
        finally:
            os.close(directory)

    def snapshot(
        self, session_id: str, last_seen_revision: int, snapshot_revision: int = 0
    ) -> dict[str, Any]:
        with self._lock, self._connection:
            self._connection.execute("BEGIN")
            session = self.get_session(session_id)
            messages = [json.loads(row["message_json"]) for row in self.transcript(session_id)]
            current = self._current_revision()
            target = snapshot_revision or current
            if not 0 <= last_seen_revision <= target <= current:
                raise ValueError("event revision is outside the available history")
            rows = self._connection.execute(
                "SELECT * FROM events WHERE session_id = ? AND revision > ? AND revision <= ? ORDER BY revision ASC LIMIT 257",
                (session_id, last_seen_revision, target),
            ).fetchall()
            turns = self._connection.execute(
                """
                SELECT id, session_id, task_id, status, runtime_generation, owner,
                       lease_expires_at_ms, error_code, result_json,
                       CASE WHEN status = 'queued' THEN (
                           SELECT COUNT(*) FROM turns queued
                           WHERE queued.session_id = turns.session_id
                             AND queued.status = 'queued'
                             AND (queued.created_at_ms < turns.created_at_ms
                               OR (queued.created_at_ms = turns.created_at_ms AND queued.id <= turns.id))
                       ) ELSE 0 END AS queue_position
                FROM turns WHERE session_id = ? ORDER BY created_at_ms ASC
                """,
                (session_id,),
            ).fetchall()
            tasks = [dict(row) for row in self._connection.execute(
                "SELECT * FROM tasks WHERE session_id = ? ORDER BY rowid", (session_id,)
            )]
        compactions = self.list_compactions(session_id)
        has_more = len(rows) > 256
        rows = rows[:256]
        return {
            "session": session,
            "messages": messages,
            "compactions": compactions,
            "compaction": compactions[-1] if compactions else None,
            "event_revision": target,
            "events": rows,
            "requires_full_refresh": False,
            "has_more": has_more,
            "next_revision": rows[-1]["revision"] if has_more else target,
            "turns": turns,
            "tasks": tasks,
        }

    def events_after(self, session_id: str, after_revision: int) -> list[sqlite3.Row]:
        with self._lock:
            self.get_session(session_id)
            if not 0 <= after_revision <= self._current_revision():
                raise ValueError("event revision is outside the available history")
            pending = self._connection.execute(
                "SELECT revision FROM events WHERE session_id = ? AND revision > ? ORDER BY revision LIMIT 1 OFFSET ?",
                (session_id, after_revision, MAX_PENDING_EVENTS),
            ).fetchone()
            if pending is not None:
                raise OverflowError("subscription fell behind; recover with GetSnapshot pagination")
            return self._connection.execute(
                "SELECT * FROM events WHERE session_id = ? AND revision > ? ORDER BY revision ASC LIMIT 128",
                (session_id, after_revision),
            ).fetchall()

    def _current_revision(self) -> int:
        row = self._connection.execute("SELECT COALESCE(MAX(revision), 0) AS value FROM events").fetchone()
        return int(row["value"])

    def _append_event(self, event_type: str, session_id: str, payload: dict[str, Any]) -> int:
        payload_json = json.dumps(payload, sort_keys=True)
        if len(payload_json.encode("utf-8")) > MAX_EVENT_PAYLOAD_BYTES:
            raise ValueError("event payload exceeds 4096 bytes")
        cursor = self._connection.execute(
            "INSERT INTO events(event_id, type, session_id, payload_json, terminal) VALUES (?, ?, ?, ?, ?)",
            (
                self._id("evt"),
                event_type,
                session_id,
                payload_json,
                event_type in {"turn.completed", "turn.failed", "turn.interrupted", "turn.cancelled"}
                or event_type in {"task.completed", "task.failed", "task.cancelled", "task.interrupted"}
                or event_type.endswith("succeeded"),
            ),
        )
        return int(cursor.lastrowid)

    def _recover_plan_approvals(self) -> None:
        now = self._clock()
        pending_rows = self._connection.execute(
            "SELECT request_id, session_id, turn_id, tool_call_id FROM plan_approvals WHERE status = 'pending'"
        ).fetchall()
        if pending_rows:
            self._connection.execute(
                "UPDATE plan_approvals "
                "SET status = 'interrupted', resolved_at = ?, updated_at = ?, "
                "error_code = 'PLAN_APPROVAL_INTERRUPTED', version = version + 1 "
                "WHERE status = 'pending'",
                (now, now),
            )
            for row in pending_rows:
                self._append_event(
                    "plan_approval_interrupted",
                    row["session_id"],
                    {
                        "proposalId": row["request_id"],
                        "sessionId": row["session_id"],
                        "turnId": row["turn_id"],
                        "toolCallId": row["tool_call_id"],
                        "status": "interrupted",
                        "errorCode": "PLAN_APPROVAL_INTERRUPTED",
                        "reason": "host_restart",
                    },
                )
        exec_rows = self._connection.execute(
            "SELECT request_id, session_id, execution_id FROM plan_approvals WHERE execution_state IN ('queued', 'running')"
        ).fetchall()
        if exec_rows:
            self._connection.execute(
                "UPDATE plan_approvals "
                "SET execution_state = 'interrupted', updated_at = ?, "
                "error_code = 'PLAN_EXECUTION_INTERRUPTED', version = version + 1 "
                "WHERE execution_state IN ('queued', 'running')",
                (now,),
            )
            for row in exec_rows:
                self._append_event(
                    "plan_execution_interrupted",
                    row["session_id"],
                    {
                        "proposalId": row["request_id"],
                        "sessionId": row["session_id"],
                        "executionId": row["execution_id"],
                        "state": "interrupted",
                        "errorCode": "PLAN_EXECUTION_INTERRUPTED",
                        "reason": "host_restart",
                    },
                )

    def _expire_pending_approvals(self) -> None:
        now = self._clock()
        expired = self._connection.execute(
            "SELECT request_id, session_id, turn_id, tool_call_id "
            "FROM plan_approvals "
            "WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?",
            (now,),
        ).fetchall()
        if not expired:
            return
        self._connection.execute(
            "UPDATE plan_approvals "
            "SET status = 'expired', resolved_at = ?, updated_at = ?, "
            "error_code = 'PLAN_APPROVAL_TIMEOUT', version = version + 1 "
            "WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?",
            (now, now, now),
        )
        for row in expired:
            self._append_event(
                "plan_approval_expired",
                row["session_id"],
                {
                    "proposalId": row["request_id"],
                    "sessionId": row["session_id"],
                    "turnId": row["turn_id"],
                    "toolCallId": row["tool_call_id"],
                    "status": "expired",
                    "errorCode": "PLAN_APPROVAL_TIMEOUT",
                },
            )

    def enter_plan_mode(self, session_id: str, turn_id: str, tool_call_id: str, kind: str = "plan") -> dict[str, Any]:
        if not session_id.strip() or not turn_id.strip() or not tool_call_id.strip():
            raise ValueError("PLAN_INVALID_ARGUMENT")
        if kind not in ("plan", "goal"):
            raise ValueError("PLAN_INVALID_ARGUMENT")
        with self._lock, self._connection:
            self._expire_pending_approvals()
            session = self._connection.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if session is None:
                raise ValueError("PLAN_SESSION_NOT_FOUND")
            if session["mode"] != "agent":
                raise ValueError("PLAN_ALREADY_ACTIVE")
            now = self._clock()
            running_turn = self._connection.execute(
                "SELECT 1 FROM turns WHERE id = ? AND session_id = ? AND status = 'running'",
                (turn_id, session_id),
            ).fetchone()
            if not running_turn:
                raise ValueError("PLAN_APPROVAL_STALE")
            active_exec = self._connection.execute(
                "SELECT 1 FROM plan_approvals WHERE session_id = ? AND execution_state IN ('queued', 'running')",
                (session_id,),
            ).fetchone()
            if active_exec:
                raise ValueError("PLAN_APPROVAL_STALE")
            changed = self._connection.execute(
                "UPDATE sessions SET mode = ?, updated_at_ms = ? WHERE id = ? AND mode = 'agent'",
                (kind, now, session_id),
            ).rowcount
            if changed == 0:
                raise ValueError("PLAN_APPROVAL_STALE")
            self._append_event(
                "plan_entered",
                session_id,
                {
                    "sessionId": session_id,
                    "turnId": turn_id,
                    "toolCallId": tool_call_id,
                    "kind": kind,
                    "mode": kind,
                },
            )
            return {"ok": True, "state": kind, "kind": kind}

    def submit_plan(
        self, session_id: str, turn_id: str, tool_call_id: str, kind: str, title: str, markdown: str, question: str
    ) -> dict[str, Any]:
        if not session_id.strip() or not turn_id.strip() or not tool_call_id.strip() or not title.strip() or not markdown.strip() or not question.strip():
            raise ValueError("PLAN_INVALID_ARGUMENT")
        if kind not in ("plan", "goal"):
            raise ValueError("PLAN_INVALID_ARGUMENT")
        if len(markdown.encode("utf-8")) > PLAN_MAX_MARKDOWN_BYTES:
            raise ValueError("PLAN_MARKDOWN_TOO_LARGE")
        with self._lock, self._connection:
            self._expire_pending_approvals()
            session = self._connection.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if session is None:
                raise ValueError("PLAN_SESSION_NOT_FOUND")
            if session["mode"] == "agent":
                raise ValueError("PLAN_NOT_ACTIVE")
            if session["mode"] != kind:
                raise ValueError("PLAN_KIND_MISMATCH")
            running_turn = self._connection.execute(
                "SELECT 1 FROM turns WHERE id = ? AND session_id = ? AND status = 'running'",
                (turn_id, session_id),
            ).fetchone()
            if not running_turn:
                raise ValueError("PLAN_APPROVAL_STALE")
            has_pending = self._connection.execute(
                "SELECT 1 FROM plan_approvals WHERE session_id = ? AND status = 'pending'",
                (session_id,),
            ).fetchone()
            if has_pending:
                raise ValueError("PLAN_ALREADY_PENDING")
            root = Path(session["project_root"])
            artifact, path = _publish_plan_artifact(root, kind, title, markdown)
            proposal_id = str(uuid.uuid4())
            now = self._clock()
            expires_at = now + PLAN_APPROVAL_TIMEOUT_MS
            try:
                self._connection.execute(
                    "INSERT INTO plan_approvals ("
                    "request_id, session_id, turn_id, tool_call_id, kind, plan_json, "
                    "title, question, status, created_at, updated_at, expires_at, "
                    "artifact_relative_path, artifact_sha256, artifact_size_bytes, version"
                    ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, 1)",
                    (
                        proposal_id, session_id, turn_id, tool_call_id, kind, markdown,
                        title.strip(), question.strip(), now, now, expires_at,
                        artifact["relative_path"], artifact["sha256"], artifact["size_bytes"],
                    ),
                )
                self._append_event(
                    "plan_submitted",
                    session_id,
                    {
                        "proposalId": proposal_id,
                        "sessionId": session_id,
                        "turnId": turn_id,
                        "toolCallId": tool_call_id,
                        "kind": kind,
                        "title": title.strip(),
                        "question": question.strip(),
                        "artifact": artifact,
                    },
                )
            except Exception:
                try:
                    if path.exists():
                        path.unlink()
                except Exception:
                    pass
                raise
            row = self._connection.execute("SELECT * FROM plan_approvals WHERE request_id = ?", (proposal_id,)).fetchone()
            return _proposal_dict_from_row(row)

    def get_pending_plans(self, session_id: str | None = None) -> list[dict[str, Any]]:
        with self._lock, self._connection:
            self._expire_pending_approvals()
            rows = self._connection.execute(
                "SELECT * FROM plan_approvals WHERE status = 'pending' AND (? IS NULL OR session_id = ?) ORDER BY created_at DESC",
                (session_id, session_id),
            ).fetchall()
            return [_proposal_dict_from_row(row) for row in rows]

    def plan_state_for_session(self, session_id: str) -> dict[str, Any]:
        with self._lock, self._connection:
            self._expire_pending_approvals()
            session = self._connection.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if session is None:
                raise ValueError("PLAN_SESSION_NOT_FOUND")
            mode = session["mode"]
            if mode == "agent":
                return {"ok": True, "state": "inactive", "kind": "plan"}
            pending = self._connection.execute(
                "SELECT 1 FROM plan_approvals WHERE session_id = ? AND status = 'pending'",
                (session_id,),
            ).fetchone()
            state = "awaiting_approval" if pending else "planning"
            return {"ok": True, "state": state, "kind": mode}

    def resolve_plan(
        self,
        proposal_id: str,
        session_id: str,
        turn_id: str,
        tool_call_id: str,
        action: str,
        version: int | None = None,
        target_permission_mode: str | None = None,
    ) -> dict[str, Any]:
        if action not in ("approve", "reject"):
            raise ValueError("PLAN_INVALID_ACTION")
        with self._lock, self._connection:
            self._expire_pending_approvals()
            current_row = self._connection.execute(
                "SELECT * FROM plan_approvals WHERE request_id = ?",
                (proposal_id,),
            ).fetchone()
            if current_row is None:
                raise ValueError("PLAN_NOT_FOUND")
            current = _proposal_dict_from_row(current_row)
            kind = current["kind"] or "plan"
            if current["session_id"] != session_id or current["turn_id"] != turn_id or current["tool_call_id"] != tool_call_id:
                raise ValueError("PLAN_APPROVAL_STALE")
            if current["status"] == "expired":
                raise ValueError("PLAN_APPROVAL_TIMEOUT")
            selected_mode = None
            if action == "approve":
                if not target_permission_mode:
                    raise ValueError("PLAN_PERMISSION_MODE_REQUIRED")
                if target_permission_mode not in ("ask", "accept-edits", "auto"):
                    raise ValueError("PLAN_PERMISSION_MODE_INVALID")
                selected_mode = target_permission_mode
            if current["status"] != "pending":
                same_resolution = (current["action"] == action and (action != "approve" or current["target_permission_mode"] == selected_mode))
                if same_resolution:
                    execution = _execution_dict_from_proposal(current)
                    return {
                        "ok": True,
                        "proposal": current,
                        "state": "inactive" if current["status"] == "approved" else "planning",
                        "action": current["action"],
                        "target_permission_mode": current["target_permission_mode"],
                        "execution": execution,
                    }
                raise ValueError("PLAN_APPROVAL_CONFLICT")
            if version is not None and version != current["version"]:
                raise ValueError("PLAN_APPROVAL_STALE")

            session_row = self._connection.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if session_row is None:
                raise ValueError("PLAN_SESSION_NOT_FOUND")
            if action == "approve":
                artifact = current.get("artifact")
                if not artifact:
                    raise ValueError("PLAN_ARTIFACT_NOT_READY")
                workspace_root = Path(session_row["project_root"])
                _verify_plan_artifact(workspace_root, kind, artifact)

            now = self._clock()
            status = "approved" if action == "approve" else "rejected"
            execution_id = str(uuid.uuid4()) if action == "approve" else None
            execution_state = "queued" if action == "approve" else None

            if action == "approve":
                active_exec = self._connection.execute(
                    "SELECT 1 FROM plan_approvals WHERE session_id = ? AND execution_state IN ('queued', 'running')",
                    (session_id,),
                ).fetchone()
                if active_exec:
                    raise ValueError("PLAN_EXECUTION_ACTIVE")
                changed = self._connection.execute(
                    "UPDATE sessions SET mode = 'agent', permission_mode = ?, updated_at_ms = ? WHERE id = ? AND mode = ?",
                    (selected_mode, now, session_id, kind),
                ).rowcount
                if changed == 0:
                    raise ValueError("PLAN_NOT_ACTIVE")

            changed = self._connection.execute(
                "UPDATE plan_approvals "
                "SET status = ?, action = ?, target_permission_mode = ?, "
                "resolved_at = ?, updated_at = ?, error_code = NULL, version = version + 1, "
                "execution_id = ?, execution_state = ? "
                "WHERE request_id = ? AND session_id = ? AND turn_id = ? AND tool_call_id = ? "
                "AND status = 'pending' AND version = ? AND expires_at > ?",
                (
                    status, action, selected_mode,
                    now, now, execution_id, execution_state,
                    proposal_id, session_id, turn_id, tool_call_id,
                    current["version"], now,
                ),
            ).rowcount
            if changed != 1:
                raise ValueError("PLAN_APPROVAL_STALE")

            self._append_event(
                "plan_approval_resolved",
                session_id,
                {
                    "proposalId": proposal_id,
                    "sessionId": session_id,
                    "turnId": turn_id,
                    "toolCallId": tool_call_id,
                    "kind": kind,
                    "action": action,
                    "status": status,
                    "targetPermissionMode": selected_mode,
                    "executionId": execution_id,
                    "executionState": execution_state,
                },
            )
            updated_row = self._connection.execute(
                "SELECT * FROM plan_approvals WHERE request_id = ?",
                (proposal_id,),
            ).fetchone()
            updated_proposal = _proposal_dict_from_row(updated_row)
            execution = _execution_dict_from_proposal(updated_proposal)
            return {
                "ok": True,
                "proposal": updated_proposal,
                "state": "inactive" if status == "approved" else "planning",
                "action": action,
                "target_permission_mode": selected_mode,
                "execution": execution,
            }

    def claim_plan_execution(self, execution_id: str) -> dict[str, Any]:
        with self._lock, self._connection:
            row = self._connection.execute(
                "SELECT * FROM plan_approvals WHERE execution_id = ?",
                (execution_id,),
            ).fetchone()
            if row is None:
                raise ValueError("PLAN_EXECUTION_NOT_FOUND")
            current = _proposal_dict_from_row(row)
            if current.get("execution_state") != "queued":
                raise ValueError("PLAN_EXECUTION_STALE")
            now = self._clock()
            changed = self._connection.execute(
                "UPDATE plan_approvals SET execution_state = 'running', updated_at = ?, version = version + 1 "
                "WHERE execution_id = ? AND execution_state = 'queued' AND version = ?",
                (now, execution_id, current["version"]),
            ).rowcount
            if changed != 1:
                raise ValueError("PLAN_EXECUTION_STALE")
            self._append_event(
                "plan_execution_claimed",
                current["session_id"],
                {
                    "proposalId": current["id"],
                    "sessionId": current["session_id"],
                    "executionId": execution_id,
                    "state": "running",
                },
            )
            updated_row = self._connection.execute(
                "SELECT * FROM plan_approvals WHERE execution_id = ?",
                (execution_id,),
            ).fetchone()
            updated_proposal = _proposal_dict_from_row(updated_row)
            execution = _execution_dict_from_proposal(updated_proposal)
            if not execution:
                raise ValueError("PLAN_EXECUTION_NOT_FOUND")
            return {"execution": execution}

    def finish_plan_execution(self, execution_id: str, status: str, error_code: str | None = None) -> dict[str, Any]:
        if status not in ("completed", "interrupted"):
            raise ValueError("PLAN_EXECUTION_STATUS_INVALID")
        with self._lock, self._connection:
            row = self._connection.execute(
                "SELECT * FROM plan_approvals WHERE execution_id = ?",
                (execution_id,),
            ).fetchone()
            if row is None:
                raise ValueError("PLAN_EXECUTION_NOT_FOUND")
            current = _proposal_dict_from_row(row)
            curr_state = current.get("execution_state")
            if curr_state in ("completed", "interrupted"):
                if curr_state == status:
                    execution = _execution_dict_from_proposal(current)
                    if not execution:
                        raise ValueError("PLAN_EXECUTION_NOT_FOUND")
                    return {"execution": execution}
                raise ValueError("PLAN_EXECUTION_CONFLICT")
            if curr_state not in ("queued", "running"):
                raise ValueError("PLAN_EXECUTION_STALE")
            now = self._clock()
            stored_error = (error_code or "PLAN_EXECUTION_INTERRUPTED") if status == "interrupted" else None
            changed = self._connection.execute(
                "UPDATE plan_approvals SET execution_state = ?, updated_at = ?, version = version + 1, error_code = ? "
                "WHERE execution_id = ? AND execution_state IN ('queued', 'running') AND version = ?",
                (status, now, stored_error, execution_id, current["version"]),
            ).rowcount
            if changed != 1:
                raise ValueError("PLAN_EXECUTION_STALE")
            self._append_event(
                "plan_execution_finished",
                current["session_id"],
                {
                    "proposalId": current["id"],
                    "sessionId": current["session_id"],
                    "executionId": execution_id,
                    "state": status,
                    "errorCode": stored_error,
                },
            )
            updated_row = self._connection.execute(
                "SELECT * FROM plan_approvals WHERE execution_id = ?",
                (execution_id,),
            ).fetchone()
            updated_proposal = _proposal_dict_from_row(updated_row)
            execution = _execution_dict_from_proposal(updated_proposal)
            if not execution:
                raise ValueError("PLAN_EXECUTION_NOT_FOUND")
            return {"execution": execution}

    def list_queued_plan_executions(self, session_id: str | None = None) -> list[dict[str, Any]]:
        with self._lock, self._connection:
            rows = self._connection.execute(
                "SELECT * FROM plan_approvals WHERE execution_state = 'queued' AND (? IS NULL OR session_id = ?) ORDER BY created_at ASC",
                (session_id, session_id),
            ).fetchall()
            result = []
            for row in rows:
                proposal = _proposal_dict_from_row(row)
                execution = _execution_dict_from_proposal(proposal)
                if execution:
                    result.append(execution)
            return result

    def abort_plan(self, session_id: str) -> dict[str, Any]:
        with self._lock, self._connection:
            self._expire_pending_approvals()
            rows = self._connection.execute(
                "SELECT request_id FROM plan_approvals WHERE session_id = ? AND status = 'pending'",
                (session_id,),
            ).fetchall()
            if not rows:
                return {"ok": True, "changed": False, "kind": "plan"}
            now = self._clock()
            for r in rows:
                proposal_id = r["request_id"]
                self._connection.execute(
                    "UPDATE plan_approvals SET status = 'interrupted', resolved_at = ?, updated_at = ?, "
                    "error_code = 'PLAN_APPROVAL_INTERRUPTED', version = version + 1 "
                    "WHERE request_id = ? AND status = 'pending'",
                    (now, now, proposal_id),
                )
                self._append_event(
                    "plan_approval_terminal",
                    session_id,
                    {
                        "proposalId": proposal_id,
                        "status": "interrupted",
                        "errorCode": "PLAN_APPROVAL_INTERRUPTED",
                    },
                )
            return {"ok": True, "changed": True, "kind": "plan"}



    def _recover_scheduled_runs(self) -> None:
        now = self._now_ms()
        with self._lock, self._connection:
            self._connection.execute(
                "UPDATE task_runs SET status = 'aborted', error_code = COALESCE(error_code, 'INTERRUPTED'), ended_at = ? "
                "WHERE status = 'running'",
                (now,),
            )
            rows = self._connection.execute(
                "SELECT id, cadence, config_json FROM scheduled_tasks WHERE enabled = 1"
            ).fetchall()
            for row in rows:
                try:
                    config = json.loads(row["config_json"])
                except Exception:
                    continue
                schedule = config.get("schedule")
                if schedule and row["cadence"] != "manual":
                    next_run = _next_schedule_occurrence(schedule, row["cadence"], now)
                    config["nextRunAt"] = next_run
                    self._connection.execute(
                        "UPDATE scheduled_tasks SET config_json = ? WHERE id = ?",
                        (json.dumps(config), row["id"]),
                    )

    def create_scheduled_task(self, params: dict[str, Any], now_ms: int | None = None) -> dict[str, Any]:
        prompt = str(params.get("prompt") or "").strip()
        if not prompt:
            raise ValueError("prompt required")
        title = str(params.get("title") or "").strip()
        if not title:
            title = prompt[:80] if prompt else "Scheduled task"
        else:
            title = title[:80]
        cadence = _normalize_cadence(params.get("cadence"))
        _validate_execution_input(params)
        schedule = params.get("schedule")
        if isinstance(schedule, dict):
            _validate_schedule(schedule)
            schedule = _normalize_schedule_dict(schedule)
        else:
            schedule = None
        if cadence == "interval":
            if not schedule or (schedule.get("interval_minutes") is None and schedule.get("intervalMinutes") is None):
                raise ValueError("an interval schedule requires intervalMinutes")
        now = now_ms if now_ms is not None else self._now_ms()
        next_run = _next_schedule_occurrence(schedule, cadence, now)
        config: dict[str, Any] = {}
        if schedule is not None:
            config["schedule"] = schedule
            if cadence in ("daily", "weekly"):
                config["calendarConfigured"] = True
        config["nextRunAt"] = next_run
        workspace = params.get("workspacePath") or params.get("workspace_path")
        if workspace:
            config["workspacePath"] = str(self.canonical_project_root(workspace))
        perm = params.get("permissionMode") or params.get("permission_mode")
        if perm:
            config["permissionMode"] = perm
        prov = params.get("providerId") or params.get("provider_id")
        mod = params.get("modelId") or params.get("model_id")
        if prov and mod:
            config["providerId"] = prov
            config["modelId"] = mod
        thinking = params.get("thinkingLevel") or params.get("thinking_level")
        if thinking:
            config["thinkingLevel"] = thinking
        config["sessionMode"] = params.get("sessionMode") or params.get("session_mode") or "perRun"
        config["mode"] = params.get("mode") or "agent"
        task_id = str(params.get("id") or uuid.uuid4())
        enabled = 1 if params.get("enabled", True) else 0
        config_json = json.dumps(config)
        with self._lock, self._connection:
            self._connection.execute(
                "INSERT INTO scheduled_tasks (id, title, prompt, cadence, enabled, config_json, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (task_id, title, prompt, cadence, enabled, config_json, now, now),
            )
        res = self.get_scheduled_task(task_id)
        assert res is not None
        return res

    def get_scheduled_task(self, task_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._connection.execute(
                "SELECT * FROM scheduled_tasks WHERE id = ?", (task_id,)
            ).fetchone()
            return _task_dict_from_row(row) if row else None

    def list_scheduled_tasks(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._connection.execute(
                "SELECT * FROM scheduled_tasks ORDER BY created_at DESC"
            ).fetchall()
            return [_task_dict_from_row(row) for row in rows]

    def import_scheduled_tasks(self, tasks: list[Any]) -> int:
        imported = 0
        now = self._now_ms()

        def timestamp(value: Any, fallback: int) -> int:
            if not isinstance(value, str) or not value.strip():
                return fallback
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return int(parsed.timestamp() * 1000)

        with self._lock, self._connection:
            for task in tasks:
                if not isinstance(task, dict):
                    continue
                task_id = task.get("id")
                prompt = task.get("prompt")
                if not isinstance(task_id, str) or not task_id:
                    continue
                if not isinstance(prompt, str):
                    continue
                title = task.get("title") if isinstance(task.get("title"), str) else "Scheduled task"
                cadence = _normalize_cadence(task.get("cadence") if isinstance(task.get("cadence"), str) else None)
                created_at = timestamp(task.get("createdAt"), now)
                updated_at = timestamp(task.get("updatedAt"), created_at)
                last_run_at = timestamp(task.get("lastRunAt"), 0) if task.get("lastRunAt") else None
                raw_config = task.get("configJson", task.get("config_json", task.get("config")))
                if isinstance(raw_config, dict):
                    config = dict(raw_config)
                elif isinstance(raw_config, str):
                    try:
                        parsed = json.loads(raw_config)
                    except (TypeError, ValueError, json.JSONDecodeError):
                        parsed = {}
                    config = dict(parsed) if isinstance(parsed, dict) else {}
                else:
                    config = {}
                if _validate_import_execution_input(task):
                    for key in ("thinkingLevel", "permissionMode", "providerId", "modelId", "sessionMode"):
                        if key in task:
                            if task[key] is None:
                                config.pop(key, None)
                            else:
                                config[key] = task[key]
                explicit_mode = task.get("mode", task.get("operatingMode"))
                mode = explicit_mode if isinstance(explicit_mode, str) and explicit_mode in {"agent", "plan", "goal"} else config.get("mode", "agent")
                config["mode"] = mode if isinstance(mode, str) and mode in {"agent", "plan", "goal"} else "agent"
                cursor = self._connection.execute(
                    "INSERT OR IGNORE INTO scheduled_tasks "
                    "(id, title, prompt, cadence, enabled, config_json, last_run_at, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        task_id,
                        title,
                        prompt,
                        cadence,
                        int(task.get("enabled", True) is not False),
                        self._json(config),
                        last_run_at,
                        created_at,
                        updated_at,
                    ),
                )
                imported += max(cursor.rowcount, 0)
        return imported

    def update_scheduled_task(self, params: dict[str, Any], now_ms: int | None = None) -> dict[str, Any] | None:
        task_id = str(params.get("id") or "").strip()
        if not task_id:
            return None
        with self._lock:
            row = self._connection.execute(
                "SELECT * FROM scheduled_tasks WHERE id = ?", (task_id,)
            ).fetchone()
        if not row:
            return None
        _validate_execution_input(params)
        try:
            config = json.loads(row["config_json"])
        except Exception:
            config = {}
        cadence = _normalize_cadence(params.get("cadence")) if "cadence" in params and params["cadence"] is not None else row["cadence"]
        if params.get("clear_schedule"):
            config.pop("schedule", None)
            config["calendarConfigured"] = False
            schedule = None
        elif "schedule" in params and params["schedule"] is not None:
            schedule = params["schedule"]
            _validate_schedule(schedule)
            schedule = _normalize_schedule_dict(schedule)
            config["schedule"] = schedule
            if cadence in ("daily", "weekly"):
                config["calendarConfigured"] = True
        else:
            schedule = config.get("schedule")
        if cadence == "interval":
            if not schedule or (schedule.get("interval_minutes") is None and schedule.get("intervalMinutes") is None):
                raise ValueError("an interval schedule requires intervalMinutes")
        now = now_ms if now_ms is not None else self._now_ms()
        config["nextRunAt"] = _next_schedule_occurrence(schedule, cadence, now)
        if params.get("clear_workspace_path"):
            config.pop("workspacePath", None)
        elif "workspacePath" in params or "workspace_path" in params:
            ws = params.get("workspacePath") or params.get("workspace_path")
            if ws:
                config["workspacePath"] = str(self.canonical_project_root(ws))
            else:
                config.pop("workspacePath", None)
        if params.get("clear_permission_mode"):
            config.pop("permissionMode", None)
        elif "permissionMode" in params or "permission_mode" in params:
            pm = params.get("permissionMode") or params.get("permission_mode")
            if pm:
                config["permissionMode"] = pm
            else:
                config.pop("permissionMode", None)
        if params.get("clear_provider_model"):
            config.pop("providerId", None)
            config.pop("modelId", None)
        else:
            prov = params.get("providerId") or params.get("provider_id")
            mod = params.get("modelId") or params.get("model_id")
            if prov and mod:
                config["providerId"] = prov
                config["modelId"] = mod
            elif prov is None and mod is None and ("providerId" in params or "provider_id" in params):
                config.pop("providerId", None)
                config.pop("modelId", None)
        if params.get("clear_thinking_level"):
            config.pop("thinkingLevel", None)
        elif "thinkingLevel" in params or "thinking_level" in params:
            tl = params.get("thinkingLevel") or params.get("thinking_level")
            if tl:
                config["thinkingLevel"] = tl
            else:
                config.pop("thinkingLevel", None)
        if "sessionMode" in params or "session_mode" in params:
            sm = params.get("sessionMode") or params.get("session_mode")
            if sm:
                config["sessionMode"] = sm
        if "mode" in params:
            m = params["mode"]
            if m:
                config["mode"] = m
        title = str(params["title"]).strip()[:80] if "title" in params and params["title"] is not None else row["title"]
        prompt = str(params["prompt"]).strip() if "prompt" in params and params["prompt"] is not None else row["prompt"]
        enabled = (1 if params["enabled"] else 0) if "enabled" in params and params["enabled"] is not None else row["enabled"]
        config_json = json.dumps(config)
        with self._lock, self._connection:
            self._connection.execute(
                "UPDATE scheduled_tasks SET title = ?, prompt = ?, cadence = ?, enabled = ?, config_json = ?, updated_at = ? "
                "WHERE id = ?",
                (title, prompt, cadence, enabled, config_json, now, task_id),
            )
        return self.get_scheduled_task(task_id)

    def delete_scheduled_task(self, task_id: str) -> bool:
        if self.is_scheduled_task_running(task_id):
            raise ValueError("cannot delete a running task")
        with self._lock, self._connection:
            cursor = self._connection.execute(
                "DELETE FROM scheduled_tasks WHERE id = ?", (task_id,)
            )
            return cursor.rowcount > 0

    def is_scheduled_task_running(self, task_id: str) -> bool:
        with self._lock:
            row = self._connection.execute(
                "SELECT EXISTS(SELECT 1 FROM task_runs WHERE task_id = ? AND status = 'running')",
                (task_id,),
            ).fetchone()
            return bool(row[0]) if row else False

    def reschedule_task(self, task_id: str, now_ms: int) -> None:
        with self._lock, self._connection:
            row = self._connection.execute(
                "SELECT cadence, config_json FROM scheduled_tasks WHERE id = ?",
                (task_id,),
            ).fetchone()
            if not row:
                return
            try:
                config = json.loads(row["config_json"])
            except Exception:
                config = {}
            schedule = config.get("schedule")
            next_run = _next_schedule_occurrence(schedule, row["cadence"], now_ms)
            config["nextRunAt"] = next_run
            self._connection.execute(
                "UPDATE scheduled_tasks SET config_json = ? WHERE id = ?",
                (json.dumps(config), task_id),
            )

    def get_due_scheduled_tasks(self, now_ms: int | None = None) -> list[str]:
        now = now_ms if now_ms is not None else self._now_ms()
        tasks = self.list_scheduled_tasks()
        due_ids: list[str] = []
        for task in tasks:
            if not task["enabled"] or not task.get("schedule") or task["cadence"] == "manual":
                continue
            with self._lock:
                r = self._connection.execute(
                    "SELECT config_json FROM scheduled_tasks WHERE id = ?", (task["id"],)
                ).fetchone()
            if not r:
                continue
            try:
                config = json.loads(r["config_json"])
            except Exception:
                continue
            next_run = config.get("nextRunAt")
            if next_run is None or next_run > now:
                continue
            if now - next_run > 90_000 or self.is_scheduled_task_running(task["id"]):
                self.reschedule_task(task["id"], now)
            else:
                due_ids.append(task["id"])
        return due_ids

    def find_reusable_session(self, task_id: str, workspace_path: str | None) -> str | None:
        if workspace_path and Path(workspace_path).is_dir():
            target_path = str(self.canonical_project_root(workspace_path))
        else:
            target_path = str(self._database_path.parent)
        with self._lock:
            row = self._connection.execute(
                "SELECT r.session_id FROM task_runs r "
                "JOIN sessions s ON s.id = r.session_id "
                "WHERE r.task_id = ? AND r.session_id IS NOT NULL "
                "  AND (s.deleted_at_ms IS NULL OR s.deleted_at_ms = 0) "
                "  AND s.status != 'soft_deleted' "
                "  AND s.project_root = ? "
                "ORDER BY r.started_at DESC LIMIT 1",
                (task_id, target_path),
            ).fetchone()
            return row[0] if row else None

    def run_scheduled_task(
        self, task_id: str, automatic: bool = False, now_ms: int | None = None
    ) -> dict[str, Any]:
        now = now_ms if now_ms is not None else self._now_ms()
        task = self.get_scheduled_task(task_id)
        if not task:
            raise KeyError("SCHEDULE_NOT_FOUND")
        if self.is_scheduled_task_running(task_id):
            raise ValueError("SCHEDULE_ALREADY_RUNNING")
        if automatic:
            if not task["enabled"]:
                raise ValueError("SCHEDULE_NOT_DUE")
            due_ids = self.get_due_scheduled_tasks(now_ms=now)
            if task_id not in due_ids:
                raise ValueError("SCHEDULE_NOT_DUE")
            self.reschedule_task(task_id, now)
        mode = task.get("mode", "agent")
        if mode in ("plan", "spec"):
            raise ValueError("PLAN_REQUIRES_INTERACTIVE_SESSION")
        workspace_path = task.get("workspace_path")
        reused = None
        if task.get("session_mode") == "reuse":
            reused = self.find_reusable_session(task_id, workspace_path)
        starting_fresh = reused is None
        if reused:
            session_id = reused
        else:
            if workspace_path and Path(workspace_path).is_dir():
                root = str(self.canonical_project_root(workspace_path))
            else:
                root = str(self._database_path.parent)
            title = task["title"]
            perm = task.get("permission_mode") or ("ask" if automatic else "inherit")
            sess_record = self.create_session(
                project_root=root,
                title=title,
            )
            session_id = sess_record["id"] if isinstance(sess_record, dict) else sess_record["id"]
            if perm and perm != "inherit":
                with self._lock, self._connection:
                    self._connection.execute(
                        "UPDATE sessions SET permission_mode = ? WHERE id = ?",
                        (perm, session_id),
                    )
        run_id = str(uuid.uuid4())
        try:
            with self._lock, self._connection:
                self._connection.execute(
                    "UPDATE scheduled_tasks SET last_run_at = ?, updated_at = ? WHERE id = ?",
                    (now, now, task_id),
                )
                self._connection.execute(
                    "INSERT INTO task_runs (id, task_id, session_id, status, started_at) VALUES (?, ?, ?, 'running', ?)",
                    (run_id, task_id, session_id, now),
                )
        except Exception:
            if starting_fresh:
                try:
                    self.delete_session(session_id, mode="purge")
                except Exception:
                    pass
            raise
        refreshed_task = self.get_scheduled_task(task_id) or task
        return {
            "session_id": session_id,
            "prompt": task["prompt"],
            "run_id": run_id,
            "task": refreshed_task,
        }

    def finish_scheduled_task_run(
        self, run_id: str, status: str = "completed", error_code: str | None = None, now_ms: int | None = None
    ) -> bool:
        if status not in ("completed", "aborted", "error"):
            status = "completed"
        now = now_ms if now_ms is not None else self._now_ms()
        with self._lock, self._connection:
            cursor = self._connection.execute(
                "UPDATE task_runs SET status = ?, error_code = ?, ended_at = ? "
                "WHERE id = ? AND status = 'running'",
                (status, error_code, now, run_id),
            )
            return cursor.rowcount > 0

    def list_scheduled_task_runs(
        self, task_id: str | None = None, limit: int = 50, latest_per_task: bool = False
    ) -> list[dict[str, Any]]:
        limit = max(1, min(200, limit))
        with self._lock:
            if latest_per_task:
                rows = self._connection.execute(
                    "SELECT id, task_id, session_id, status, error_code, started_at, ended_at "
                    "FROM task_runs "
                    "WHERE rowid = ( "
                    "    SELECT rowid FROM task_runs AS newer "
                    "    WHERE newer.task_id = task_runs.task_id "
                    "    ORDER BY newer.started_at DESC, newer.id DESC "
                    "    LIMIT 1 "
                    ") "
                    "ORDER BY started_at DESC"
                ).fetchall()
            elif task_id:
                rows = self._connection.execute(
                    "SELECT id, task_id, session_id, status, error_code, started_at, ended_at "
                    "FROM task_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT ?",
                    (task_id, limit),
                ).fetchall()
            else:
                rows = self._connection.execute(
                    "SELECT id, task_id, session_id, status, error_code, started_at, ended_at "
                    "FROM task_runs ORDER BY started_at DESC LIMIT ?",
                    (limit,),
                ).fetchall()
            return [_task_run_dict_from_row(row) for row in rows]


PLAN_MAX_MARKDOWN_BYTES = 512 * 1024
PLAN_APPROVAL_TIMEOUT_MS = 30 * 60 * 1000


def _title_slug(value: str, fallback: str) -> str:
    slug: list[str] = []
    for ch in value.strip():
        if ch.isalnum():
            slug.append(ch.lower() if ch.isascii() else ch)
        elif slug and not slug[-1] == "-":
            slug.append("-")
        if len(slug) >= 64:
            break
    while slug and slug[-1] == "-":
        slug.pop()
    result = "".join(slug)
    return result if result else fallback


def _plan_filename(kind: str, title: str, now: datetime, suffix: int) -> str:
    slug = _title_slug(title, kind)
    stamp = now.strftime("%Y%m%d-%H%M")
    return f"{slug}-{stamp}.md" if suffix == 1 else f"{slug}-{stamp}-{suffix}.md"


def _publish_plan_artifact(workspace_root: Path, kind: str, title: str, markdown: str) -> tuple[dict[str, Any], Path]:
    bytes_data = markdown.encode("utf-8")
    if not bytes_data:
        raise ValueError("PLAN_INVALID_ARGUMENT")
    if len(bytes_data) > PLAN_MAX_MARKDOWN_BYTES:
        raise ValueError("PLAN_MARKDOWN_TOO_LARGE")
    root = workspace_root.resolve()
    if root.is_symlink() or not root.is_dir():
        raise ValueError("PLAN_WORKSPACE_REQUIRED")
    pi_dir = root / ".pi"
    if pi_dir.exists():
        if pi_dir.is_symlink() or not pi_dir.is_dir():
            raise ValueError("PLAN_ARTIFACT_PATH_UNSAFE")
    else:
        pi_dir.mkdir(parents=False, exist_ok=True)
        if pi_dir.is_symlink() or not pi_dir.is_dir():
            raise ValueError("PLAN_ARTIFACT_PATH_UNSAFE")
    kind_dir = pi_dir / kind
    if kind_dir.exists():
        if kind_dir.is_symlink() or not kind_dir.is_dir():
            raise ValueError("PLAN_ARTIFACT_PATH_UNSAFE")
    else:
        kind_dir.mkdir(parents=False, exist_ok=True)
        if kind_dir.is_symlink() or not kind_dir.is_dir():
            raise ValueError("PLAN_ARTIFACT_PATH_UNSAFE")
    now = datetime.now().astimezone()
    for suffix in range(1, 10001):
        filename = _plan_filename(kind, title, now, suffix)
        target_path = kind_dir / filename
        try:
            with open(target_path, "xb") as f:
                f.write(bytes_data)
                f.flush()
                os.fsync(f.fileno())
        except FileExistsError:
            continue
        except Exception:
            raise ValueError("PLAN_ARTIFACT_WRITE_FAILED")
        sha256 = hashlib.sha256(bytes_data).hexdigest()
        relative_path = f".pi/{kind}/{filename}"
        return {
            "relative_path": relative_path,
            "sha256": sha256,
            "size_bytes": len(bytes_data),
        }, target_path
    raise ValueError("PLAN_ARTIFACT_COLLISION_LIMIT")


def _verify_plan_artifact(workspace_root: Path, kind: str, artifact: dict[str, Any]) -> None:
    relative_path = artifact.get("relative_path", "")
    parts = Path(relative_path).parts
    if len(parts) != 3 or parts[0] != ".pi" or parts[1] != kind:
        raise ValueError("PLAN_ARTIFACT_PATH_UNSAFE")
    filename = parts[2]
    if not filename.endswith(".md") or "/" in filename or "\\" in filename or ".." in filename:
        raise ValueError("PLAN_ARTIFACT_PATH_UNSAFE")
    root = workspace_root.resolve()
    target_path = root / ".pi" / kind / filename
    if target_path.is_symlink() or not target_path.is_file():
        raise ValueError("PLAN_ARTIFACT_NOT_READY")
    try:
        target_path.resolve().relative_to(root)
    except ValueError:
        raise ValueError("PLAN_ARTIFACT_PATH_UNSAFE")
    try:
        data = target_path.read_bytes()
    except Exception:
        raise ValueError("PLAN_ARTIFACT_NOT_READY")
    if len(data) != artifact.get("size_bytes", 0):
        raise ValueError("PLAN_ARTIFACT_HASH_MISMATCH")
    if hashlib.sha256(data).hexdigest() != artifact.get("sha256", ""):
        raise ValueError("PLAN_ARTIFACT_HASH_MISMATCH")


def _proposal_dict_from_row(row: sqlite3.Row) -> dict[str, Any]:
    artifact = None
    if row["artifact_relative_path"] and row["artifact_sha256"] and row["artifact_size_bytes"] is not None:
        artifact = {
            "relative_path": row["artifact_relative_path"],
            "sha256": row["artifact_sha256"],
            "size_bytes": max(0, row["artifact_size_bytes"]),
        }
    created_iso = datetime.fromtimestamp(row["created_at"] / 1000, timezone.utc).isoformat().replace("+00:00", "Z")
    updated_iso = datetime.fromtimestamp(row["updated_at"] / 1000, timezone.utc).isoformat().replace("+00:00", "Z")
    expires_iso = datetime.fromtimestamp(row["expires_at"] / 1000, timezone.utc).isoformat().replace("+00:00", "Z") if row["expires_at"] else None
    resolved_iso = datetime.fromtimestamp(row["resolved_at"] / 1000, timezone.utc).isoformat().replace("+00:00", "Z") if row["resolved_at"] else None
    return {
        "id": row["request_id"],
        "session_id": row["session_id"],
        "turn_id": row["turn_id"],
        "tool_call_id": row["tool_call_id"],
        "kind": row["kind"] or "plan",
        "plan": row["plan_json"],
        "markdown": row["plan_json"],
        "title": row["title"],
        "question": row["question"],
        "status": row["status"],
        "created_at": created_iso,
        "updated_at": updated_iso,
        "expires_at": expires_iso,
        "resolved_at": resolved_iso,
        "action": row["action"],
        "target_permission_mode": row["target_permission_mode"],
        "error_code": row["error_code"],
        "artifact": artifact,
        "version": row["version"],
        "execution_id": row["execution_id"],
        "execution_state": row["execution_state"],
    }


def _execution_dict_from_proposal(proposal: dict[str, Any]) -> dict[str, Any] | None:
    if not proposal.get("execution_id") or not proposal.get("execution_state") or not proposal.get("artifact") or not proposal.get("target_permission_mode"):
        return None
    return {
        "id": proposal["execution_id"],
        "proposal_id": proposal["id"],
        "session_id": proposal["session_id"],
        "kind": proposal["kind"],
        "plan": proposal["plan"],
        "title": proposal["title"],
        "question": proposal["question"],
        "artifact": proposal["artifact"],
        "target_permission_mode": proposal["target_permission_mode"],
        "state": proposal["execution_state"],
    }


def _normalize_cadence(cadence: str | None) -> str:
    if cadence in CADENCES:
        return cadence
    return "manual"


def _normalize_schedule_dict(s: dict[str, Any] | None) -> dict[str, Any] | None:
    if not s:
        return None
    weekdays_list = [int(d) for d in s.get("weekdays") or ()]
    res = {
        "hour": int(s.get("hour", 0)),
        "minute": int(s.get("minute", 0)),
        "weekday": int(s.get("weekday", 0)),
        "weekdays": weekdays_list if len(weekdays_list) > 0 else None,
    }
    interval = s.get("interval_minutes") if s.get("interval_minutes") is not None else s.get("intervalMinutes")
    if interval is not None:
        res["interval_minutes"] = int(interval)
        res["intervalMinutes"] = int(interval)
    return res


def _validate_schedule(schedule: dict[str, Any] | None) -> None:
    if schedule is None:
        return
    hour = int(schedule.get("hour", 0))
    minute = int(schedule.get("minute", 0))
    weekday = int(schedule.get("weekday", 0))
    if hour < 0 or hour > 23 or minute < 0 or minute > 59 or weekday < 0 or weekday > 6:
        raise ValueError("invalid schedule time or weekday")
    weekdays = schedule.get("weekdays")
    if weekdays is not None and len(weekdays) > 0:
        if len(weekdays) > 7 or any(int(d) < 0 or int(d) > 6 for d in weekdays) or len(set(weekdays)) != len(weekdays):
            raise ValueError("weekdays must contain unique days from 0 to 6")
    interval = schedule.get("interval_minutes") if schedule.get("interval_minutes") is not None else schedule.get("intervalMinutes")
    if interval is not None:
        if int(interval) < 5 or int(interval) > 1440:
            raise ValueError("intervalMinutes must be between 5 and 1440")


def _validate_execution_input(params: dict[str, Any]) -> None:
    thinking = params.get("thinkingLevel") or params.get("thinking_level")
    if thinking is not None and thinking not in ("none", "low", "medium", "high", "off"):
        raise ValueError("thinkingLevel must be a supported session thinking level or null")
    perm = params.get("permissionMode") or params.get("permission_mode")
    if perm is not None and perm not in ("ask", "accept-edits", "auto", "inherit"):
        raise ValueError("permissionMode must be ask, accept-edits, auto, or null")
    provider = params.get("providerId") or params.get("provider_id")
    model = params.get("modelId") or params.get("model_id")
    if provider is not None or model is not None:
        paired_null = provider is None and model is None
        paired_text = (
            isinstance(provider, str) and bool(provider.strip()) and len(provider) <= 256
            and isinstance(model, str) and bool(model.strip()) and len(model) <= 256
        )
        if not paired_null and not paired_text:
            raise ValueError("providerId and modelId must be nonempty strings together, or both null")
    session_mode = params.get("sessionMode") or params.get("session_mode")
    if session_mode is not None and session_mode not in ("perRun", "reuse"):
        raise ValueError("sessionMode must be perRun, reuse, or null")


def _validate_import_execution_input(params: dict[str, Any]) -> bool:
    try:
        _validate_execution_input(params)
    except (TypeError, ValueError):
        return False
    return True


def _next_schedule_occurrence(
    schedule: dict[str, Any] | None, cadence: str, after_ms: int
) -> int | None:
    if not schedule or cadence not in ("hourly", "interval", "daily", "weekly"):
        return None
    hour = int(schedule.get("hour", 0))
    minute = int(schedule.get("minute", 0))
    weekday = int(schedule.get("weekday", 0))
    weekdays = schedule.get("weekdays")
    interval = schedule.get("interval_minutes") if schedule.get("interval_minutes") is not None else schedule.get("intervalMinutes")
    if hour < 0 or hour > 23 or minute < 0 or minute > 59 or weekday < 0 or weekday > 6:
        return None
    if weekdays is not None:
        if not weekdays or len(weekdays) > 7 or any(int(d) < 0 or int(d) > 6 for d in weekdays) or len(set(weekdays)) != len(weekdays):
            return None
    if interval is not None and (int(interval) < 5 or int(interval) > 1440):
        return None
    if cadence == "hourly":
        return after_ms + 3_600_000
    if cadence == "interval":
        if interval is None:
            return None
        return after_ms + int(interval) * 60_000

    target_weekdays = set(weekdays) if weekdays is not None else {weekday}
    cur = datetime.fromtimestamp(after_ms / 1000.0).astimezone()
    target_today = cur.replace(hour=hour, minute=minute, second=0, microsecond=0)
    target_today_ms = int(target_today.timestamp() * 1000)
    if target_today_ms > after_ms:
        if cadence == "daily" or (cadence == "weekly" and target_today.weekday() in target_weekdays):
            return target_today_ms
    for day_offset in range(1, 9):
        next_day = (cur + timedelta(days=day_offset)).replace(hour=hour, minute=minute, second=0, microsecond=0)
        if cadence == "daily" or (cadence == "weekly" and next_day.weekday() in target_weekdays):
            return int(next_day.timestamp() * 1000)
    return None


def _ms_to_iso(ms: int | None) -> str | None:
    if ms is None:
        return None
    return datetime.fromtimestamp(ms / 1000.0, timezone.utc).isoformat().replace("+00:00", "Z")


def _task_dict_from_row(row: sqlite3.Row) -> dict[str, Any]:
    try:
        config = json.loads(row["config_json"])
    except Exception:
        config = {}
    return {
        "id": row["id"],
        "title": row["title"],
        "prompt": row["prompt"],
        "cadence": row["cadence"],
        "mode": config.get("mode", "agent"),
        "enabled": bool(row["enabled"]),
        "created_at": _ms_to_iso(row["created_at"]),
        "updated_at": _ms_to_iso(row["updated_at"]),
        "last_run_at": _ms_to_iso(row["last_run_at"]),
        "schedule": _normalize_schedule_dict(config.get("schedule")),
        "next_run_at": _ms_to_iso(config.get("nextRunAt")),
        "workspace_path": config.get("workspacePath"),
        "permission_mode": config.get("permissionMode"),
        "provider_id": config.get("providerId"),
        "model_id": config.get("modelId"),
        "thinking_level": config.get("thinkingLevel"),
        "session_mode": config.get("sessionMode", "perRun"),
    }


def _task_run_dict_from_row(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "task_id": row["task_id"],
        "session_id": row["session_id"],
        "status": row["status"],
        "error_code": row["error_code"],
        "started_at": _ms_to_iso(row["started_at"]),
        "ended_at": _ms_to_iso(row["ended_at"]),
    }
