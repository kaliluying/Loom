from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import os
import signal
import sqlite3
import stat
import subprocess
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable

from .admission import AdmissionMixin
from .artifacts import ArtifactStore
from .background_tasks import BackgroundTaskMixin
from .capabilities import (
    CAPABILITY_TOOLS,
    MAX_CAPABILITY_DESCRIPTION_CHARS,
    MAX_SUBAGENT_BYTES,
    CapabilityMixin,
    _capability_enabled,
    _capability_list_value,
    _capability_root,
    _clip,
    _parse_capability_document,
    _read_capability_document,
    _slug,
)
from .collaboration import CollaborationMixin
from .events import EventMixin
from .mcp_servers import McpServerMixin
from .plans import PLAN_APPROVAL_TIMEOUT_MS, PlanMixin
from .plugins import PluginStore
from .project_groups import ProjectGroupMixin
from .providers import ProviderMixin
from .rpc import DesktopRpcMixin
from .scheduled import ScheduledTaskMixin
from .schema import SCHEMA_VERSION, create_schema, ensure_indexes, validate_schema
from .secrets import SecretStore
from .sessions import SessionMixin
from .settings import SettingMixin
from .task_leases import TaskLeaseMixin
from .tool_execution import ToolExecutionMixin
from .turn_messages import TurnMessageMixin
from .turn_queue import TurnQueueMixin
from .turns import MAX_QUEUED_TURNS_PER_SESSION, TurnMixin
from .workspace_edit import execute_edit
from .workspace_shell import execute_shell
from .workspace_write import execute_write
from .worktrees import WorktreeError, WorktreeMixin

TURN_LEASE_DURATION_MS = 30_000
TASK_SESSION_MODES = ("perRun", "reuse")
MAX_SUBAGENTS = 64

__all__ = [
    "HostStore",
    "MAX_QUEUED_TURNS_PER_SESSION",
    "PLAN_APPROVAL_TIMEOUT_MS",
    "SCHEMA_VERSION",
    "WorktreeError",
]


