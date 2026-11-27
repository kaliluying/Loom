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
from .artifacts import ArtifactStore
import http.client
import urllib.parse
import urllib.request
from .schema import SCHEMA_VERSION, create_schema, validate_schema
from .secrets import SecretStore, secret_ref_for_provider, secret_ref_for_provider_oauth, secret_ref_for_credential
from .admission import AdmissionMixin
from .scheduled import ScheduledTaskMixin
from .plans import PLAN_APPROVAL_TIMEOUT_MS, PLAN_MAX_MARKDOWN_BYTES, PlanMixin
from .tool_execution import ToolExecutionMixin
from .collaboration import CollaborationMixin
from .rpc import TASK_PERMISSION_MODES, DesktopRpcMixin
from .sessions import SessionMixin
from .providers import ProviderMixin
from .project_groups import ProjectGroupMixin
from .turn_messages import TurnMessageMixin
from .turns import ACTIVE_TURN_STATUSES, MAX_QUEUED_TURNS_PER_SESSION, TurnMixin
from .worktrees import (
    WORKTREE_BRANCH_NAMESPACE,
    WORKTREE_SETUP_LOG_LIMIT,
    WorktreeError,
    WorktreeMixin,
)
from .capabilities import (
    CAPABILITY_TOOLS,
    MAX_CAPABILITY_DESCRIPTION_CHARS,
    MAX_CAPABILITY_NAME_CHARS,
    MAX_SKILL_BYTES,
    MAX_SUBAGENT_BYTES,
    THINKING_LEVELS,
    CapabilityMixin,
    _capability_enabled,
    _capability_list_value,
    _capability_path,
    _capability_root,
    _clip,
    _parse_capability_document,
    _read_capability_state,
    _set_capability_enabled,
    _slug,
)
from .mcp_servers import McpServerMixin
from .task_leases import TaskLeaseMixin
from .workspace_edit import execute_edit
from .workspace_write import execute_write
from .workspace_shell import execute_shell
from .plugins import PluginStore
from .config_sync import ConfigSync

MAX_PENDING_EVENTS = 512
MAX_EVENT_PAYLOAD_BYTES = 4_096
TURN_LEASE_DURATION_MS = 30_000
MAX_BACKGROUND_TASKS_PER_SESSION = 10
MAX_BACKGROUND_TASKS_TOTAL = 64
TASK_SESSION_MODES = ("perRun", "reuse")
MAX_SUBAGENTS = 64






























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
        version = validate_schema(self._connection)
        create_schema(self._connection)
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

















    @staticmethod
    def _json(value: object) -> str:
        if isinstance(value, sqlite3.Row):
            value = dict(value)
        return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)

    @staticmethod
    def _id(prefix: str) -> str:
        return f"{prefix}_{uuid.uuid4().hex}"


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




























    execute_write = execute_write
    execute_edit = execute_edit
    execute_shell = execute_shell
































