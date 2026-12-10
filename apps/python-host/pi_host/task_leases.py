# pyright: reportAttributeAccessIssue=none
"""Task and turn leases.

A lease is how the desktop and the agent runtime agree on who may write a
turn. The fencing rules are self-contained, so they live here rather than
in the middle of the persistence methods; HostStore mixes the class in.
"""

import hashlib
import secrets
import sqlite3
from typing import Any


class TaskLeaseMixin:
    """Lease fencing for tasks and turns."""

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
        with self._lock:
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
            self._turn_for_lease(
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
