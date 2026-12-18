# pyright: reportAttributeAccessIssue=none
"""The desktop RPC surface of the Host store.

One dispatcher maps a desktop method name to the store call that serves
it. That is routing, not persistence, so it lives here; HostStore mixes
the class in and server.py keeps dispatching through it.
"""

import base64
import errno
import hashlib
import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .capabilities import _capability_path
from .review import rollback_change
from .worktrees import WorktreeError

GEN_UI_MAX_FRAGMENT_BYTES = 2 * 1024 * 1024
GEN_UI_SESSION_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
GEN_UI_FILE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.html")
TASK_PERMISSION_MODES = ("ask", "accept-edits", "auto", "inherit")
# Keep in sync with apps/desktop/src/lib/session-title-utils.ts LEGACY_DEFAULT_TITLES.
DEFAULT_SESSION_TITLES = frozenset({
    "",
    "untitled session",
    "new session",
    "新建会话",
    "new task",
    "new chat",
    "新建任务",
    "新对话",
    "新建任務",
    "新對話",
    "새 작업",
    "새 채팅",
    "tarefa sem título",
    "nova conversa",
    "yeni görev",
    "yeni sohbet",
    "neue aufgabe",
    "nouvelle tâche",
    "nueva tarea",
    "neuer chat",
    "nuevo chat",
    "nouvelle discussion",
})