class HostStore(
    AdmissionMixin,
    ScheduledTaskMixin,
    PlanMixin,
    ToolExecutionMixin,
    McpServerMixin,
    TaskLeaseMixin,
    CapabilityMixin,
    CollaborationMixin,
    WorktreeMixin,
    DesktopRpcMixin,
    SessionMixin,
    TurnMessageMixin,
    TurnMixin,
    ProviderMixin,
    ProjectGroupMixin,
    BackgroundTaskMixin,
    TurnQueueMixin,
    EventMixin,
    SettingMixin,
):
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
        desktop_data_dir = Path(os.environ.get("LOOM_DATA_DIR", str(self._data_dir))).expanduser()
        self._desktop_data_dir = desktop_data_dir.resolve()
        builtin_plugins_dir = os.environ.get("LOOM_BUILTIN_PLUGINS_DIR", "").strip()
        self._plugins = PluginStore(
            desktop_data_dir,
            Path(builtin_plugins_dir) if builtin_plugins_dir else None,
        )
        self.secrets = SecretStore(database.parent)
        self._protected_paths = (
            database,
            Path(f"{database}-wal"),
            Path(f"{database}-shm"),
            Path(f"{database}.lock"),
            Path(f"{database}.artifacts"),
            database.parent / "artifacts",
            database.parent / "secrets",
            *protected_paths,
        )
        self._edit_registers: dict[str, dict[str, list[str]]] = {}
        self._background_tasks: dict[str, dict[str, Any]] = {}
        self._worktree_setup_procs: dict[str, Any] = {}
        self._worktree_setup_threads: set[threading.Thread] = set()
        self._closed = False
        self._background_lock = threading.RLock()
        self._lock = threading.RLock()
        self._clock = now_ms or self._now_ms
        self._event_notifier: Callable[[str], None] | None = None
        if lease_duration_ms <= 0:
            raise ValueError("lease_duration_ms must be positive")
        self._lease_duration_ms = lease_duration_ms

        version = validate_schema(self._connection)
        self._connection.executescript(
            """
            PRAGMA journal_mode = WAL;
            PRAGMA foreign_keys = ON;
            PRAGMA synchronous = NORMAL;
            PRAGMA cache_size = -32000;
            PRAGMA temp_store = MEMORY;
            PRAGMA mmap_size = 268435456;
            PRAGMA busy_timeout = 5000;
            """
        )
        needs_migration = version < SCHEMA_VERSION
        if needs_migration:
            create_schema(self._connection)
            turn_columns = {
                row[1] for row in self._connection.execute("PRAGMA table_info(turns)")
            }
            if "task_id" not in turn_columns:
                self._connection.execute("ALTER TABLE turns ADD COLUMN task_id TEXT")

            message_columns = {
                row[1] for row in self._connection.execute("PRAGMA table_info(turn_messages)")
            }
            missing_search = "search_text" not in message_columns
            missing_message_id = "message_id" not in message_columns
            if missing_search:
                self._connection.execute("ALTER TABLE turn_messages ADD COLUMN search_text TEXT")
            if missing_message_id:
                self._connection.execute("ALTER TABLE turn_messages ADD COLUMN message_id TEXT")
            if missing_search or missing_message_id:
                for row in self._connection.execute(
                    "SELECT rowid, message_json, search_text, message_id FROM turn_messages"
                ).fetchall():
                    try:
                        message = json.loads(row["message_json"])
                    except (TypeError, ValueError, json.JSONDecodeError):
                        continue
                    if not isinstance(message, dict):
                        continue
                    next_search = self._search_text(message) if missing_search else row["search_text"]
                    msg_id = message.get("id")
                    next_msg_id = (
                        msg_id if (missing_message_id and isinstance(msg_id, str)) else row["message_id"]
                    )
                    self._connection.execute(
                        "UPDATE turn_messages SET search_text = ?, message_id = ? WHERE rowid = ?",
                        (next_search, next_msg_id, row["rowid"]),
                    )

            provider_columns = {
                row[1] for row in self._connection.execute("PRAGMA table_info(providers)")
            }
            if "owner_plugin_id" not in provider_columns:
                self._connection.execute("ALTER TABLE providers ADD COLUMN owner_plugin_id TEXT")

            notification_columns = {
                row[1] for row in self._connection.execute("PRAGMA table_info(turn_notifications)")
            }
            if "read_at" not in notification_columns:
                self._connection.execute("ALTER TABLE turn_notifications ADD COLUMN read_at INTEGER")

            if version in (1, 2):
                self._migrate_v1_project_groups()

        self._artifacts = ArtifactStore(
            db_path.parent / f"{db_path.name}.artifacts",
            self._connection,
            legacy_directory=db_path.parent / "artifacts",
            ensure_schema=needs_migration,
        )

        if needs_migration:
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

            ensure_indexes(self._connection)
            self._connection.execute("DROP TABLE IF EXISTS host_migrations")
            self._connection.execute("DROP TABLE IF EXISTS migration_checkpoints")
            self._connection.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
            self._connection.commit()

        self._recover_running_turns()
        self._recover_collaboration()
        self._recover_plan_approvals()
        self._recover_provider_secrets()
        self._recover_scheduled_runs()
        self._recover_orphaned_worktrees()

    def set_event_notifier(self, callback: Callable[[str], None] | None) -> None:
        self._event_notifier = callback

    @staticmethod
    def _now_ms() -> int:
        return int(time.time() * 1000)

    @staticmethod
    def _json(value: object) -> str:
        if isinstance(value, sqlite3.Row):
            value = dict(value)
        return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)

    @staticmethod
    def _id(prefix: str) -> str:
        return f"{prefix}_{uuid.uuid4().hex}"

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

    def _scheduled_scratch_dir(self) -> Path:
        root = self._data_dir / "scheduled-scratch"
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        return root

    def close(self) -> None:
        self._closed = True
        with self._background_lock:
            for task in self._background_tasks.values():
                process = task["process"]
                if process.poll() is None:
                    try:
                        os.killpg(process.pid, signal.SIGTERM)
                    except (OSError, ProcessLookupError):
                        process.kill()
        self._close_worktree_setups()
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

    @staticmethod
    def _git(path: Path, args: list[str], *, timeout: float = 30.0) -> subprocess.CompletedProcess[str]:
        try:
            return subprocess.run(
                ["git", *args],
                cwd=path,
                text=True,
                capture_output=True,
                timeout=timeout,
                check=False,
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

    @staticmethod
    def _repo_key(toplevel: str) -> str:
        name = Path(toplevel).name or "repo"
        safe = "".join(char if char.isascii() and (char.isalnum() or char in "-_") else "-" for char in name)[:24]
        digest = hashlib.sha256(toplevel.encode()).hexdigest()[:8]
        return f"{safe or 'repo'}-{digest}"

    def _subagent_records(self) -> list[dict[str, Any]]:
        root = _capability_root("global", "", "subagents")
        records: list[dict[str, Any]] = []
        for path in sorted(root.glob("*.md")) if root.is_dir() else []:
            raw = _read_capability_document(path, MAX_SUBAGENT_BYTES)
            if raw is None:
                continue
            front, body = _parse_capability_document(raw)
            if not body.strip():
                continue
            name = _slug(front.get("name") or path.stem, 40)
            description = _clip(front.get("description", ""), MAX_CAPABILITY_DESCRIPTION_CHARS)
            tools = _capability_list_value(front.get("tools")) or ["Read", "Glob", "Grep"]
            tools = [
                tool
                if tool.lower() == "inherit"
                else next((known for known in CAPABILITY_TOOLS if known.lower() == tool.lower()), "")
                for tool in tools
            ]
            tools = list(dict.fromkeys(tool for tool in tools if tool))
            if not name or not description or not tools:
                continue
            updated = datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat()
            records.append({
                "id": name,
                "name": name,
                "level": "global",
                "description": description,
                "enabled": _capability_enabled("subagents", "global", name),
                "scope": {"mode": "global", "projects": []},
                "tools": tools,
                "model": front.get("model") or None,
                "fallbackModels": _capability_list_value(front.get("fallbackmodels")),
                "thinkingLevel": (front.get("thinkinglevel") or "").lower() or None,
                "maxTokens": int(front["maxtokens"]) if front.get("maxtokens", "").isdigit() and int(front["maxtokens"]) > 0 else None,
                "path": str(path),
                "sizeBytes": len(raw.encode()),
                "createdAt": updated,
                "updatedAt": updated,
            })
        return sorted(records, key=lambda item: item["name"])

    def _mark_review_rolled_back(self, session_id: str, message_id: str) -> None:
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            before = self._session_messages(session_id)
            rows = self._connection.execute(
                "SELECT tm.turn_id, tm.sequence, tm.message_json FROM turn_messages tm "
                "JOIN turns t ON t.id = tm.turn_id "
                "WHERE t.session_id = ? AND (tm.message_id = ? OR tm.message_id IS NULL)",
                (session_id, message_id),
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
                    "UPDATE turn_messages SET message_json = ?, search_text = ?, message_id = ? WHERE turn_id = ? AND sequence = ?",
                    (self._json(message), self._search_text(message), message_id, row["turn_id"], row["sequence"]),
                )
            self._invalidate_session_compactions(
                session_id, before, self._session_messages(session_id)
            )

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

    @staticmethod
    def _audit_payload(
        session: sqlite3.Row,
        decision: str,
        outcome: str,
        *,
        principal: str = "electron-main",
        capability: str = "read",
    ) -> dict[str, Any]:
        return {
            "principal": principal,
            "sessionId": session["id"],
            "projectRootHash": hashlib.sha256(session["project_root"].encode()).hexdigest(),
            "capability": capability,
            "capabilityClass": (
                capability
                if capability
                in {
                    "provider.secret",
                    "credentials.provider",
                    "network.outbound",
                    "credentials.user",
                    "credentials.mcp",
                    "browser.open",
                    "browser.inspect",
                    "browser.control",
                    "mcp.call",
                    "mcp",
                    "plugin.call",
                    "plugin",
                    "credentials.plugin",
                }
                or capability.startswith("browser.")
                or capability.startswith("mcp.")
                or capability.startswith("plugin.")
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
            try:
                if not stat.S_ISREG(os.fstat(fd).st_mode):
                    raise ValueError("Read path must be a regular file")
                file = os.fdopen(fd, "rb")
            except BaseException:
                os.close(fd)
                raise
            with file:
                return file.read(max_bytes + 1)
        finally:
            os.close(directory)

    execute_write = execute_write
    execute_edit = execute_edit
    execute_shell = execute_shell
