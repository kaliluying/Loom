# pyright: reportAttributeAccessIssue=none
"""Sessions: their lifecycle, transcript, and search.

A session is the unit the desktop lists, renames, archives, moves between
projects, and searches. Those methods share the session row and its
ordering rules, so they live here; HostStore mixes the class in and the
RPC entry points are unchanged.
"""

import json
import sqlite3
import sys
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def _initial_session_configuration(value: dict[str, Any] | None) -> dict[str, Any]:
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError("session configuration must be an object")
    choices = {
        "mode": ("agent", "plan", "goal"),
        "permissionMode": ("inherit", "ask", "accept-edits", "auto"),
        "thinkingLevel": ("off", "minimal", "low", "medium", "high", "xhigh", "max", "omit"),
    }
    for key, allowed in choices.items():
        if key in value and value[key] not in allowed:
            raise ValueError(f"invalid session {key}")
    for key in ("providerId", "modelId"):
        if key in value and value[key] is not None and (not isinstance(value[key], str) or len(value[key]) > 1024):
            raise ValueError(f"invalid session {key}")
    if "fastMode" in value and not isinstance(value["fastMode"], bool):
        raise ValueError("invalid session fastMode")
    keys = (*choices, "providerId", "modelId", "fastMode")
    return {key: value[key] for key in keys if key in value}