class DesktopRpcMixin:
    """Desktop RPC dispatch for one Host store."""

    def _desktop_rpc(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        """Handle desktop calls not represented by a dedicated Host RPC."""
        if method.startswith("skills."):
            return self._skill_mutation(method, params)
        if method.startswith("agents."):
            return self._agent_mutation(method, params)

        if method == "mcp.transfer":
            identifier = str(params.get("id") or "").strip()
            raw_from = params.get("from")
            raw_to = params.get("to")
            source: dict[str, Any] = raw_from if isinstance(raw_from, dict) else {}
            target: dict[str, Any] = raw_to if isinstance(raw_to, dict) else {}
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

        if method == "session.configure":
            return self.configure_session(str(params.get("id") or ""), params)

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
            return {
                "found": True,
                "turnId": turn["id"],
                "sessionId": session_id,
                "taskId": turn["task_id"],
                "runtimeGeneration": turn["runtime_generation"],
                "owner": turn["owner"],
                "leaseToken": turn["lease_token"],
                "leaseExpiresAtMs": turn["lease_expires_at_ms"],
                "status": turn["status"],
                "queuePosition": turn["queue_position"],
            }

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
                    target_session_id = str(params.get("sessionId") or "").strip()
                    kind = str(params.get("kind") or "message")
                    if kind not in {"task", "message"}:
                        raise ValueError("invalid message kind")
                    return {"message": self._collaboration_send(params, target_session_id, kind)}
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
                    items: list[dict[str, Any]] = []
                    for row in rows:
                        status_info = self._collaboration_status(row["id"])
                        item: dict[str, Any] = {
                            "sessionId": row["id"],
                            "title": row["title"],
                            "status": status_info["status"],
                            "updatedAt": datetime.fromtimestamp(row["updated_at_ms"] / 1000, timezone.utc).isoformat(),
                        }
                        for field in (
                            "modelKey",
                            "providerName",
                            "modelName",
                            "thinkingLevel",
                            "createdBySession",
                            "createdSessions",
                        ):
                            if field in status_info:
                                item[field] = status_info[field]
                        items.append(item)
                    return {"sessions": items}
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
            if len({message["id"] for message in normalized}) != len(normalized):
                raise ValueError("duplicate message id")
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
                            "INSERT INTO turn_messages(turn_id, sequence, message_json, search_text, message_id) VALUES (?, ?, ?, ?, ?)",
                            (turn_id, sequence, self._json(message), self._search_text(message), message.get("id")),
                        )
                self._append_event("session.imported", session_id, {
                    "sessionId": session_id, "messageCount": len(normalized),
                })
            return {"ok": True, "imported": True, "skipped": False}

        if method == "visualizations.readFragment":
            session_id = params.get("sessionId")
            file_name = params.get("fileName")
            if (not isinstance(session_id, str) or not GEN_UI_SESSION_ID.fullmatch(session_id) or
                    not isinstance(file_name, str) or not GEN_UI_FILE_NAME.fullmatch(file_name) or ".." in file_name):
                raise ValueError("invalid visualization read parameters")
            fragment = self._desktop_data_dir / "visualizations" / session_id / file_name
            try:
                data = self._read_file(fragment, GEN_UI_MAX_FRAGMENT_BYTES)
            except ValueError:
                return {"ok": False, "code": "not-found"}
            except OSError as error:
                if error.errno not in {errno.ENOENT, errno.ENOTDIR, errno.ELOOP}:
                    raise
                return {"ok": False, "code": "not-found"}
            if len(data) > GEN_UI_MAX_FRAGMENT_BYTES:
                return {"ok": False, "code": "too-large"}
            return {"ok": True, "base64": base64.b64encode(data).decode("ascii")}

        if method == "session.deriveTitle":
            session_id = str(params.get("id") or "")
            title = str(params.get("title") or "").strip()
            if not session_id or not title or len(title) > 256:
                raise ValueError("id and title are required")
            with self._lock, self._connection:
                row = self.get_session(session_id)
                if (row["title"] or "").strip().lower() not in DEFAULT_SESSION_TITLES:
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
                self._connection.execute("BEGIN IMMEDIATE")
                before = self._session_messages(session_id)
                row = self._message_row(session_id, target_id)
                if row is None:
                    return {"deleted": False} if method == "session.deleteMessage" else {"retracted": False}
                self._connection.execute(
                    "DELETE FROM turn_messages WHERE turn_id = ? AND sequence = ?",
                    (row["turn_id"], row["sequence"]),
                )
                self._invalidate_session_compactions(session_id, before, self._session_messages(session_id))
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
                self._connection.execute("BEGIN IMMEDIATE")
                self.get_session(session_id)
                if method == "session.listRevisions":
                    rows = self._connection.execute(
                        """SELECT revision_index, is_active, message_count, created_at
                           FROM message_revisions WHERE session_id = ? AND root_user_id = ?
                           ORDER BY revision_index ASC""",
                        (session_id, root_user_id),
                    ).fetchall()
                    return {"revisions": [dict(row) for row in rows]}
                if method == "session.activateRevision":
                    current = self._session_messages(session_id)
                    index = params.get("revisionIndex", 1)
                    if not isinstance(index, int) or isinstance(index, bool) or index < 0:
                        raise ValueError("revisionIndex must be a non-negative integer")
                    target_row = self._message_revision(session_id, root_user_id, index)
                    target_messages = [self._validate_turn_message(message) for message in json.loads(target_row["messages_json"])]
                    if not any(
                        message.get("role") == "user"
                        and (message.get("id") == root_user_id or message.get("revisionRootId") == root_user_id)
                        for message in target_messages
                    ):
                        raise ValueError("revision root is missing from selected history")
                    current_root = next(
                        (
                            message for message in current
                            if message.get("role") == "user"
                            and (
                                message.get("id") == root_user_id
                                or message.get("revisionRootId") == root_user_id
                            )
                        ),
                        None,
                    )
                    if current_root is not None:
                        raw_active = current_root.get("activeRevision")
                        active_index = (
                            raw_active
                            if isinstance(raw_active, int) and not isinstance(raw_active, bool) and raw_active > 0
                            else 0
                        )
                        revision_rows = self._connection.execute(
                            "SELECT revision_index, is_active FROM message_revisions "
                            "WHERE session_id = ? AND root_user_id = ? ORDER BY revision_index ASC",
                            (session_id, root_user_id),
                        ).fetchall()
                        current_revision = next(
                            (
                                row for row in revision_rows
                                if active_index > 0 and row["revision_index"] == active_index
                            ),
                            None,
                        )
                        if current_revision is None and active_index <= 0:
                            current_revision = next(
                                (row for row in revision_rows if row["is_active"]),
                                None,
                            )
                        if current_revision is not None:
                            self._connection.execute(
                                """UPDATE message_revisions
                                   SET messages_json = ?, message_count = ?
                                   WHERE session_id = ? AND root_user_id = ? AND revision_index = ?""",
                                (
                                    self._json(current),
                                    len(current),
                                    session_id,
                                    root_user_id,
                                    current_revision["revision_index"],
                                ),
                            )
                        else:
                            next_index = self._connection.execute(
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
                                    next_index,
                                    self._json(current),
                                    len(current),
                                    self._now_ms(),
                                ),
                            )
                    row = self._message_revision(session_id, root_user_id, index)
                    messages = [
                        self._validate_turn_message(message)
                        for message in json.loads(row["messages_json"])
                    ]
                    current_root_index = next(
                        (i for i, message in enumerate(current)
                         if message.get("role") == "user" and (
                             message.get("id") == root_user_id
                             or message.get("revisionRootId") == root_user_id
                         )),
                        len(current),
                    )
                    selected_root_index = next(
                        (i for i, message in enumerate(messages)
                         if message.get("role") == "user" and (
                             message.get("id") == root_user_id
                             or message.get("revisionRootId") == root_user_id
                         )),
                        len(messages),
                    )
                    if selected_root_index == len(messages):
                        raise ValueError("revision root is missing from selected history")
                    messages = current[:current_root_index] + messages[selected_root_index:]
                    active_index = 0
                    if current_root is not None:
                        raw_active = current_root.get("activeRevision")
                        if isinstance(raw_active, int) and not isinstance(raw_active, bool) and raw_active > 0:
                            active_index = raw_active
                    if active_index <= 0:
                        active_row = self._connection.execute(
                            "SELECT revision_index FROM message_revisions "
                            "WHERE session_id = ? AND root_user_id = ? AND is_active = 1 LIMIT 1",
                            (session_id, root_user_id),
                        ).fetchone()
                        if active_row is not None:
                            active_index = int(active_row["revision_index"])
                    if active_index == index:
                        messages = [self._validate_turn_message(message) for message in current]
                    self._connection.execute(
                        "UPDATE message_revisions SET is_active = 0 "
                        "WHERE session_id = ? AND root_user_id = ?",
                        (session_id, root_user_id),
                    )
                    self._connection.execute(
                        "UPDATE message_revisions SET is_active = 1 "
                        "WHERE session_id = ? AND root_user_id = ? AND revision_index = ?",
                        (session_id, root_user_id, index),
                    )
                    self._rewrite_session_messages_locked(session_id, messages)
                    return {"messages": messages}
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
                    if not any(
                        message.get("role") == "user"
                        and (message.get("id") == root_user_id or message.get("revisionRootId") == root_user_id)
                        for message in messages
                    ):
                        raise ValueError("revision root is missing from snapshot")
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
            self._rewrite_session_messages_locked(session_id, messages)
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
                    self._git_required(root, ["commit", "-q", "-m", f"{title} (loom session)"])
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
            with self._lock, self._connection:
                self._connection.execute("BEGIN IMMEDIATE")
                source = self.get_session(source_id)
                history = self._session_message_rows(source_id)
                messages = [message for message, _ in history]
                through = str(params.get("throughMessageId") or "")
                anchor_index = -1
                if through:
                    anchor_index = next((i for i, message in enumerate(messages) if message.get("id") == through), -1)
                    if anchor_index < 0:
                        raise KeyError("message not found")
                    anchor = messages[anchor_index]
                    if anchor.get("role") != "assistant" or anchor.get("status") not in (None, "complete"):
                        raise RuntimeError("CONFLICT")
                    messages = messages[: anchor_index + 1]
                running = self._connection.execute(
                    "SELECT id FROM turns WHERE session_id = ? AND status IN ('running', 'cancellation_requested') LIMIT 1",
                    (source_id,),
                ).fetchone()
                blocked = self._connection.execute(
                    """SELECT 1 WHERE
                       EXISTS (SELECT 1 FROM turns WHERE session_id = ? AND status = 'queued') OR
                       EXISTS (SELECT 1 FROM turn_queue WHERE session_id = ?) OR
                       EXISTS (SELECT 1 FROM plan_approvals WHERE session_id = ?
                         AND (status = 'pending' OR execution_state IN ('queued', 'running')))""",
                    (source_id, source_id, source_id),
                ).fetchone()
                if blocked or (running and (not through or any(turn_id == running["id"] for _, turn_id in history[: anchor_index + 1]))):
                    raise RuntimeError("CONFLICT")
                title = str(params.get("title") or f"Fork of {source['title']}")
                if len(title) > 256:
                    raise ValueError("session title must not exceed 256 characters")
                project_root = str(source["project_root"] or "")
                if project_root:
                    project_root = str(self.canonical_project_root(project_root))
                configuration = json.loads(source["configuration_json"] or "{}")
                inherited = {key: configuration[key] for key in ("providerId", "modelId", "thinkingLevel", "fastMode") if key in configuration}
                session_id = self._id("sess")
                now = self._now_ms()
                self._connection.execute(
                    """INSERT INTO sessions(id, project_root, title, status, mode, permission_mode, created_at_ms, updated_at_ms)
                       VALUES (?, ?, ?, 'active', ?, ?, ?, ?)""",
                    (session_id, project_root, title, source["mode"], source["permission_mode"], now, now),
                )
                if inherited:
                    self._connection.execute(
                        "INSERT INTO kv(ns, key, value_json, updated_at) VALUES ('session_meta', ?, ?, ?)",
                        (session_id, self._json(inherited), now),
                    )
                self._append_event("session.created", session_id, {"projectRoot": project_root, "title": title, "isolated": False})
                message_ids = {message["id"]: self._id("msg") for message in messages}
                tool_call_ids: dict[str, str] = {}

                def collect_tool_calls(value: Any) -> None:
                    if isinstance(value, list):
                        for item in value:
                            collect_tool_calls(item)
                    elif isinstance(value, dict):
                        if value.get("type") == "toolCall" and isinstance(value.get("id"), str):
                            tool_call_ids.setdefault(value["id"], self._id("call"))
                        for child in value.values():
                            collect_tool_calls(child)

                def remap(value: Any) -> Any:
                    if isinstance(value, list):
                        return [remap(item) for item in value]
                    if isinstance(value, dict):
                        result: dict[str, Any] = {}
                        for key, child in value.items():
                            if key in {"toolCallId", "tool_call_id"} and isinstance(child, str):
                                result[key] = tool_call_ids.get(child, child)
                            elif key in {"revisionRootId", "messageId", "throughMessageId", "firstKeptMessageId"} and isinstance(child, str):
                                result[key] = message_ids.get(child, child)
                            elif key == "id" and value.get("type") == "toolCall" and isinstance(child, str):
                                result[key] = tool_call_ids.get(child, child)
                            else:
                                result[key] = remap(child)
                        return result
                    return value

                for message in messages:
                    collect_tool_calls(message)
                copied = [{**remap(message), "id": message_ids[message["id"]]} for message in messages]
                self._rewrite_session_messages_locked(session_id, copied)
                checkpoints = self._connection.execute(
                    "SELECT * FROM session_compactions WHERE session_id = ? ORDER BY sequence", (source_id,)
                ).fetchall()
                sequence = 0
                for checkpoint in checkpoints:
                    through_id = checkpoint["through_message_id"]
                    if through_id not in message_ids:
                        continue
                    tail = json.loads(checkpoint["retained_tail_json"] or "[]")
                    tail = [remap(item) for item in tail if isinstance(item, dict) and item.get("id") in message_ids]
                    self._connection.execute(
                        """INSERT INTO session_compactions(id, session_id, summary, first_kept_message_id, through_message_id,
                           tokens_before, usage_json, retained_tail_json, details_json, provider_id, model_id, created_at_ms, sequence)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                        (self._id("compact"), session_id, checkpoint["summary"],
                         message_ids.get(checkpoint["first_kept_message_id"]), message_ids[through_id],
                         checkpoint["tokens_before"], checkpoint["usage_json"],
                         self._json(tail) if checkpoint["retained_tail_json"] is not None else None, checkpoint["details_json"],
                         checkpoint["provider_id"], checkpoint["model_id"], checkpoint["created_at_ms"], sequence),
                    )
                    sequence += 1
                created = self.get_session(session_id)
            return {"session": {
                "id": created["id"],
                "title": created["title"],
                "messageCount": len(messages),
                "projectPath": created["project_root"],
                "mode": created["mode"],
                "permissionMode": created["permission_mode"],
                "createdAt": datetime.fromtimestamp(created["created_at_ms"] / 1000, timezone.utc).isoformat(),
                "updatedAt": datetime.fromtimestamp(created["updated_at_ms"] / 1000, timezone.utc).isoformat(),
                "messages": copied,
            }}

        raise NotImplementedError(f"desktop RPC is not implemented: {method}")
