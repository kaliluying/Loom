# pyright: reportAttributeAccessIssue=none
"""The event log, artifacts, snapshots, and notifications.

Every write appends an event with a revision the desktop resumes from;
artifacts, workspace snapshots, and notifications hang off the same
append path, so they live together here and HostStore mixes the class in.
"""

import hashlib
import json
import sqlite3
from datetime import datetime, timezone
from typing import Any, Callable


MAX_PENDING_EVENTS = 512
MAX_EVENT_PAYLOAD_BYTES = 4_096


class EventMixin:
    """Event log and its satellites for one Host store."""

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
        with self._lock, self._connection:
            self.get_session(session_id)
            return self._artifacts.put(session_id, tool_call_id, data, media_type=media_type)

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
            current = self._current_revision()
            if not 0 <= after_revision <= current:
                raise ValueError("event revision is outside the available history")
            if after_revision == current:
                return []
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
        notifier = getattr(self, "_event_notifier", None)
        if notifier is not None:
            notifier(session_id)
        return int(cursor.lastrowid)
