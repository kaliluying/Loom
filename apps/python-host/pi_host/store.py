from __future__ import annotations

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

MAX_PENDING_EVENTS = 512
MAX_EVENT_PAYLOAD_BYTES = 4_096
TURN_LEASE_DURATION_MS = 30_000


class HostStore:
    """Owns the first-slice durable state and its event revision."""

    def __init__(
        self,
        db_path: Path,
        *,
        now_ms: Callable[[], int] | None = None,
        lease_duration_ms: int = TURN_LEASE_DURATION_MS,
    ) -> None:
        db_path.parent.mkdir(parents=True, exist_ok=True)
        self._connection = sqlite3.connect(db_path, check_same_thread=False)
        self._connection.row_factory = sqlite3.Row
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
        if version not in (0, 1, 2) or tables - {
            "sessions", "capability_grants", "events", "idempotency", "turns",
            "turn_messages", "turn_usage", "turn_notifications",
        }:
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
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL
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
            CREATE TABLE IF NOT EXISTS turns (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL REFERENCES sessions(id),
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
            PRAGMA user_version = 2;
            """
        )
        self._connection.commit()

    @staticmethod
    def _now_ms() -> int:
        import time

        return int(time.time() * 1000)

    @staticmethod
    def _json(value: object) -> str:
        return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)

    @staticmethod
    def _id(prefix: str) -> str:
        return f"{prefix}_{uuid.uuid4().hex}"

    @staticmethod
    def canonical_project_root(raw: str) -> Path:
        if not raw or "\x00" in raw:
            raise ValueError("project_root must be a non-empty path")
        root = Path(raw).expanduser().resolve(strict=True)
        if not root.is_dir():
            raise ValueError("project_root must be a directory")
        return root

    def close(self) -> None:
        with self._lock:
            self._connection.close()

    def _command_request_hash(self, idempotency_key: str, request: dict[str, Any]) -> str:
        if len(idempotency_key) > 256:
            raise ValueError("idempotency_key must not exceed 256 characters")
        return hashlib.sha256(
            json.dumps(request, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()

    def _command_result(self, idempotency_key: str, request_hash: str) -> dict[str, Any] | None:
        if not idempotency_key:
            return None
        # Empty Session scope reserves a Host-wide namespace for creation commands.
        previous = self._connection.execute(
            "SELECT request_hash, result_json FROM idempotency WHERE session_id = '' AND idempotency_key = ?",
            (idempotency_key,),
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
                "INSERT INTO sessions(id, project_root, title, status, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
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

    def get_session(self, session_id: str) -> sqlite3.Row:
        with self._lock:
            row = self._connection.execute(
                "SELECT * FROM sessions WHERE id = ?", (session_id,)
            ).fetchone()
        if row is None:
            raise KeyError("session not found")
        return row

    def transcript(self, session_id: str) -> list[sqlite3.Row]:
        with self._lock:
            self.get_session(session_id)
            return self._connection.execute(
                """
                SELECT turn_messages.* FROM turn_messages
                JOIN turns ON turns.id = turn_messages.turn_id
                WHERE turns.session_id = ?
                ORDER BY turn_messages.turn_id, turn_messages.sequence
                """,
                (session_id,),
            ).fetchall()

    def get_session_detail(self, session_id: str) -> dict[str, Any]:
        session = self.get_session(session_id)
        return {
            **dict(session),
            "messages": [json.loads(row["message_json"]) for row in self.transcript(session_id)],
        }

    def begin_turn(
        self, session_id: str, *, runtime_generation: int, owner: str
    ) -> dict[str, Any]:
        if not session_id or len(session_id) > 256:
            raise ValueError("session_id must contain 1 to 256 characters")
        if type(runtime_generation) is not int or runtime_generation <= 0:
            raise ValueError("runtime_generation must be a positive integer")
        if not owner or len(owner) > 256:
            raise ValueError("owner must contain 1 to 256 characters")
        now = self._clock()
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            self.get_session(session_id)
            running = self._connection.execute(
                "SELECT id FROM turns WHERE session_id = ? AND status = 'running' LIMIT 1",
                (session_id,),
            ).fetchone()
            if running is not None:
                raise RuntimeError("TURN_BUSY")
            turn_id = self._id("turn")
            lease_token = secrets.token_hex(32)
            self._connection.execute(
                """
                INSERT INTO turns(
                    id, session_id, runtime_generation, owner, lease_token,
                    lease_expires_at_ms, status, created_at_ms, updated_at_ms
                ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)
                """,
                (
                    turn_id, session_id, runtime_generation, owner, lease_token,
                    now + self._lease_duration_ms, now, now,
                ),
            )
            self._append_event(
                "turn.started",
                session_id,
                {"turnId": turn_id, "runtimeGeneration": runtime_generation},
            )
            return dict(self._connection.execute(
                "SELECT * FROM turns WHERE id = ?", (turn_id,)
            ).fetchone())

    @staticmethod
    def _validate_turn_message(message: object) -> dict[str, Any]:
        if not isinstance(message, dict):
            raise ValueError("turn messages must be JSON objects")
        role = message.get("role")
        if role not in {"user", "assistant", "system"}:
            raise ValueError("no-tool turns may not persist tool messages")
        if not isinstance(message.get("id"), str) or not message["id"]:
            raise ValueError("turn messages require an id")
        if "toolCallId" in message or "toolName" in message or "tool_calls" in message:
            raise ValueError("no-tool turns may not persist tool calls")
        return message

    def commit_turn_result(self, proposal: dict[str, Any]) -> dict[str, Any]:
        required = ("turnId", "sessionId", "runtimeGeneration", "owner", "leaseToken", "status", "messages")
        if any(key not in proposal for key in required):
            raise ValueError("turn result proposal is incomplete")
        if proposal["status"] not in {"completed", "error"}:
            raise ValueError("turn result status must be completed or error")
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
            if row["status"] != "running":
                if row["proposal_hash"] == proposal_hash and row["result_json"]:
                    return json.loads(row["result_json"])
                raise RuntimeError("IDEMPOTENCY_CONFLICT")
            if row["runtime_generation"] != proposal["runtimeGeneration"]:
                raise PermissionError("RUNTIME_GENERATION")
            if row["owner"] != proposal["owner"]:
                raise PermissionError("TURN_OWNER")
            if row["lease_token"] != proposal["leaseToken"]:
                raise PermissionError("TURN_LEASE")
            if self._clock() >= row["lease_expires_at_ms"]:
                raise PermissionError("LEASE_EXPIRED")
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
                "turn.completed" if proposal["status"] == "completed" else "turn.failed",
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
                if capability != "read" or capability_class != "workspace.read":
                    raise PermissionError("only workspace.read is available in the first slice")
            except (PermissionError, ValueError, OSError) as error:
                failure = error
                self._append_event(
                    "audit.capability.denied", session_id,
                    self._audit_payload(session, "denied", "denied") | {"operation": "grant", "reason": "invalid_scope"},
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
                    self._audit_payload(session, "allowed", "granted") | {"grantId": grant_id},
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
                        self._audit_payload(session, "allowed", "revoked") | {"grantId": grant_id},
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

    def execute_read(
        self,
        session_id: str,
        tool_call_id: str,
        args: dict[str, Any],
        idempotency_key: str,
    ) -> dict[str, Any]:
        session = self.get_session(session_id)
        if not idempotency_key or len(idempotency_key) > 256:
            raise ValueError("idempotency_key must contain 1 to 256 characters")
        if not tool_call_id or len(tool_call_id) > 256:
            raise ValueError("tool_call_id must contain 1 to 256 characters")
        request_hash = hashlib.sha256(
            json.dumps(
                {"tool": "Read", "toolCallId": tool_call_id, "args": args},
                sort_keys=True,
                separators=(",", ":"),
            ).encode()
        ).hexdigest()
        # Serialize the check, side effect, and result insert so one key cannot
        # execute twice when duplicate requests arrive concurrently.
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            previous = self._connection.execute(
                "SELECT request_hash, result_json FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
                (session_id, idempotency_key),
            ).fetchone()
            if previous is not None and previous["request_hash"] == request_hash:
                return json.loads(previous["result_json"])
            admitted = False
            failure = None
            try:
                if previous is not None:
                    raise RuntimeError("IDEMPOTENCY_CONFLICT")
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
                data = self._read_file(candidate, max_bytes)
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
            except (PermissionError, ValueError, OSError, RuntimeError) as error:
                failure = error
                result = None
            denied = not admitted or isinstance(failure, (PermissionError, ValueError, RuntimeError))
            audit = self._audit_payload(
                session, "denied" if denied else "allowed",
                "succeeded" if failure is None else ("denied" if denied else "failed"),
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

    @staticmethod
    def _audit_payload(session: sqlite3.Row, decision: str, outcome: str) -> dict[str, Any]:
        return {
            "principal": "electron-main",
            "sessionId": session["id"],
            "projectRootHash": hashlib.sha256(session["project_root"].encode()).hexdigest(),
            "capability": "read",
            "capabilityClass": "workspace.read",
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
            current = self._current_revision()
            target = snapshot_revision or current
            if not 0 <= last_seen_revision <= target <= current:
                raise ValueError("event revision is outside the available history")
            rows = self._connection.execute(
                "SELECT * FROM events WHERE session_id = ? AND revision > ? AND revision <= ? ORDER BY revision ASC LIMIT 257",
                (session_id, last_seen_revision, target),
            ).fetchall()
        has_more = len(rows) > 256
        rows = rows[:256]
        return {
            "session": session,
            "event_revision": target,
            "events": rows,
            "requires_full_refresh": False,
            "has_more": has_more,
            "next_revision": rows[-1]["revision"] if has_more else target,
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
                event_type in {"turn.completed", "turn.failed"} or event_type.endswith("succeeded"),
            ),
        )
        return int(cursor.lastrowid)
