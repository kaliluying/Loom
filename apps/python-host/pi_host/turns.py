# pyright: reportAttributeAccessIssue=none
"""Turns: admission, leases, cancellation, and settlement.

A turn is one agent run inside a session: it admits a caller, holds a
lease, streams messages, and settles into a terminal status once. Those
methods share that state machine, so they live here; HostStore mixes the
class in and the RPC entry points are unchanged.
"""

import hashlib
import json
import secrets
import sqlite3
from datetime import datetime, timezone
from typing import Any


MAX_QUEUED_TURNS_PER_SESSION = 8
ACTIVE_TURN_STATUSES = ("running", "cancellation_requested")


class TurnMixin:
    """Turn lifecycle of one Host store."""

    def _next_turn_created_at(self, session_id: str) -> int:
        now = self._clock()
        latest = self._connection.execute(
            "SELECT MAX(created_at_ms) FROM turns WHERE session_id = ?", (session_id,)
        ).fetchone()[0]
        # Keep FIFO deterministic when a controlled clock or system clock repeats.
        return max(now, (latest or 0) + 1)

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
            row = self._connection.execute(
                "SELECT * FROM turns WHERE session_id = ? AND status = 'queued' "
                "ORDER BY created_at_ms ASC, id ASC LIMIT 1",
                (session_id,),
            ).fetchone()
            if turn_id and (row is None or row["id"] != turn_id):
                requested = self._connection.execute(
                    "SELECT status FROM turns WHERE id = ? AND session_id = ?",
                    (turn_id, session_id),
                ).fetchone()
                if requested is None:
                    raise KeyError("turn not found")
                if requested["status"] != "queued":
                    raise RuntimeError("TURN_NOT_QUEUED")
                raise RuntimeError("TURN_NOT_NEXT")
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
                   WHERE t.session_id = ?
                     AND (m.message_id = ? OR (m.message_id IS NULL AND json_extract(m.message_json, '$.id') = ?))
                   LIMIT 1""",
                (session_id, user_message["id"], user_message["id"]),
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
            active_tasks = self._connection.execute(
                "SELECT status FROM tasks WHERE turn_id = ? AND status IN ('running', 'cancellation_requested')",
                (turn_id,),
            ).fetchall()
            if active_tasks and (
                proposal["status"] != "cancelled"
                or row["status"] != "cancellation_requested"
                or any(task["status"] != "cancellation_requested" for task in active_tasks)
            ):
                raise PermissionError("TASKS_ACTIVE")
            if active_tasks:
                self._fence_tasks(turn_id, "cancelled", "PARENT_CANCELLED")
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
            event_revision = self._append_event(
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
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            result = self._end_turn_compat_locked(
                turn_id,
                status=status,
                error_code=error_code,
                usage=usage,
                create_notification=create_notification,
            )

        if result.pop("_leaseExpired", False):
            raise PermissionError("LEASE_EXPIRED")

        if recover_inflight:
            recovered = self._recover_inflight_for_turn(
                str(self.get_turn(turn_id)["session_id"]), turn_id
            )
            if recovered:
                result["recovered"] = recovered
        return result

    def _end_turn_compat_locked(
        self,
        turn_id: str,
        *,
        status: str = "completed",
        error_code: str | None = None,
        usage: Any = None,
        create_notification: bool = True,
    ) -> dict[str, Any]:
        """Settle a compatibility turn inside a caller-owned transaction."""
        notification: dict[str, Any] | None = None
        row = self._connection.execute(
            "SELECT * FROM turns WHERE id = ?", (turn_id,)
        ).fetchone()
        if row is None:
            raise KeyError("turn not found")
        now = self._clock()
        if row["status"] == "running" and now >= row["lease_expires_at_ms"]:
            self._interrupt_turn(row, "lease_expired")
            return {"ok": False, "_leaseExpired": True}
        if row["status"] == "cancellation_requested" and status != "aborted":
            raise PermissionError("TURN_CANCELLED")
        existing_usage = json.loads(row["usage_json"]) if row["usage_json"] else None
        merged_usage = self._merge_usage(existing_usage, usage) if usage is not None else existing_usage
        if self._usage_operations(merged_usage):
            self._validate_usage(merged_usage)
        updated = row["status"] in {"running", "cancellation_requested"}
        if updated:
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
            if status == "aborted":
                self._fence_tasks(turn_id, "cancelled", "PARENT_CANCELLED")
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

        return {"ok": updated, **({"notification": notification} if notification else {})}

    def get_turn(self, turn_id: str) -> sqlite3.Row:
        with self._lock:
            row = self._connection.execute(
                "SELECT * FROM turns WHERE id = ?", (turn_id,)
            ).fetchone()
        if row is None:
            raise KeyError("turn not found")
        return row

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
