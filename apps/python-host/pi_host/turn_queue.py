# pyright: reportAttributeAccessIssue=none
"""The per-session queue of turns waiting their turn.

The desktop can queue several prompts behind a running turn and reorder
them; that ordering is self-contained, so it lives here and HostStore
mixes the class in.
"""

import hashlib
import json
import sqlite3
from datetime import datetime, timezone
from typing import Any

from .turns import MAX_QUEUED_TURNS_PER_SESSION


class TurnQueueMixin:
    """Queued turns of one Host store."""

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
            if row["priority"] is not None:
                return False
            if direction == "up":
                sibling = self._connection.execute(
                    "SELECT * FROM turn_queue WHERE session_id = ? AND priority IS NULL AND position < ? "
                    "ORDER BY position DESC LIMIT 1",
                    (row["session_id"], row["position"]),
                ).fetchone()
            else:
                sibling = self._connection.execute(
                    "SELECT * FROM turn_queue WHERE session_id = ? AND priority IS NULL AND position > ? "
                    "ORDER BY position ASC LIMIT 1",
                    (row["session_id"], row["position"]),
                ).fetchone()
            if sibling is None:
                return False
            self._connection.execute("UPDATE turn_queue SET position = ? WHERE id = ?", (sibling["position"], entry_id))
            self._connection.execute("UPDATE turn_queue SET position = ? WHERE id = ?", (row["position"], sibling["id"]))
            return True
