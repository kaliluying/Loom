# pyright: reportAttributeAccessIssue=none
"""Contract-mode plans: entering, submitting, approving, and executing them.

A plan outlives the turn that proposed it, so its approval timeout, artifact
verification, and execution queue share nothing with turn persistence. They
lived in store.py; they live here now, mixed into HostStore so every caller
keeps using `store.submit_plan` and friends.
"""

from .utc_time import utc_iso

import hashlib
import os
import sqlite3
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

PLAN_MAX_MARKDOWN_BYTES = 512 * 1024
PLAN_APPROVAL_TIMEOUT_MS = 30 * 60 * 1000


class PlanMixin:
    """The plan state machine of one Host store."""

    def _recover_plan_approvals(self) -> None:
        now = self._clock()
        with self._lock, self._connection:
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
            if not str(session["project_root"] or "").strip():
                raise ValueError("PLAN_WORKSPACE_REQUIRED")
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
            raw_root = str(session["project_root"] or "").strip()
            if not raw_root:
                raise ValueError("PLAN_WORKSPACE_REQUIRED")
            root = Path(raw_root)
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
                except OSError:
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
                raw_root = str(session_row["project_root"] or "").strip()
                if not raw_root:
                    raise ValueError("PLAN_WORKSPACE_REQUIRED")
                workspace_root = Path(raw_root)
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
        except OSError as exc:
            raise ValueError("PLAN_ARTIFACT_WRITE_FAILED") from exc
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
    except ValueError as exc:
        raise ValueError("PLAN_ARTIFACT_PATH_UNSAFE") from exc
    try:
        data = target_path.read_bytes()
    except OSError as exc:
        raise ValueError("PLAN_ARTIFACT_NOT_READY") from exc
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
    created_iso = utc_iso(datetime.fromtimestamp(row["created_at"] / 1000, timezone.utc))
    updated_iso = utc_iso(datetime.fromtimestamp(row["updated_at"] / 1000, timezone.utc))
    expires_iso = utc_iso(datetime.fromtimestamp(row["expires_at"] / 1000, timezone.utc)) if row["expires_at"] else None
    resolved_iso = utc_iso(datetime.fromtimestamp(row["resolved_at"] / 1000, timezone.utc)) if row["resolved_at"] else None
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