class SessionMixin:
    """Session lifecycle and transcript of one Host store."""

    def configure_session(self, session_id: str, value: dict[str, Any]) -> dict[str, Any]:
        patch = _initial_session_configuration(value)
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            session = self.get_session(session_id)
            meta = self.get_state("session_meta", session_id)
            if not isinstance(meta, dict):
                meta = {}
            meta.update(patch)
            mode = meta.pop("mode", session["mode"])
            permission_mode = meta.pop("permissionMode", session["permission_mode"])
            self._connection.execute(
                "UPDATE sessions SET mode = ?, permission_mode = ? WHERE id = ?",
                (mode, permission_mode, session_id),
            )
            self._connection.execute(
                "INSERT OR REPLACE INTO kv (ns, key, value_json, updated_at) VALUES ('session_meta', ?, ?, ?)",
                (session_id, self._json(meta), self._clock()),
            )
            return {**meta, "mode": mode, "permissionMode": permission_mode}

    def create_session(
        self, project_root: str, title: str, idempotency_key: str = "", isolated: bool = False,
        configuration: dict[str, Any] | None = None
    ) -> sqlite3.Row | dict[str, Any]:
        if len(title) > 256:
            raise ValueError("session title must not exceed 256 characters")
        raw_root = (project_root or "").strip()
        root = self.canonical_project_root(raw_root) if raw_root else None
        if root is None and isolated:
            raise ValueError("isolated sessions require a project root")
        title = title or "Untitled session"
        stored_root = str(root) if root is not None else ""
        configuration = _initial_session_configuration(configuration)
        request_hash = self._command_request_hash(
            idempotency_key,
            {"operation": "CreateSession", "projectRoot": stored_root, "title": title, "isolated": isolated,
             **({"configuration": configuration} if configuration else {})},
        )
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            previous = self._command_result(idempotency_key, request_hash)
            if previous is not None:
                return previous
            now = self._now_ms()
            session_id = self._id("sess")
            self._connection.execute(
                "INSERT INTO sessions(id, project_root, title, status, created_at_ms, updated_at_ms, mode, permission_mode) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (session_id, stored_root, title, "active", now, now,
                 configuration.get("mode", "agent"), configuration.get("permissionMode", "inherit")),
            )
            meta = {key: configuration[key] for key in ("providerId", "modelId", "thinkingLevel", "fastMode")
                    if key in configuration}
            if meta:
                self._connection.execute(
                    "INSERT INTO kv (ns, key, value_json, updated_at) VALUES ('session_meta', ?, ?, ?)",
                    (session_id, self._json(meta), now),
                )
            self._append_event(
                "session.created",
                session_id,
                {"projectRoot": stored_root, "title": title, "isolated": isolated},
            )
            if isolated:
                self._create_worktree(session_id, stored_root)
            result = self.get_session(session_id)
            if idempotency_key:
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES ('', ?, ?, ?)",
                    (idempotency_key, request_hash, json.dumps(dict(result), sort_keys=True)),
                )
            return result

    def get_session(self, session_id: str, *, include_deleted: bool = False) -> sqlite3.Row:
        with self._lock:
            row = self._connection.execute(
                "SELECT s.*, "
                "CASE WHEN EXISTS (SELECT 1 FROM session_collaboration_links l WHERE l.session_id = s.id) "
                "THEN json_set(COALESCE((SELECT value_json FROM kv WHERE ns = 'session_meta' AND key = s.id), '{}'), "
                "'$.createdBySessionId', (SELECT l.created_by_session_id FROM session_collaboration_links l WHERE l.session_id = s.id)) "
                "ELSE (SELECT value_json FROM kv WHERE ns = 'session_meta' AND key = s.id) END AS configuration_json, "
                "EXISTS (SELECT 1 FROM task_runs r WHERE r.session_id = s.id) AS scheduled_run, "
                "(SELECT branch FROM worktrees w WHERE w.session_id = s.id AND w.delegation_id IS NULL) AS worktree_branch, "
                "(SELECT status FROM worktrees w WHERE w.session_id = s.id AND w.delegation_id IS NULL) AS worktree_status, "
                "(SELECT setup_status FROM worktrees w WHERE w.session_id = s.id AND w.delegation_id IS NULL) AS worktree_setup_status "
                "FROM sessions s WHERE s.id = ?", (session_id,)
            ).fetchone()
        if row is None:
            raise KeyError("session not found")
        keys = row.keys() if hasattr(row, "keys") else []
        has_deleted = "deleted_at_ms" in keys
        deleted = row["deleted_at_ms"] if has_deleted else None
        if not include_deleted and (row["status"] == "soft_deleted" or (deleted is not None and deleted > 0)):
            raise KeyError("session not found")
        return row

    def list_sessions(
        self,
        include_archived: bool = True,
        include_deleted: bool = False,
        project_root: str = "",
    ) -> list[sqlite3.Row]:
        query = """SELECT sessions.*,
        CASE WHEN EXISTS (SELECT 1 FROM session_collaboration_links l WHERE l.session_id = sessions.id)
        THEN json_set(COALESCE((SELECT value_json FROM kv WHERE ns = 'session_meta' AND key = sessions.id), '{}'),
            '$.createdBySessionId', (SELECT l.created_by_session_id FROM session_collaboration_links l WHERE l.session_id = sessions.id))
        ELSE (SELECT value_json FROM kv WHERE ns = 'session_meta' AND key = sessions.id) END AS configuration_json, (
            SELECT COUNT(*) FROM turn_messages JOIN turns ON turns.id = turn_messages.turn_id
            WHERE turns.session_id = sessions.id
        ) AS message_count,
        EXISTS (SELECT 1 FROM task_runs r WHERE r.session_id = sessions.id) AS scheduled_run,
        (SELECT branch FROM worktrees w WHERE w.session_id = sessions.id AND w.delegation_id IS NULL) AS worktree_branch,
        (SELECT status FROM worktrees w WHERE w.session_id = sessions.id AND w.delegation_id IS NULL) AS worktree_status,
        (SELECT setup_status FROM worktrees w WHERE w.session_id = sessions.id AND w.delegation_id IS NULL) AS worktree_setup_status
        FROM sessions WHERE 1=1"""
        params: list[Any] = []
        if project_root:
            root = str(self.canonical_project_root(project_root))
            params.append(root)
        with self._lock:
            session_cols = {
                col[1] for col in self._connection.execute("PRAGMA table_info(sessions)")
            }
            if not include_deleted:
                if "deleted_at_ms" in session_cols:
                    query += " AND (sessions.deleted_at_ms IS NULL OR sessions.deleted_at_ms = 0)"
                query += " AND sessions.status != 'soft_deleted'"
            if not include_archived:
                query += " AND sessions.status != 'archived'"
            if project_root:
                query += " AND sessions.project_root = ?"
            query += " ORDER BY sessions.updated_at_ms DESC, sessions.created_at_ms DESC, sessions.id ASC"
            return self._connection.execute(query, params).fetchall()

    def rename_session(
        self, session_id: str, title: str, idempotency_key: str = ""
    ) -> sqlite3.Row | dict[str, Any]:
        title = title.strip()
        if not title:
            raise ValueError("session title must not be empty")
        if len(title) > 256:
            raise ValueError("session title must not exceed 256 characters")
        request_hash = self._command_request_hash(
            idempotency_key,
            {"operation": "RenameSession", "sessionId": session_id, "title": title},
        )
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            previous = self._command_result(idempotency_key, request_hash, session_id=session_id)
            if previous is not None:
                return previous
            session = self.get_session(session_id)
            now = self._now_ms()
            self._connection.execute(
                "UPDATE sessions SET title = ?, updated_at_ms = ? WHERE id = ?",
                (title, now, session_id),
            )
            self._append_event(
                "session.renamed",
                session_id,
                {"sessionId": session_id, "title": title, "previousTitle": session["title"]},
            )
            result = self.get_session(session_id)
            if idempotency_key:
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES (?, ?, ?, ?)",
                    (session_id, idempotency_key, request_hash, self._json(result)),
                )
            return result

    def archive_session(
        self, session_id: str, idempotency_key: str = ""
    ) -> sqlite3.Row | dict[str, Any]:
        request_hash = self._command_request_hash(
            idempotency_key,
            {"operation": "ArchiveSession", "sessionId": session_id},
        )
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            previous = self._command_result(idempotency_key, request_hash, session_id=session_id)
            if previous is not None:
                return previous
            self.get_session(session_id)
            now = self._now_ms()
            self._connection.execute(
                "UPDATE sessions SET status = 'archived', updated_at_ms = ? WHERE id = ?",
                (now, session_id),
            )
            self._append_event(
                "session.archived",
                session_id,
                {"sessionId": session_id, "archived": True},
            )
            result = self.get_session(session_id)
            if idempotency_key:
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES (?, ?, ?, ?)",
                    (session_id, idempotency_key, request_hash, self._json(result)),
                )
            return result

    def restore_session(
        self, session_id: str, idempotency_key: str = ""
    ) -> sqlite3.Row | dict[str, Any]:
        request_hash = self._command_request_hash(
            idempotency_key,
            {"operation": "RestoreSession", "sessionId": session_id},
        )
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            previous = self._command_result(idempotency_key, request_hash, session_id=session_id)
            if previous is not None:
                return previous
            self.get_session(session_id, include_deleted=True)
            now = self._now_ms()
            self._connection.execute(
                "UPDATE sessions SET status = 'active', deleted_at_ms = NULL, updated_at_ms = ? WHERE id = ?",
                (now, session_id),
            )
            self._append_event(
                "session.restored",
                session_id,
                {"sessionId": session_id, "archived": False},
            )
            result = self.get_session(session_id)
            if idempotency_key:
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES (?, ?, ?, ?)",
                    (session_id, idempotency_key, request_hash, self._json(result)),
                )
            return result

    def delete_session(
        self, session_id: str, mode: str = "trash", idempotency_key: str = ""
    ) -> dict[str, Any]:
        if mode not in ("trash", "permanent"):
            raise ValueError(f"Invalid deletion mode: {mode}")
        request_hash = self._command_request_hash(
            idempotency_key,
            {"operation": "DeleteSession", "sessionId": session_id, "mode": mode},
        )
        worktree: sqlite3.Row | None = None
        project_root = ""
        artifact_paths: list[Path] = []
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            previous = self._command_result(idempotency_key, request_hash, session_id=session_id)
            if previous is not None:
                return previous
            session = self.get_session(session_id, include_deleted=True)
            project_root = session["project_root"]
            active_turn = self._connection.execute(
                "SELECT id FROM turns WHERE session_id = ? AND status IN ('running', 'cancellation_requested')",
                (session_id,),
            ).fetchone()
            if active_turn is not None:
                raise RuntimeError("Cannot delete session with active turn")
            self.stop_session_background_tasks(session_id)
            worktree = self._worktree_row(session_id)
            now = self._now_ms()
            if mode == "trash":
                self._connection.execute(
                    "UPDATE turns SET status = 'cancelled' WHERE session_id = ? AND status = 'queued'",
                    (session_id,),
                )
                self._connection.execute(
                    "UPDATE capability_grants SET revoked = 1 WHERE session_id = ? AND revoked = 0",
                    (session_id,),
                )
                self._connection.execute(
                    "UPDATE sessions SET status = 'soft_deleted', deleted_at_ms = ?, updated_at_ms = ? WHERE id = ?",
                    (now, now, session_id),
                )
                self._connection.execute(
                    "DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?", (session_id,)
                )
                self._append_event(
                    "session.deleted",
                    session_id,
                    {"sessionId": session_id, "mode": "trash"},
                )
            else:
                artifact_paths = self._artifacts.detach_session_artifacts(session_id)
                self._connection.execute(
                    "DELETE FROM tasks WHERE session_id = ?", (session_id,)
                )
                self._connection.execute(
                    "DELETE FROM turn_messages WHERE turn_id IN (SELECT id FROM turns WHERE session_id = ?)",
                    (session_id,),
                )
                self._connection.execute(
                    "DELETE FROM turn_usage WHERE turn_id IN (SELECT id FROM turns WHERE session_id = ?)",
                    (session_id,),
                )
                self._connection.execute(
                    "DELETE FROM turn_notifications WHERE turn_id IN (SELECT id FROM turns WHERE session_id = ?)",
                    (session_id,),
                )
                self._connection.execute("DELETE FROM session_compactions WHERE session_id = ?", (session_id,))
                self._connection.execute("DELETE FROM turns WHERE session_id = ?", (session_id,))
                self._connection.execute("DELETE FROM capability_grants WHERE session_id = ?", (session_id,))
                self._connection.execute("DELETE FROM idempotency WHERE session_id = ?", (session_id,))
                self._connection.execute(
                    "DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?", (session_id,)
                )
                self._connection.execute("DELETE FROM sessions WHERE id = ?", (session_id,))
                self._edit_registers.pop(session_id, None)
                self._append_event(
                    "session.deleted",
                    session_id,
                    {"sessionId": session_id, "mode": "permanent"},
                )
            outcome = {"ok": True, "sessionId": session_id, "mode": mode}
            if idempotency_key:
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES (?, ?, ?, ?)",
                    (session_id, idempotency_key, request_hash, json.dumps(outcome, sort_keys=True)),
                )
        if worktree is not None:
            try:
                cleaned = self._remove_worktree(worktree, session_id, project_root)
                if not cleaned:
                    print(
                        f"worktree cleanup deferred for session {session_id}: git repository is unavailable",
                        file=sys.stderr,
                    )
            except Exception as error:
                # The session deletion is committed; a cleanup failure must not
                # turn it into an error. The orphaned row is retried at startup.
                print(f"worktree cleanup deferred for session {session_id}: {error}", file=sys.stderr)
        for path in artifact_paths:
            try:
                path.unlink()
            except OSError:
                pass
        return outcome

    def move_session_project(
        self, session_id: str, new_project_root: str, idempotency_key: str = ""
    ) -> sqlite3.Row | dict[str, Any]:
        try:
            root = self.canonical_project_root(new_project_root)
            if not root.is_dir():
                raise ValueError(f"Project path is not a directory: {new_project_root}")
        except (ValueError, FileNotFoundError, OSError) as exc:
            raise ValueError(f"Project path is not a directory: {new_project_root}") from exc
        request_hash = self._command_request_hash(
            idempotency_key,
            {"operation": "MoveSessionProject", "sessionId": session_id, "projectRoot": str(root)},
        )
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            previous = self._command_result(idempotency_key, request_hash, session_id=session_id)
            if previous is not None:
                return previous
            session = self.get_session(session_id)
            active_turn = self._connection.execute(
                "SELECT id FROM turns WHERE session_id = ? AND status IN ('running', 'cancellation_requested')",
                (session_id,),
            ).fetchone()
            if active_turn is not None:
                raise RuntimeError("Cannot move a running session")
            self._connection.execute(
                "UPDATE capability_grants SET revoked = 1 WHERE session_id = ? AND revoked = 0",
                (session_id,),
            )
            now = self._now_ms()
            self._connection.execute(
                "UPDATE sessions SET project_root = ?, updated_at_ms = ? WHERE id = ?",
                (str(root), now, session_id),
            )
            self._append_event(
                "session.moved",
                session_id,
                {"sessionId": session_id, "oldProjectRoot": session["project_root"], "newProjectRoot": str(root)},
            )
            result = self.get_session(session_id)
            if idempotency_key:
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES (?, ?, ?, ?)",
                    (session_id, idempotency_key, request_hash, self._json(result)),
                )
            return result

    def search_sessions(
        self, query: str, offset: int = 0, limit: int = 30, include_archived: bool = True
    ) -> dict[str, Any]:
        query = query.strip()
        if len(query) > 500:
            raise ValueError("query exceeds 500 characters")
        if not query:
            return {"hits": [], "nextOffset": None}
        offset = max(0, offset)
        limit = max(1, min(limit, 500))
        q_lower = query.lower()

        with self._lock:
            session_cols = {
                col[1] for col in self._connection.execute("PRAGMA table_info(sessions)")
            }
            session_filter = "s.status != 'soft_deleted'"
            if "deleted_at_ms" in session_cols:
                session_filter += " AND (s.deleted_at_ms IS NULL OR s.deleted_at_ms = 0)"
            if not include_archived:
                session_filter += " AND s.status != 'archived'"
            sql = ("SELECT s.*, EXISTS (SELECT 1 FROM task_runs r WHERE r.session_id = s.id) AS scheduled_run "
                   f"FROM sessions s WHERE {session_filter}")
            sql += " ORDER BY updated_at_ms DESC, created_at_ms DESC, id ASC"
            candidate_sessions = self._connection.execute(sql).fetchall()

            # Match the message index instead of parsing every stored message in Python:
            # a full library scan took about ten seconds before the index existed.
            match_filter = (
                f"{session_filter} AND ("
                "(tm.search_text IS NOT NULL AND instr(tm.search_text, :query) > 0)"
                " OR (tm.search_text IS NULL AND instr(lower(tm.message_json), :query) > 0))"
            )
            join_sessions = (
                "FROM turn_messages tm JOIN turns t ON t.id = tm.turn_id "
                f"JOIN sessions s ON s.id = t.session_id WHERE {match_filter}"
            )
            match_counts: dict[str, int] = {}
            match_snippets: dict[str, list[dict[str, Any]]] = {}
            for row in self._connection.execute(
                "SELECT session_id, total, message_json FROM ("
                " SELECT t.session_id AS session_id,"
                " COUNT(*) OVER (PARTITION BY t.session_id) AS total,"
                " tm.message_json AS message_json,"
                " ROW_NUMBER() OVER (PARTITION BY t.session_id ORDER BY t.created_at_ms ASC, t.rowid ASC, tm.sequence ASC) AS rank"
                f" {join_sessions}) WHERE rank <= 2",
                {"query": q_lower},
            ):
                match_counts[row["session_id"]] = row["total"]
                try:
                    message = json.loads(row["message_json"])
                except (TypeError, ValueError, json.JSONDecodeError):
                    continue
                if not isinstance(message, dict):
                    continue
                match = self._search_match(message, query, q_lower)
                if match is None:
                    continue
                match_snippets.setdefault(row["session_id"], []).append(match)

            hits = []
            for session in candidate_sessions:
                title = session["title"]
                project_root = session["project_root"]
                project_name = self._project_display_name(project_root)
                metadata_match = (q_lower in title.lower()) or (q_lower in project_name.lower())
                message_count = match_counts.get(session["id"], 0)
                matching_messages = match_snippets.get(session["id"], [])
                for match in matching_messages:
                    if not match["createdAt"]:
                        match["createdAt"] = datetime.fromtimestamp(
                            session["created_at_ms"] / 1000.0, timezone.utc
                        ).isoformat()

                if metadata_match or message_count > 0:
                    hits.append({
                        "session": dict(session),
                        "projectName": project_name,
                        "metadataMatch": metadata_match,
                        "messageCount": message_count,
                        "matches": matching_messages[:2],
                    })

            total_hits = len(hits)
            paged_hits = hits[offset : offset + limit]
            next_offset = (offset + limit) if (offset + limit < total_hits) else None
            return {"hits": paged_hits, "nextOffset": next_offset}

    def _session_messages(self, session_id: str) -> list[dict[str, Any]]:
        with self._lock:
            self.get_session(session_id)
            rows = self._connection.execute(
                """SELECT tm.message_json FROM turn_messages tm
                   JOIN turns t ON t.id = tm.turn_id
                   WHERE t.session_id = ?
                   ORDER BY t.created_at_ms ASC, t.rowid ASC, tm.sequence ASC""",
                (session_id,),
            ).fetchall()
        messages: list[dict[str, Any]] = []
        for row in rows:
            try:
                value = json.loads(row[0])
            except (TypeError, ValueError, json.JSONDecodeError):
                continue
            if isinstance(value, dict):
                messages.append(value)
        return messages

    def _session_message_rows(self, session_id: str) -> list[tuple[dict[str, Any], str]]:
        self.get_session(session_id)
        rows = self._connection.execute(
            """SELECT tm.message_json, tm.turn_id FROM turn_messages tm
               JOIN turns t ON t.id = tm.turn_id
               WHERE t.session_id = ?
               ORDER BY t.created_at_ms ASC, t.rowid ASC, tm.sequence ASC""",
            (session_id,),
        ).fetchall()
        messages: list[tuple[dict[str, Any], str]] = []
        for row in rows:
            try:
                value = json.loads(row["message_json"])
            except (TypeError, ValueError, json.JSONDecodeError):
                continue
            if isinstance(value, dict):
                messages.append((value, str(row["turn_id"])))
        return messages

    def _rewrite_session_messages(self, session_id: str, messages: list[dict[str, Any]]) -> None:
        normalized = [self._validate_turn_message(message) for message in messages]
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            self._rewrite_session_messages_locked(session_id, normalized)

    def _rewrite_session_messages_locked(
        self, session_id: str, normalized: list[dict[str, Any]]
    ) -> None:
        self.get_session(session_id)
        previous = self._session_message_rows(session_id)
        before = [message for message, _ in previous]
        owners = {
            str(message["id"]): turn_id
            for message, turn_id in previous
            if isinstance(message.get("id"), str) and message["id"]
        }
        turn = self._connection.execute(
            "SELECT id FROM turns WHERE session_id = ? ORDER BY created_at_ms ASC, rowid ASC LIMIT 1",
            (session_id,),
        ).fetchone()
        if turn is None:
            fallback_turn_id = self._id("rewrite")
            now = self._now_ms()
            self._connection.execute(
                """INSERT INTO turns(
                   id, session_id, task_id, runtime_generation, owner, lease_token,
                   lease_expires_at_ms, status, created_at_ms, updated_at_ms
                ) VALUES (?, ?, '', 1, 'electron-main', ?, 0, 'completed', ?, ?)""",
                (fallback_turn_id, session_id, f"migrated_{fallback_turn_id}", now, now),
            )
        else:
            fallback_turn_id = str(turn["id"])
        turn_order = list(dict.fromkeys(turn_id for _, turn_id in previous))
        if fallback_turn_id not in turn_order:
            turn_order.append(fallback_turn_id)
        turn_rank = {turn_id: index for index, turn_id in enumerate(turn_order)}
        self._connection.execute(
            "DELETE FROM turn_messages WHERE turn_id IN (SELECT id FROM turns WHERE session_id = ?)",
            (session_id,),
        )
        next_sequence: dict[str, int] = {}
        last_turn_id = fallback_turn_id
        last_turn_rank = -1
        for index, message in enumerate(normalized):
            message_id = message.get("id")
            turn_id = owners.get(str(message_id))
            if turn_id is None and index < len(previous):
                turn_id = previous[index][1]
            if turn_id is None and previous:
                turn_id = previous[min(index - 1, len(previous) - 1)][1] if index > 0 else previous[0][1]
            if turn_id is None:
                turn_id = fallback_turn_id
            rank = turn_rank.get(turn_id, 0)
            if rank < last_turn_rank:
                turn_id = last_turn_id
                rank = last_turn_rank
            last_turn_id = turn_id
            last_turn_rank = rank
            sequence = next_sequence.get(turn_id, 0)
            next_sequence[turn_id] = sequence + 1
            self._connection.execute(
                "INSERT INTO turn_messages(turn_id, sequence, message_json, search_text, message_id) "
                "VALUES (?, ?, ?, ?, ?)",
                (turn_id, sequence, self._json(message), self._search_text(message), message["id"]),
            )
        self._invalidate_session_compactions(session_id, before, normalized)
        self._connection.execute(
            "UPDATE sessions SET updated_at_ms = ? WHERE id = ?", (self._now_ms(), session_id)
        )

    def _invalidate_session_compactions(
        self, session_id: str, before: list[dict[str, Any]], after: list[dict[str, Any]]
    ) -> None:
        rows = self._connection.execute(
            "SELECT id, through_message_id FROM session_compactions WHERE session_id = ?",
            (session_id,),
        ).fetchall()
        for row in rows:
            anchor = row["through_message_id"]
            old_end = next((index for index, message in enumerate(before) if message.get("id") == anchor), -1)
            new_end = next((index for index, message in enumerate(after) if message.get("id") == anchor), -1)
            if old_end < 0 or new_end < 0 or self._json(before[:old_end + 1]) != self._json(after[:new_end + 1]):
                self._connection.execute("DELETE FROM session_compactions WHERE id = ?", (row["id"],))

    def _truncate_session_from(
        self,
        session_id: str,
        from_message_id: str = "",
        truncate_before: int | None = None,
    ) -> dict[str, Any]:
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            self.get_session(session_id)
            messages = self._session_messages(session_id)
            message_id = from_message_id.strip()
            if message_id:
                cut = next(
                    (index for index, message in enumerate(messages) if message.get("id") == message_id),
                    None,
                )
                if cut is None:
                    raise KeyError("truncateFromMessageId is not in this session")
            elif truncate_before is not None:
                if truncate_before < 0:
                    raise ValueError("truncateBefore must be non-negative")
                cut = min(truncate_before, len(messages))
            else:
                raise ValueError("fromMessageId or truncateBefore required")

            discarded = messages[cut:]
            if discarded and discarded[0].get("sessionMessage") is not None:
                raise PermissionError("session messages cannot be edited or regenerated")

            aborted_turn_id: str | None = None
            active = self._connection.execute(
                "SELECT id FROM turns WHERE session_id = ? "
                "AND status IN ('running', 'cancellation_requested') "
                "ORDER BY created_at_ms ASC, rowid ASC LIMIT 1",
                (session_id,),
            ).fetchone()
            if active is not None:
                aborted_turn_id = str(active["id"])
                self._end_turn_compat_locked(
                    aborted_turn_id,
                    status="aborted",
                    error_code="TURN_ABORTED",
                    create_notification=False,
                )

            revision: dict[str, Any] | None = None
            root = next(
                (
                    message for message in discarded
                    if message.get("role") == "user" and str(message.get("id") or "").strip()
                ),
                None,
            )
            if root is not None:
                root_user_id = str(root.get("revisionRootId") or root["id"])
                existing_rows = self._connection.execute(
                    "SELECT revision_index, is_active FROM message_revisions "
                    "WHERE session_id = ? AND root_user_id = ? ORDER BY revision_index ASC",
                    (session_id, root_user_id),
                ).fetchall()
                stamped = int(root.get("activeRevision") or 0)
                target = next(
                    (row for row in existing_rows if stamped > 0 and row["revision_index"] == stamped),
                    None,
                )
                if target is None and stamped <= 0:
                    target = next((row for row in existing_rows if row["is_active"]), None)
                if target is not None:
                    self._connection.execute(
                        """UPDATE message_revisions
                           SET messages_json = ?, message_count = ?
                           WHERE session_id = ? AND root_user_id = ? AND revision_index = ?""",
                        (
                            self._json(discarded),
                            len(discarded),
                            session_id,
                            root_user_id,
                            target["revision_index"],
                        ),
                    )
                else:
                    current = self._connection.execute(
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
                            current,
                            self._json(discarded),
                            len(discarded),
                            self._now_ms(),
                        ),
                    )
                revision_count = len(existing_rows) + (1 if target is not None else 2)
                revision = {
                    "rootUserId": root_user_id,
                    "revisionCount": revision_count,
                    "activeRevision": revision_count,
                }

            self._rewrite_session_messages_locked(session_id, [
                self._validate_turn_message(message) for message in messages[:cut]
            ])
            self._connection.execute(
                "DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?",
                (session_id,),
            )
            return {
                "ok": True,
                "keptCount": cut,
                "discardedCount": len(discarded),
                "abortedTurnId": aborted_turn_id,
                "revision": revision,
            }

    def active_session_turn(self, session_id: str) -> sqlite3.Row | None:
        with self._lock:
            return self._connection.execute(
                "SELECT id, status FROM turns WHERE session_id = ? "
                "AND status IN ('running', 'cancellation_requested') LIMIT 1",
                (session_id,),
            ).fetchone()

    @contextmanager
    def session_transcript_window(self, session_id: str, before: int | None, around: str, limit: int):
        with self._lock, self._connection:
            self._connection.execute("BEGIN")
            session = self.get_session(session_id)
            source = "FROM turn_messages m JOIN turns t ON t.id = m.turn_id WHERE t.session_id = ?"
            order = "t.created_at_ms, t.rowid, m.sequence"
            count = self._connection.execute(f"SELECT COUNT(*) {source}", (session_id,)).fetchone()[0]
            focus = None
            if around:
                target = self._connection.execute(
                    f"SELECT position, message_json FROM (SELECT ROW_NUMBER() OVER (ORDER BY {order}) - 1 "
                    f"AS position, m.message_json, m.message_id {source}) "
                    "WHERE message_id = ? OR (message_id IS NULL AND json_extract(message_json, '$.id') = ?) "
                    "ORDER BY position DESC LIMIT 1",
                    (session_id, around, around),
                ).fetchone()
                if target is None:
                    yield None
                    return
                pivot = target["position"]
                focus = json.loads(target["message_json"])
                start = max(0, pivot - limit // 2)
                end = min(count, start + limit)
            else:
                end = min(count, before) if before is not None else count
                start = max(0, end - limit)
                pivot = end

            reverse = "t.created_at_ms DESC, t.rowid DESC, m.sequence DESC"
            left = self._connection.execute(
                f"SELECT m.message_json {source} ORDER BY {reverse} LIMIT ? OFFSET ?",
                (session_id, pivot - start, count - pivot),
            )
            right = self._connection.execute(
                f"SELECT m.message_json {source} ORDER BY {order} LIMIT ? OFFSET ?",
                (session_id, end - pivot - 1, pivot + 1),
            ) if focus is not None else ()
            parent = None
            if focus and focus.get("parentToolCallId"):
                row = self._connection.execute(
                    f"SELECT m.message_json {source} AND json_extract(m.message_json, '$.toolCallId') = ? "
                    "AND json_extract(m.message_json, '$.role') = 'tool' "
                    f"ORDER BY {reverse} LIMIT 1",
                    (session_id, focus["parentToolCallId"]),
                ).fetchone()
                if row is not None:
                    parent = json.loads(row["message_json"])
            yield session, count, pivot, focus, left, right, parent

    def get_session_detail(
        self, session_id: str, *, exclude_turn_id: str = "", exclude_user_message_id: str = ""
    ) -> dict[str, Any]:
        session = self.get_session(session_id)
        compactions = self.list_compactions(session_id)
        messages = []
        for row in self.transcript(session_id):
            message = json.loads(row["message_json"])
            if (exclude_turn_id and exclude_user_message_id and row["turn_id"] == exclude_turn_id
                    and message.get("role") == "user" and message.get("id") == exclude_user_message_id):
                continue
            messages.append(message)
        return {
            **dict(session),
            "messages": messages,
            "compactions": compactions,
            "compaction": compactions[-1] if compactions else None,
        }

    def find_reusable_session(self, task_id: str, workspace_path: str | None) -> str | None:
        if workspace_path and Path(workspace_path).is_dir():
            target_path = str(self.canonical_project_root(workspace_path))
        else:
            target_path = str(self._scheduled_scratch_dir())
        with self._lock:
            row = self._connection.execute(
                "SELECT r.session_id FROM task_runs r "
                "JOIN sessions s ON s.id = r.session_id "
                "WHERE r.task_id = ? AND r.session_id IS NOT NULL "
                "  AND (s.deleted_at_ms IS NULL OR s.deleted_at_ms = 0) "
                "  AND s.status != 'soft_deleted' "
                "  AND s.project_root = ? "
                "ORDER BY r.started_at DESC LIMIT 1",
                (task_id, target_path),
            ).fetchone()
            return row[0] if row else None
