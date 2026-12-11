# pyright: reportAttributeAccessIssue=none
"""Collaboration between sessions: hops, spawning, and settlement.

A collaboration message travels from one session to another with a hop
budget, and a spawned session reports back to the one that started it.
That lifecycle is self-contained, so it lives here; HostStore mixes the
class in and keeps the RPC entry points.
"""

import json
import sqlite3
from datetime import datetime, timezone
from typing import Any


class CollaborationMixin:
    """Collaboration state machine of one Host store."""

    def _collaboration_row(self, row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "pluginId": row["plugin_id"],
            "sourceSessionId": row["source_session_id"],
            "sourceTitle": row["source_title"],
            "targetSessionId": row["target_session_id"],
            "targetTitle": row["target_title"],
            "kind": row["kind"],
            "content": row["content"],
            "status": row["status"],
            "notifyOnCompletion": bool(row["notify_on_completion"]),
            **({"turnId": row["turn_id"]} if row["turn_id"] else {}),
            **({"replyToMessageId": row["reply_to_message_id"]} if row["reply_to_message_id"] else {}),
            **({"result": row["result"]} if row["result"] is not None else {}),
            **({"error": row["error"]} if row["error"] is not None else {}),
            "createdAt": datetime.fromtimestamp(row["created_at"] / 1000, timezone.utc).isoformat(),
            "updatedAt": datetime.fromtimestamp(row["updated_at"] / 1000, timezone.utc).isoformat(),
        }

    def _collaboration_message(self, message_id: str) -> dict[str, Any] | None:
        row = self._connection.execute(
            "SELECT * FROM session_collaboration_messages WHERE id = ?", (message_id,)
        ).fetchone()
        return self._collaboration_row(row) if row else None

    def _collaboration_title(self, session_id: str) -> str:
        row = self._connection.execute(
            "SELECT title FROM sessions WHERE id = ? AND deleted_at_ms IS NULL", (session_id,)
        ).fetchone()
        if row is None:
            raise KeyError(f"session not found: {session_id}")
        return str(row["title"] or session_id)

    def _collaboration_mode(self, session_id: str) -> str:
        row = self._connection.execute(
            "SELECT mode FROM sessions WHERE id = ? AND deleted_at_ms IS NULL", (session_id,)
        ).fetchone()
        if row is None:
            raise KeyError(f"session not found: {session_id}")
        return str(row["mode"] or "agent")

    def _collaboration_permission_mode(self, session_id: str) -> str:
        row = self._connection.execute(
            "SELECT permission_mode FROM sessions WHERE id = ? AND deleted_at_ms IS NULL", (session_id,)
        ).fetchone()
        if row is None:
            raise KeyError(f"session not found: {session_id}")
        mode = str(row["permission_mode"] or "inherit")
        if mode == "inherit":
            settings = self.get_setting("app")
            mode = str(settings.get("defaultPermissionMode") or "ask") if isinstance(settings, dict) else "ask"
        return mode if mode in {"ask", "accept-edits", "auto"} else "ask"

    @staticmethod
    def _collaboration_rank(mode: str) -> int:
        return {"ask": 0, "accept-edits": 1, "auto": 2}.get(mode, 0)

    def _collaboration_check_target(self, session_id: str, ceiling: str) -> None:
        if self._collaboration_mode(session_id) != "agent":
            raise PermissionError("PERMISSION_DENIED: session communication requires Agent mode")
        if self._collaboration_rank(self._collaboration_permission_mode(session_id)) > self._collaboration_rank(ceiling):
            raise PermissionError("PERMISSION_DENIED: target permission mode exceeds the sending session's authorization")

    def _collaboration_hops(self, source_session_id: str, source_turn_id: str | None) -> int:
        if source_turn_id:
            turn = self._connection.execute(
                "SELECT status FROM turns WHERE id = ? AND session_id = ?",
                (source_turn_id, source_session_id),
            ).fetchone()
            if turn is None or turn["status"] != "running":
                raise PermissionError("PERMISSION_DENIED: sending turn is no longer active")
            parent = self._connection.execute(
                "SELECT remaining_hops FROM session_collaboration_messages WHERE turn_id = ?",
                (source_turn_id,),
            ).fetchone()
            remaining = int(parent["remaining_hops"]) if parent else 9
        else:
            remaining = 9
        if remaining - 1 < 1:
            raise ValueError("LIMIT_EXCEEDED: autonomous communication limit reached; await user input")
        return remaining - 1

    def _collaboration_insert_callback(self, message: sqlite3.Row) -> dict[str, Any] | None:
        if not message["notify_on_completion"] or message["kind"] == "completion":
            return None
        if self._connection.execute(
            "SELECT 1 FROM session_collaboration_messages WHERE reply_to_message_id = ? AND kind = 'completion'",
            (message["id"],),
        ).fetchone():
            row = self._connection.execute(
                "SELECT * FROM session_collaboration_messages WHERE reply_to_message_id = ? AND kind = 'completion'",
                (message["id"],),
            ).fetchone()
            return self._collaboration_row(row) if row else None
        if self._connection.execute(
            "SELECT 1 FROM sessions WHERE id = ? AND deleted_at_ms IS NULL", (message["source_session_id"],)
        ).fetchone() is None:
            return None
        content = self._json({
            "sessionId": message["target_session_id"], "messageId": message["id"],
            "turnId": message["turn_id"], "status": message["status"],
            "result": message["result"], "error": message["error"],
        })
        now = self._now_ms()
        self._connection.execute(
            """INSERT INTO session_collaboration_messages(
                id, plugin_id, source_session_id, source_title, target_session_id, target_title,
                kind, content, status, notify_on_completion, turn_id, reply_to_message_id,
                idempotency_key, remaining_hops, permission_ceiling, result, error, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'completion', ?, 'queued', 0, NULL, ?, ?, ?, ?, NULL, NULL, ?, ?)""",
            (
                self._id("session_message"), message["plugin_id"], message["target_session_id"],
                message["target_title"], message["source_session_id"], message["source_title"],
                content, message["id"], f"completion:{message['id']}",
                max(0, int(message["remaining_hops"]) - 1), message["permission_ceiling"], now, now,
            ),
        )
        row = self._connection.execute(
            "SELECT * FROM session_collaboration_messages WHERE reply_to_message_id = ?",
            (message["id"],),
        ).fetchone()
        return self._collaboration_row(row) if row else None

    def _collaboration_send(self, params: dict[str, Any], target_session_id: str, kind: str) -> dict[str, Any]:
        source = str(params.get("sourceSessionId") or "").strip()
        plugin = str(params.get("pluginId") or "").strip()
        content = str(params.get("content") or "")
        key = str(params.get("idempotencyKey") or "").strip()
        source_turn = str(params.get("sourceTurnId") or "").strip() or None
        notify = params.get("notifyOnCompletion", True)
        if not source or not plugin or not target_session_id or not key or not content:
            raise ValueError("sourceSessionId, pluginId, content, idempotencyKey and target session are required")
        if len(content) > 65_536 or len(key) > 256 or len(source) > 256 or len(plugin) > 256:
            raise ValueError("session collaboration input exceeds its limit")
        if not isinstance(notify, bool):
            raise ValueError("notifyOnCompletion must be a boolean")
        existing = self._connection.execute(
            "SELECT * FROM session_collaboration_messages WHERE plugin_id = ? AND source_session_id = ? AND idempotency_key = ?",
            (plugin, source, key),
        ).fetchone()
        if existing:
            if (existing["target_session_id"], existing["content"], existing["kind"], bool(existing["notify_on_completion"])) != (target_session_id, content, kind, notify):
                raise RuntimeError("IDEMPOTENCY_CONFLICT: key was already used for another message")
            return self._collaboration_row(existing)
        if source == target_session_id:
            raise ValueError("INVALID_ARGUMENT: cannot send a session message to itself")
        if self._collaboration_mode(source) != "agent":
            raise PermissionError("PERMISSION_DENIED: session communication requires Agent mode")
        self._collaboration_check_target(target_session_id, self._collaboration_permission_mode(source))
        pending = self._connection.execute(
            "SELECT COUNT(*) FROM session_collaboration_messages WHERE target_session_id = ? AND status = 'queued'",
            (target_session_id,),
        ).fetchone()[0]
        if pending >= 8:
            raise RuntimeError("AGENT_BUSY: target session inbox is full")
        now = self._now_ms()
        source_title = self._collaboration_title(source)
        target_title = self._collaboration_title(target_session_id)
        self._connection.execute(
            """INSERT INTO session_collaboration_messages(
                id, plugin_id, source_session_id, source_title, target_session_id, target_title,
                kind, content, status, notify_on_completion, turn_id, reply_to_message_id,
                idempotency_key, remaining_hops, permission_ceiling, result, error, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, NULL, NULL, ?, ?, ?, NULL, NULL, ?, ?)""",
            (
                self._id("session_message"), plugin, source, source_title, target_session_id, target_title,
                kind, content, int(notify), key, self._collaboration_hops(source, source_turn),
                self._collaboration_permission_mode(source), now, now,
            ),
        )
        row = self._connection.execute(
            "SELECT * FROM session_collaboration_messages WHERE plugin_id = ? AND source_session_id = ? AND idempotency_key = ?",
            (plugin, source, key),
        ).fetchone()
        return self._collaboration_row(row)

    def _collaboration_model_summary(self, session_id: str) -> dict[str, str]:
        meta = self.get_state("session_meta", session_id)
        if not isinstance(meta, dict):
            return {}
        provider_id = str(meta.get("providerId") or "").strip()
        model_id = str(meta.get("modelId") or "").strip()
        thinking_level = str(meta.get("thinkingLevel") or "").strip()
        summary: dict[str, str] = {}
        if provider_id and model_id:
            summary["modelKey"] = f"{provider_id}/{model_id}"
        if provider_id:
            provider = self.get_provider(provider_id)
            provider_name = str(provider.get("name") or "").strip() if isinstance(provider, dict) else ""
            if provider_name:
                summary["providerName"] = provider_name
        if model_id:
            model_name = model_id
            if provider_id:
                for model in self.list_provider_models(provider_id):
                    if str(model.get("modelId") or "").strip() == model_id:
                        candidate = str(model.get("displayName") or "").strip()
                        if candidate:
                            model_name = candidate
                        break
            summary["modelName"] = model_name
        if thinking_level:
            summary["thinkingLevel"] = thinking_level
        return summary

    def _collaboration_spawn(self, params: dict[str, Any]) -> dict[str, Any]:
        source = str(params.get("sourceSessionId") or "").strip()
        plugin = str(params.get("pluginId") or "").strip()
        key = str(params.get("idempotencyKey") or "").strip()
        content = str(params.get("content") or "")
        provider_id = str(params.get("providerId") or "").strip()
        model_id = str(params.get("modelId") or "").strip()
        if not provider_id and not model_id:
            model_key = str(params.get("modelKey") or "").strip()
            if "/" in model_key:
                provider_id, model_id = (part.strip() for part in model_key.split("/", 1))
        thinking_level = str(params.get("thinkingLevel") or "").strip()
        requested_model = (provider_id, model_id)
        if not source or not plugin or not key or not content:
            raise ValueError("sourceSessionId, pluginId, content and idempotencyKey are required")
        existing = self._connection.execute(
            "SELECT * FROM session_collaboration_messages WHERE plugin_id = ? AND source_session_id = ? AND idempotency_key = ?",
            (plugin, source, key),
        ).fetchone()
        if existing:
            has_spawn, previous = self.get_state_entry(
                "session_collaboration_spawn", existing["target_session_id"]
            )
            if not has_spawn:
                previous = {}
            previous = previous if isinstance(previous, dict) else {}
            previous_model = (
                str(previous.get("providerId") or "").strip(),
                str(previous.get("modelId") or "").strip(),
            )
            previous_thinking = str(previous.get("thinkingLevel") or "").strip()
            if existing["kind"] != "task" or existing["content"] != content:
                raise RuntimeError("IDEMPOTENCY_CONFLICT")
            if has_spawn and (requested_model != previous_model or thinking_level != previous_thinking):
                raise RuntimeError("IDEMPOTENCY_CONFLICT")
            return {"sessionId": existing["target_session_id"], "message": self._collaboration_row(existing)}
        if self._connection.execute(
            "SELECT 1 FROM session_collaboration_links WHERE session_id = ?", (source,)
        ).fetchone():
            raise PermissionError("PERMISSION_DENIED: workers cannot create further workers")
        active_parent = self._connection.execute(
            """SELECT COUNT(*) FROM session_collaboration_links l
               WHERE l.created_by_session_id = ? AND l.plugin_id = ?
               AND (EXISTS(SELECT 1 FROM turns t WHERE t.session_id = l.session_id AND t.status = 'running')
                    OR EXISTS(SELECT 1 FROM session_collaboration_messages m WHERE m.target_session_id = l.session_id AND m.status IN ('queued','running')))""",
            (source, plugin),
        ).fetchone()[0]
        if active_parent >= 4:
            raise ValueError("LIMIT_EXCEEDED: active worker limit reached")
        parent = self._connection.execute(
            "SELECT project_root, permission_mode FROM sessions WHERE id = ? AND deleted_at_ms IS NULL", (source,)
        ).fetchone()
        if parent is None:
            raise KeyError("NOT_FOUND: parent session")
        title = str(params.get("title") or content[:80]).strip()[:80] or "Delegated task"
        configuration: dict[str, Any] = {"permissionMode": parent["permission_mode"]}
        if provider_id:
            configuration["providerId"] = provider_id
        if model_id:
            configuration["modelId"] = model_id
        if thinking_level:
            configuration["thinkingLevel"] = thinking_level
        child = self.create_session(
            str(parent["project_root"]),
            title,
            configuration=configuration,
        )
        self._connection.execute(
            "INSERT INTO session_collaboration_links(session_id, created_by_session_id, plugin_id, created_at) VALUES (?, ?, ?, ?)",
            (child["id"], source, plugin, self._now_ms()),
        )
        self.update_state(
            "session_collaboration_spawn",
            child["id"],
            {
                **({"providerId": provider_id} if provider_id else {}),
                **({"modelId": model_id} if model_id else {}),
                **({"thinkingLevel": thinking_level} if thinking_level else {}),
            },
        )
        message = self._collaboration_send({**params, "sourceSessionId": source}, child["id"], "task")
        return {"sessionId": child["id"], "message": message}

    def _collaboration_status(self, session_id: str) -> dict[str, Any]:
        title = self._collaboration_title(session_id)
        turn = self._connection.execute(
            "SELECT id, status FROM turns WHERE session_id = ? ORDER BY created_at_ms DESC, rowid DESC LIMIT 1",
            (session_id,),
        ).fetchone()
        current = self._connection.execute(
            """SELECT * FROM session_collaboration_messages WHERE target_session_id = ?
               ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, created_at DESC, rowid DESC LIMIT 1""",
            (session_id,),
        ).fetchone()
        status = {"running": "running", "completed": "completed", "error": "failed", "aborted": "cancelled"}.get(turn["status"] if turn else "", "idle")
        if current and (status != "running" or not turn or current["status"] in {"queued", "running"} or current["turn_id"] == turn["id"]):
            status = current["status"]
        result: dict[str, Any] = {
            "sessionId": session_id, "title": title, "status": status,
            "observedAt": datetime.fromtimestamp(self._now_ms() / 1000, timezone.utc).isoformat(),
            **self._collaboration_model_summary(session_id),
            "recentExchanges": [],
        }
        link = self._connection.execute(
            "SELECT l.created_by_session_id, COALESCE(NULLIF(s.title, ''), l.created_by_session_id) AS title, s.id IS NOT NULL AND s.deleted_at_ms IS NULL AS available FROM session_collaboration_links l LEFT JOIN sessions s ON s.id = l.created_by_session_id WHERE l.session_id = ?",
            (session_id,),
        ).fetchone()
        if link:
            result["createdBySession"] = {"sessionId": link["created_by_session_id"], "title": link["title"], "available": bool(link["available"])}
        created = self._connection.execute(
            "SELECT s.id, COALESCE(NULLIF(s.title, ''), s.id) AS title FROM session_collaboration_links l JOIN sessions s ON s.id = l.session_id WHERE l.created_by_session_id = ? AND s.deleted_at_ms IS NULL ORDER BY l.created_at DESC, l.session_id DESC LIMIT 8",
            (session_id,),
        ).fetchall()
        if created:
            result["createdSessions"] = [{"sessionId": row["id"], "title": row["title"], "available": True} for row in created]
        rows = self._connection.execute(
            "SELECT * FROM session_collaboration_messages WHERE source_session_id = ? OR target_session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 4",
            (session_id, session_id),
        ).fetchall()
        peer_ids = {row["source_session_id"] if row["target_session_id"] == session_id else row["target_session_id"] for row in rows}
        available = {row["id"] for row in self._connection.execute("SELECT id FROM sessions WHERE id IN (%s) AND deleted_at_ms IS NULL" % ",".join("?" for _ in peer_ids), tuple(peer_ids)).fetchall()} if peer_ids else set()
        for row in rows:
            incoming = row["target_session_id"] == session_id
            peer = row["source_session_id"] if incoming else row["target_session_id"]
            result["recentExchanges"].append({
                "messageId": row["id"], "direction": "incoming" if incoming else "outgoing",
                "peer": {"sessionId": peer, "title": row["source_title"] if incoming else row["target_title"], "available": peer in available},
                "kind": row["kind"], "status": row["status"], "preview": row["content"][:240],
                "createdAt": datetime.fromtimestamp(row["created_at"] / 1000, timezone.utc).isoformat(),
            })
        if current and (current["status"] in {"queued", "running"} or not turn or current["turn_id"] == (turn["id"] if turn else None)):
            task: dict[str, Any] = {
                "messageId": current["id"],
                "senderSession": {"sessionId": current["source_session_id"], "title": current["source_title"], "available": current["source_session_id"] in available},
                "text": current["content"][:512], "status": current["status"], "createdAt": datetime.fromtimestamp(current["created_at"] / 1000, timezone.utc).isoformat(),
            }
            if current["turn_id"]:
                task["turnId"] = current["turn_id"]
            result["currentTask"] = task
            if current["status"] not in {"queued", "running"}:
                result["result"] = {"messageId": current["id"], "turnId": current["turn_id"], "status": current["status"], "text": current["result"], "error": current["error"]}
        return result

    def _collaboration_bind_locked(self, message_id: str, turn_id: str) -> None:
        turn = self._connection.execute("SELECT id, session_id, status FROM turns WHERE id = ?", (turn_id,)).fetchone()
        message = self._connection.execute("SELECT * FROM session_collaboration_messages WHERE id = ?", (message_id,)).fetchone()
        if turn is None or message is None:
            raise KeyError("session collaboration turn or message not found")
        if turn["status"] != "running" or message["status"] != "queued" or message["target_session_id"] != turn["session_id"]:
            raise RuntimeError("CONFLICT: session message already claimed or settled")
        self._connection.execute(
            "UPDATE session_collaboration_messages SET status = 'running', turn_id = ?, updated_at = ? WHERE id = ? AND status = 'queued'",
            (turn_id, self._now_ms(), message_id),
        )

    def _collaboration_settle_locked(self, turn_id: str) -> dict[str, Any] | None:
        message = self._connection.execute(
            "SELECT * FROM session_collaboration_messages WHERE turn_id = ?", (turn_id,)
        ).fetchone()
        if message is None:
            return None
        turn = self._connection.execute("SELECT status, error_code FROM turns WHERE id = ?", (turn_id,)).fetchone()
        if turn is None:
            return None
        outcome = {"completed": "completed", "error": "failed", "cancelled": "cancelled", "aborted": "cancelled"}.get(turn["status"])
        if outcome is None:
            return None
        result = None
        if outcome == "completed":
            row = self._connection.execute(
                "SELECT message_json FROM turn_messages WHERE turn_id = ? ORDER BY sequence DESC", (turn_id,)
            ).fetchall()
            for item in row:
                value = json.loads(item["message_json"])
                if value.get("role") == "assistant":
                    result = str(value.get("content") or "")[:12_000]
                    break
        self._connection.execute(
            "UPDATE session_collaboration_messages SET status = ?, result = ?, error = ?, updated_at = ? WHERE id = ?",
            (outcome, result, turn["error_code"], self._now_ms(), message["id"]),
        )
        updated = self._connection.execute("SELECT * FROM session_collaboration_messages WHERE id = ?", (message["id"],)).fetchone()
        return self._collaboration_insert_callback(updated) if updated else None

    def _recover_collaboration(self) -> None:
        with self._lock, self._connection:
            self._connection.execute(
                """UPDATE session_collaboration_messages SET status = 'interrupted', error = 'Execution interrupted by application restart', updated_at = ?
                   WHERE status = 'running' OR (status = 'queued' AND NOT EXISTS(SELECT 1 FROM turn_queue q WHERE q.session_message_id = session_collaboration_messages.id))""",
                (self._now_ms(),),
            )

    def _collaboration_cancel(self, params: dict[str, Any]) -> dict[str, Any]:
        session_id = str(params.get("sessionId") or "").strip()
        if not session_id:
            raise ValueError("sessionId is required")
        self._collaboration_title(session_id)
        selected = str(params.get("messageId") or "").strip() or None
        plugin = str(params.get("pluginId") or "").strip() or None
        source = str(params.get("sourceSessionId") or "").strip() or None
        if selected:
            row = self._connection.execute(
                "SELECT target_session_id FROM session_collaboration_messages WHERE id = ?", (selected,)
            ).fetchone()
            if row is None:
                raise KeyError("session message not found")
            if row["target_session_id"] != session_id:
                raise PermissionError("PERMISSION_DENIED: message belongs to another session")
        rows = self._connection.execute(
            """SELECT * FROM session_collaboration_messages
               WHERE target_session_id = ? AND status IN ('queued', 'running')
               AND (? IS NULL OR id = ?)""",
            (session_id, selected, selected),
        ).fetchall()
        message_ids: list[str] = []
        running_turn_ids: list[str] = []
        for row in rows:
            if (plugin and plugin != row["plugin_id"]) or (source and source != row["source_session_id"]):
                if selected:
                    raise PermissionError("PERMISSION_DENIED: cannot cancel another sender's message")
                continue
            if row["status"] == "running":
                if row["turn_id"]:
                    running_turn_ids.append(row["turn_id"])
                continue
            self._connection.execute("DELETE FROM turn_queue WHERE session_message_id = ?", (row["id"],))
            self._connection.execute(
                "UPDATE session_collaboration_messages SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'queued'",
                (self._now_ms(), row["id"]),
            )
            updated = self._connection.execute("SELECT * FROM session_collaboration_messages WHERE id = ?", (row["id"],)).fetchone()
            if updated:
                self._collaboration_insert_callback(updated)
            message_ids.append(row["id"])
        return {"sessionId": session_id, "cancelled": True, "sessionRetained": True, "messageIds": message_ids, "runningTurnIds": running_turn_ids}
