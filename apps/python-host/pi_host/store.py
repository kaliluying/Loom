from __future__ import annotations
from datetime import datetime, timezone, timedelta

import hashlib
import json
import os
import secrets
import sqlite3
import stat
import threading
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

MAX_PENDING_EVENTS = 512
MAX_EVENT_PAYLOAD_BYTES = 4_096
MAX_PROJECT_GROUP_NAME_CHARS = 80
MAX_PROJECT_GROUP_INSTRUCTIONS_BYTES = 32 * 1024
MAX_PROJECT_MEMORY_BYTES = 32 * 1024
MAX_PROJECT_GROUP_IMPORT_BYTES = 8 * 1024 * 1024
SCHEMA_VERSION = 16
TURN_LEASE_DURATION_MS = 30_000
MAX_QUEUED_TURNS_PER_SESSION = 8
ACTIVE_TURN_STATUSES = ("running", "cancellation_requested")
CADENCES = ("manual", "hourly", "interval", "daily", "weekly")
TASK_PERMISSION_MODES = ("ask", "accept-edits", "auto", "inherit")
TASK_SESSION_MODES = ("perRun", "reuse")


class HostStore:
    """Owns the first-slice durable state and its event revision."""

    def __init__(
        self,
        db_path: Path,
        *,
        now_ms: Callable[[], int] | None = None,
        lease_duration_ms: int = TURN_LEASE_DURATION_MS,
        protected_paths: tuple[Path, ...] = (),
        database_locked: bool = False,
    ) -> None:
        db_path.parent.mkdir(parents=True, exist_ok=True)
        self._connection = sqlite3.connect(db_path, check_same_thread=False)
        self._connection.row_factory = sqlite3.Row
        database = db_path.resolve()
        self._database_path = database
        self.secrets = SecretStore(database.parent)
        self._protected_paths = (
            database, Path(f"{database}-wal"), Path(f"{database}-shm"), Path(f"{database}.lock"),
            Path(f"{database}.artifacts"), database.parent / "artifacts", database.parent / "secrets", *protected_paths,
        )
        self._edit_registers: dict[str, dict[str, list[str]]] = {}
        self._lock = threading.RLock()
        self._clock = now_ms or self._now_ms
        if lease_duration_ms <= 0:
            raise ValueError("lease_duration_ms must be positive")
        self._lease_duration_ms = lease_duration_ms
        from pi_host.upgrade import is_rust_database, upgrade_rust_database, SUPPORTED_RUST_VERSIONS

        init_version = self._connection.execute("PRAGMA user_version").fetchone()[0]
        init_tables = {
            row[0] for row in self._connection.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
            )
        }
        is_rust, rust_ver = is_rust_database(init_version, init_tables, self._connection)
        if is_rust:
            if rust_ver not in SUPPORTED_RUST_VERSIONS:
                self._connection.close()
                raise ValueError(f"unsupported database schema version: {rust_ver}")
            self._connection.close()
            upgrade_rust_database(database, acquire_lock=not database_locked)
            self._connection = sqlite3.connect(database, check_same_thread=False)
            self._connection.row_factory = sqlite3.Row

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
            "host_migrations",
        }
        turn_tables = {"turns", "turn_messages", "turn_usage", "turn_notifications"}
        allowed_tables = base_tables | project_tables | turn_tables | {
            "tasks", "artifacts", "workspace_snapshots", "providers", "credentials",
            "mcp_servers", "session_compactions", "plan_approvals", "scheduled_tasks", "task_runs", "migration_checkpoints", "kv"
        }
        if version not in (0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, SCHEMA_VERSION) or tables - allowed_tables:
            self._connection.close()
            raise ValueError("database is not a supported Python Host schema")
        if version in (3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, SCHEMA_VERSION) and (project_tables - {"project_group_session_roots", "host_migrations"} | turn_tables) - tables:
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
            CREATE TABLE IF NOT EXISTS host_migrations (
                migration_id TEXT PRIMARY KEY,
                completed_at_ms INTEGER NOT NULL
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
                PRIMARY KEY (turn_id, sequence)
            );
            CREATE TABLE IF NOT EXISTS turn_usage (
                turn_id TEXT PRIMARY KEY REFERENCES turns(id),
                usage_json TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS turn_notifications (
                turn_id TEXT PRIMARY KEY REFERENCES turns(id),
                notification_json TEXT NOT NULL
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
        if version == 3:
            columns = {
                row[1] for row in self._connection.execute("PRAGMA table_info(turns)")
            }
            if "task_id" not in columns:
                self._connection.execute("ALTER TABLE turns ADD COLUMN task_id TEXT")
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
        if version == 8:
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
        if version in (0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15):
            self._connection.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
        self._connection.commit()
        self._recover_running_turns()
        self._recover_plan_approvals()
        self._recover_scheduled_runs()

    @staticmethod
    def _now_ms() -> int:
        import time

        return int(time.time() * 1000)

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

    @staticmethod
    def canonical_project_root(raw: str) -> Path:
        if not raw or "\x00" in raw:
            raise ValueError("project_root must be a non-empty path")
        root = Path(raw).expanduser().resolve(strict=True)
        if not root.is_dir():
            raise ValueError("project_root must be a directory")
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

    def import_project_groups(
        self,
        migration_id: str,
        groups: list[dict[str, Any]],
        session_roots: list[str],
    ) -> dict[str, Any]:
        """Import the legacy Host snapshot once without replacing Python state."""
        if not migration_id or len(migration_id) > 128:
            raise ValueError("migration_id is invalid")
        if not isinstance(groups, list) or not isinstance(session_roots, list):
            raise ValueError("project group import payload is invalid")
        normalized_session_roots = {
            str(self._stored_project_path(path)) for path in session_roots
        }
        normalized_groups: list[dict[str, Any]] = []
        seen_roots: set[str] = set()
        for group in groups:
            if not isinstance(group, dict):
                raise ValueError("project group import entry is invalid")
            group_id = str(group.get("id", "")).strip()
            name = str(group.get("name", "")).strip()
            roots = group.get("roots")
            if not group_id or len(group_id) > 256 or not name:
                raise ValueError("project group import identity is invalid")
            if not isinstance(roots, list) or not roots:
                raise ValueError("project group import requires roots")
            normalized_roots: list[dict[str, Any]] = []
            for position, root in enumerate(roots):
                if not isinstance(root, dict):
                    raise ValueError("project group import root is invalid")
                path = str(self._stored_project_path(str(root.get("path", ""))))
                if path in seen_roots:
                    raise ValueError(f"duplicate project group root: {path}")
                seen_roots.add(path)
                normalized_roots.append({
                    "path": path,
                    "name": str(root.get("name") or self._project_display_name(path)),
                    "position": position,
                })
            primary = str(self._stored_project_path(str(group.get("primaryPath", ""))))
            if normalized_roots[0]["path"] != primary:
                raise ValueError("project group primary root must be first")
            detached = group.get("detachedPaths", [])
            if not isinstance(detached, list) or not all(isinstance(path, str) for path in detached):
                raise ValueError("project group detached roots are invalid")
            memory = group.get("memory", self._memory_default())
            instructions = group.get("instructions", "")
            if not isinstance(memory, dict) or not isinstance(instructions, str):
                raise ValueError("project group settings are invalid")
            memory_json = self._json(memory)
            if len(memory_json.encode()) > MAX_PROJECT_MEMORY_BYTES * 4:
                raise ValueError("project memory import is too large")
            if len(instructions.encode()) > MAX_PROJECT_GROUP_INSTRUCTIONS_BYTES:
                raise ValueError("project instructions import is too large")
            normalized_groups.append({
                "id": group_id,
                "name": name,
                "primaryPath": primary,
                "roots": normalized_roots,
                "createdAt": int(group.get("createdAt", 0)),
                "updatedAt": int(group.get("updatedAt", 0)),
                "pinned": bool(group.get("pinned", False)),
                "lastOpenedAt": int(group.get("lastOpenedAt", 0)),
                "legacy": bool(group.get("legacy", False)),
                "detachedPaths": [str(self._stored_project_path(path)) for path in detached],
                "memory": memory,
                "instructions": instructions,
                "memoryJson": memory_json,
            })
        import_size = len(self._json({
            "groups": normalized_groups,
            "sessionRoots": sorted(normalized_session_roots),
        }).encode())
        if import_size > MAX_PROJECT_GROUP_IMPORT_BYTES:
            raise ValueError(f"project group import exceeds {MAX_PROJECT_GROUP_IMPORT_BYTES} bytes")
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            completed = self._connection.execute(
                "SELECT 1 FROM host_migrations WHERE migration_id = ?", (migration_id,)
            ).fetchone()
            if completed is not None:
                self._replace_project_group_session_roots(normalized_session_roots)
                return {"imported": 0, "alreadyComplete": True}
            imported = 0
            for group in normalized_groups:
                existing = self._connection.execute(
                    "SELECT 1 FROM project_groups WHERE id = ?", (group["id"],)
                ).fetchone()
                if existing is not None:
                    settings = self._connection.execute(
                        "SELECT memory_json, instructions FROM project_group_settings WHERE group_id = ?",
                        (group["id"],),
                    ).fetchone()
                    existing_value = self._group_record(group["id"])
                    existing_value["memory"] = json.loads(settings["memory_json"]) if settings else self._memory_default()
                    existing_value["instructions"] = settings["instructions"] if settings else ""
                    incoming_value = {
                        key: group[key]
                        for key in (
                            "id", "name", "primaryPath", "roots", "createdAt", "updatedAt",
                            "pinned", "lastOpenedAt", "legacy", "detachedPaths", "memory", "instructions",
                        )
                    }
                    if existing_value != incoming_value:
                        raise ValueError(f"project group import conflicts with existing id: {group['id']}")
                    continue
                if existing is None:
                    for root in group["roots"]:
                        owner = self._connection.execute(
                            "SELECT group_id FROM project_group_roots WHERE path = ?",
                            (root["path"],),
                        ).fetchone()
                        if owner is not None and owner["group_id"] != group["id"]:
                            raise ValueError(f"folder already belongs to a project group: {root['path']}")
                    self._connection.execute(
                        "INSERT INTO project_groups "
                        "(id, name, primary_path, created_at_ms, updated_at_ms, pinned, "
                        "last_opened_at_ms, detached_paths_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                        (
                            group["id"], group["name"], group["primaryPath"],
                            group["createdAt"], group["updatedAt"], int(group["pinned"]),
                            group["lastOpenedAt"], self._json(group["detachedPaths"]),
                        ),
                    )
                    self._connection.executemany(
                        "INSERT INTO project_group_roots(group_id, path, name, position) VALUES (?, ?, ?, ?)",
                        [
                            (group["id"], root["path"], root["name"], root["position"])
                            for root in group["roots"]
                        ],
                    )
                    self._connection.execute(
                        "INSERT INTO project_group_settings(group_id, memory_json, instructions, updated_at_ms) "
                        "VALUES (?, ?, ?, ?)",
                        (group["id"], group["memoryJson"], group["instructions"], group["updatedAt"]),
                    )
                    imported += 1
            self._replace_project_group_session_roots(normalized_session_roots)
            self._connection.execute(
                "INSERT INTO host_migrations(migration_id, completed_at_ms) VALUES (?, ?)",
                (migration_id, self._now_ms()),
            )
            return {"imported": imported, "alreadyComplete": False}

    def _replace_project_group_session_roots(self, paths: set[str]) -> None:
        self._connection.execute("DELETE FROM project_group_session_roots")
        self._connection.executemany(
            "INSERT INTO project_group_session_roots(path) VALUES (?)",
            [(path,) for path in sorted(paths)],
        )

    def close(self) -> None:
        with self._lock:
            self._connection.close()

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

    def create_session(
        self, project_root: str, title: str, idempotency_key: str = ""
    ) -> sqlite3.Row | dict[str, Any]:
        if len(title) > 256:
            raise ValueError("session title must not exceed 256 characters")
        root = self.canonical_project_root(project_root)
        title = title or "Untitled session"
        request_hash = self._command_request_hash(
            idempotency_key,
            {"operation": "CreateSession", "projectRoot": str(root), "title": title},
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
                (session_id, str(root), title, "active", now, now),
            )
            self._append_event(
                "session.created",
                session_id,
                {"projectRoot": str(root), "title": title},
            )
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
                "SELECT s.*, EXISTS (SELECT 1 FROM task_runs r WHERE r.session_id = s.id) AS scheduled_run "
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
        EXISTS (SELECT 1 FROM task_runs r WHERE r.session_id = sessions.id) AS scheduled_run FROM sessions WHERE 1=1"""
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
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            previous = self._command_result(idempotency_key, request_hash, session_id=session_id)
            if previous is not None:
                return previous
            session = self.get_session(session_id, include_deleted=True)
            active_turn = self._connection.execute(
                "SELECT id FROM turns WHERE session_id = ? AND status IN ('running', 'cancellation_requested')",
                (session_id,),
            ).fetchone()
            if active_turn is not None:
                raise RuntimeError("Cannot delete session with active turn")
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
                self._append_event(
                    "session.deleted",
                    session_id,
                    {"sessionId": session_id, "mode": "trash"},
                )
            else:
                self._artifacts.drop_session_artifacts(session_id)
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
            sql = ("SELECT sessions.*, EXISTS (SELECT 1 FROM task_runs r WHERE r.session_id = sessions.id) AS scheduled_run "
                   "FROM sessions WHERE status != 'soft_deleted'")
            if "deleted_at_ms" in session_cols:
                sql += " AND (deleted_at_ms IS NULL OR deleted_at_ms = 0)"
            if not include_archived:
                sql += " AND status != 'archived'"
            sql += " ORDER BY updated_at_ms DESC, created_at_ms DESC, id ASC"
            candidate_sessions = self._connection.execute(sql).fetchall()

            hits = []
            for session in candidate_sessions:
                title = session["title"]
                project_root = session["project_root"]
                project_name = self._project_display_name(project_root)
                metadata_match = (q_lower in title.lower()) or (q_lower in project_name.lower())

                msg_rows = self._connection.execute(
                    """SELECT tm.message_json FROM turn_messages tm
                       JOIN turns t ON t.id = tm.turn_id
                       WHERE t.session_id = ?
                       ORDER BY t.created_at_ms ASC, tm.sequence ASC""",
                    (session["id"],),
                ).fetchall()

                matching_messages = []
                for msg_row in msg_rows:
                    try:
                        msg_obj = json.loads(msg_row[0])
                    except Exception:
                        continue
                    role = msg_obj.get("role", "")
                    content = msg_obj.get("content", "")
                    text = ""
                    if isinstance(content, str):
                        text = content
                    elif isinstance(content, list):
                        text = " ".join(
                            part.get("text", "") for part in content if isinstance(part, dict) and "text" in part
                        )
                    if q_lower in text.lower():
                        pos = text.lower().find(q_lower)
                        budget = 180
                        start = max(0, pos - budget // 3)
                        end = min(len(text), max(start + budget, pos + len(query)))
                        snippet = f"{'…' if start > 0 else ''}{text[start:end]}{'…' if end < len(text) else ''}"
                        created_at = msg_obj.get("createdAt") or (
                            datetime.fromtimestamp(session["created_at_ms"] / 1000.0, timezone.utc).isoformat()
                        )
                        matching_messages.append({
                            "messageId": str(msg_obj.get("id", "")),
                            "role": role,
                            "createdAt": created_at,
                            "snippet": snippet,
                        })

                message_count = len(matching_messages)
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
            query = (
                "SELECT * FROM providers ORDER BY created_at_ms ASC"
                if include_disabled
                else "SELECT * FROM providers WHERE enabled = 1 ORDER BY created_at_ms ASC"
            )
            rows = self._connection.execute(query).fetchall()
            return [self._provider_from_row(r) for r in rows]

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

    def set_setting(self, key: str, value: Any, ns: str = "app") -> None:
        with self._lock, self._connection:
            now = self._clock()
            self._connection.execute(
                """
                INSERT OR REPLACE INTO kv (ns, key, value_json, updated_at)
                VALUES (?, ?, ?, ?)
                """,
                (ns, key, json.dumps(value, separators=(",", ":")), now),
            )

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

    def list_compactions(self, session_id: str) -> list[dict[str, Any]]:
        with self._lock:
            self.get_session(session_id)
            rows = self._connection.execute(
                """
                SELECT * FROM session_compactions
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

    def get_session_detail(self, session_id: str) -> dict[str, Any]:
        session = self.get_session(session_id)
        compactions = self.list_compactions(session_id)
        return {
            **dict(session),
            "messages": [json.loads(row["message_json"]) for row in self.transcript(session_id)],
            "compactions": compactions,
            "compaction": compactions[-1] if compactions else None,
        }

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
                "operation": "BeginTurn",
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
            usage_json = self._json(usage) if usage is not None else None
            notification_json = self._json(notification) if notification is not None else None
            now = self._clock()
            for sequence, message in enumerate(messages):
                self._connection.execute(
                    "INSERT INTO turn_messages(turn_id, sequence, message_json) VALUES (?, ?, ?)",
                    (turn_id, sequence, self._json(message)),
                )
            if usage_json is not None:
                self._connection.execute(
                    "INSERT INTO turn_usage(turn_id, usage_json) VALUES (?, ?)", (turn_id, usage_json)
                )
            if notification_json is not None:
                self._connection.execute(
                    "INSERT INTO turn_notifications(turn_id, notification_json) VALUES (?, ?)",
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
            return result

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
        root = self.canonical_project_root(project_root)
        request_hash = self._command_request_hash(
            idempotency_key,
            {
                "operation": "GrantCapability", "sessionId": session_id,
                "projectRoot": str(root), "capability": capability,
                "capabilityClass": capability_class,
            },
        )
        failure = None
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            previous = self._command_result(idempotency_key, request_hash)
            if previous is not None:
                return previous
            try:
                session = self.get_session(session_id)
                if str(root) != session["project_root"]:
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
                root = self.canonical_project_root(project_root)
                if str(root) != session["project_root"]:
                    raise PermissionError("capability revocation project does not match session")
                if not grant_id or len(grant_id) > 256:
                    raise ValueError("grant_id must contain 1 to 256 characters")
                row = self._connection.execute(
                    "SELECT * FROM capability_grants WHERE id = ? AND session_id = ? AND project_root = ?",
                    (grant_id, session_id, str(root)),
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
                    session["project_root"], tool_name, args, cancelled, self._protected_paths,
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
                root = Path(session["project_root"])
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
