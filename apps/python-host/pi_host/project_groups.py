# pyright: reportAttributeAccessIssue=none
"""Project groups: how repositories are grouped in the sidebar.

A group owns roots, a memory note, and instructions that every session in
it inherits. That is configuration with its own migration, so it lives
here; HostStore mixes the class in.
"""

import hashlib
import json
import sqlite3
from pathlib import Path
from typing import Any


MAX_PROJECT_GROUP_NAME_CHARS = 80
MAX_PROJECT_GROUP_INSTRUCTIONS_BYTES = 32 * 1024
MAX_PROJECT_MEMORY_BYTES = 32 * 1024
MAX_PROJECT_GROUP_SESSION_ROOTS_BYTES = 8 * 1024 * 1024


class ProjectGroupMixin:
    """Project grouping of one Host store."""

    @staticmethod
    def canonical_project_root(raw: str) -> Path:
        if not raw or "\x00" in raw:
            raise ValueError("project_root must be a non-empty path")
        root = Path(raw).expanduser().resolve(strict=True)
        if not root.is_dir():
            raise ValueError("project_root must be a directory")
        return root

    @staticmethod
    def _stored_project_path(raw: str) -> Path:
        if not raw or "\x00" in raw:
            raise ValueError("project group root must be a non-empty path")
        return Path(raw).expanduser().resolve(strict=False)

    @staticmethod
    def _project_display_name(path: str) -> str:
        return Path(path).name or path

    @staticmethod
    def _memory_default() -> dict[str, Any]:
        return {"content": "", "entries": [], "updatedAt": 0}

    def _migrate_v1_project_groups(self) -> None:
        rows = self._connection.execute(
            "SELECT project_root, MIN(created_at_ms) AS created_at, "
            "MAX(updated_at_ms) AS updated_at FROM sessions GROUP BY project_root"
        ).fetchall()
        for row in rows:
            path = str(self._stored_project_path(row["project_root"]))
            group_id = "group_" + hashlib.sha256(path.encode()).hexdigest()[:32]
            self._connection.execute(
                "INSERT OR IGNORE INTO project_groups "
                "(id, name, primary_path, created_at_ms, updated_at_ms, last_opened_at_ms) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (
                    group_id,
                    self._project_display_name(path),
                    path,
                    row["created_at"],
                    row["updated_at"],
                    row["updated_at"],
                ),
            )
            self._connection.execute(
                "INSERT OR IGNORE INTO project_group_roots(group_id, path, name, position) "
                "VALUES (?, ?, ?, 0)",
                (group_id, path, self._project_display_name(path)),
            )
            self._ensure_project_group_settings(group_id)

    def replace_project_group_session_roots(self, session_roots: list[str]) -> None:
        """Replace the Python Session-root snapshot used by project group edits."""
        if not isinstance(session_roots, list):
            raise ValueError("project group session roots are invalid")
        normalized = {str(self._stored_project_path(path)) for path in session_roots}
        payload_size = len(self._json(sorted(normalized)).encode())
        if payload_size > MAX_PROJECT_GROUP_SESSION_ROOTS_BYTES:
            raise ValueError("project group session roots are too large")
        with self._lock, self._connection:
            self._connection.execute("DELETE FROM project_group_session_roots")
            self._connection.executemany(
                "INSERT INTO project_group_session_roots(path) VALUES (?)",
                [(path,) for path in sorted(normalized)],
            )

    def _ensure_project_group_settings(self, group_id: str) -> None:
        self._connection.execute(
            "INSERT OR IGNORE INTO project_group_settings "
            "(group_id, memory_json, instructions, updated_at_ms) VALUES (?, ?, '', 0)",
            (group_id, json.dumps(self._memory_default(), sort_keys=True)),
        )

    def _group_row(self, group_id: str) -> sqlite3.Row:
        row = self._connection.execute(
            "SELECT * FROM project_groups WHERE id = ?", (group_id,)
        ).fetchone()
        if row is None:
            raise KeyError("project group not found")
        return row

    def _group_record(self, group_id: str) -> dict[str, Any]:
        group = self._group_row(group_id)
        roots = self._connection.execute(
            "SELECT path, name, position FROM project_group_roots "
            "WHERE group_id = ? ORDER BY position ASC",
            (group_id,),
        ).fetchall()
        if not roots or roots[0]["path"] != group["primary_path"]:
            raise ValueError("project group primary root must be first")
        detached_paths = json.loads(group["detached_paths_json"])
        if not isinstance(detached_paths, list) or not all(
            isinstance(path, str) for path in detached_paths
        ):
            raise ValueError("project group detached roots are invalid")
        return {
            "id": group["id"],
            "name": group["name"],
            "primaryPath": group["primary_path"],
            "roots": [dict(root) for root in roots],
            "createdAt": group["created_at_ms"],
            "updatedAt": group["updated_at_ms"],
            "pinned": bool(group["pinned"]),
            "lastOpenedAt": group["last_opened_at_ms"],
            "legacy": False,
            "detachedPaths": detached_paths,
        }

    def list_project_groups(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._connection.execute(
                "SELECT id FROM project_groups ORDER BY pinned DESC, "
                "last_opened_at_ms DESC, lower(name) ASC"
            ).fetchall()
            return [self._group_record(row["id"]) for row in rows]

    def project_group_for_path(self, path: str) -> dict[str, Any] | None:
        canonical = str(self._stored_project_path(path))
        with self._lock:
            row = self._connection.execute(
                "SELECT group_id FROM project_group_roots WHERE path = ?", (canonical,)
            ).fetchone()
            return self._group_record(row["group_id"]) if row else None

    def create_project_group(
        self, name: str, paths: list[str]
    ) -> dict[str, Any]:
        name = name.strip()
        if not name or len(name) > MAX_PROJECT_GROUP_NAME_CHARS:
            raise ValueError("project group name is invalid")
        selected: list[str] = []
        for raw in paths:
            path = self._stored_project_path(raw)
            if not path.is_dir():
                raise ValueError(f"project group root is not a directory: {path}")
            value = str(path)
            if value in selected:
                continue
            selected.append(value)
        if not selected:
            raise ValueError("project group requires at least one folder")
        now = self._now_ms()
        group_id = self._id("group")
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            for path in selected:
                owner = self._connection.execute(
                    "SELECT group_id FROM project_group_roots WHERE path = ?", (path,)
                ).fetchone()
                if owner is not None:
                    raise ValueError(f"folder already belongs to a project group: {path}")
            self._connection.execute(
                "INSERT INTO project_groups "
                "(id, name, primary_path, created_at_ms, updated_at_ms, last_opened_at_ms) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (group_id, name, selected[0], now, now, now),
            )
            self._connection.executemany(
                "INSERT INTO project_group_roots(group_id, path, name, position) VALUES (?, ?, ?, ?)",
                [
                    (group_id, path, self._project_display_name(path), position)
                    for position, path in enumerate(selected)
                ],
            )
            self._ensure_project_group_settings(group_id)
            return self._group_record(group_id)

    def update_project_group(
        self,
        group_id: str,
        name: str,
        paths: list[str],
        primary: str | None = None,
    ) -> dict[str, Any]:
        name = name.strip()
        if not name or len(name) > MAX_PROJECT_GROUP_NAME_CHARS:
            raise ValueError("project group name is invalid")
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            current = self._group_row(group_id.strip())
            current_roots = {
                row["path"] for row in self._connection.execute(
                    "SELECT path FROM project_group_roots WHERE group_id = ?", (group_id,)
                )
            }
            selected: list[str] = []
            for raw in paths:
                value = str(self._stored_project_path(raw))
                if value in selected:
                    continue
                if value not in current_roots and not Path(value).is_dir():
                    raise ValueError(f"project group root is not a directory: {value}")
                owner = self._connection.execute(
                    "SELECT group_id FROM project_group_roots WHERE path = ?", (value,)
                ).fetchone()
                if owner is not None and owner["group_id"] != group_id:
                    raise ValueError(f"folder already belongs to a project group: {value}")
                selected.append(value)
            if not selected:
                raise ValueError("project group requires at least one folder")
            requested_primary = (
                str(self._stored_project_path(primary)) if primary else current["primary_path"]
            )
            if requested_primary not in selected:
                raise ValueError("the primary folder must be one of the group folders")
            removed = current_roots.difference(selected)
            if removed:
                placeholders = ",".join("?" for _ in removed)
                used = self._connection.execute(
                    f"SELECT 1 FROM ("
                    f"SELECT project_root AS path FROM sessions "
                    f"UNION SELECT path FROM project_group_session_roots"
                    f") WHERE path IN ({placeholders}) LIMIT 1",
                    tuple(removed),
                ).fetchone()
                if used is not None:
                    raise PermissionError("cannot detach a root still used by a Session")
            ordered = [requested_primary] + [path for path in selected if path != requested_primary]
            detached_paths = json.loads(current["detached_paths_json"])
            if not isinstance(detached_paths, list) or not all(
                isinstance(path, str) for path in detached_paths
            ):
                raise ValueError("project group detached roots are invalid")
            for path in sorted(removed):
                if path not in detached_paths:
                    detached_paths.append(path)
            detached_paths = [path for path in detached_paths if path not in ordered]
            now = self._now_ms()
            self._connection.execute(
                "UPDATE project_groups SET name = ?, primary_path = ?, updated_at_ms = ?, "
                "detached_paths_json = ? WHERE id = ?",
                (name, ordered[0], now, json.dumps(detached_paths), group_id),
            )
            self._connection.execute(
                "DELETE FROM project_group_roots WHERE group_id = ?", (group_id,)
            )
            self._connection.executemany(
                "INSERT INTO project_group_roots(group_id, path, name, position) VALUES (?, ?, ?, ?)",
                [
                    (group_id, path, self._project_display_name(path), position)
                    for position, path in enumerate(ordered)
                ],
            )
            return self._group_record(group_id)

    def rename_project_group(self, group_id: str, name: str) -> dict[str, Any]:
        name = name.strip()
        if not name or len(name) > MAX_PROJECT_GROUP_NAME_CHARS:
            raise ValueError("project group name is invalid")
        with self._lock, self._connection:
            self._group_row(group_id.strip())
            self._connection.execute(
                "UPDATE project_groups SET name = ?, updated_at_ms = ? WHERE id = ?",
                (name, self._now_ms(), group_id),
            )
            return self._group_record(group_id)

    def get_project_group_memory(self, group_id: str) -> dict[str, Any]:
        with self._lock, self._connection:
            self._group_row(group_id)
            self._ensure_project_group_settings(group_id)
            row = self._connection.execute(
                "SELECT memory_json FROM project_group_settings WHERE group_id = ?", (group_id,)
            ).fetchone()
            return json.loads(row["memory_json"])

    def set_project_group_memory(
        self, group_id: str, entries: Any
    ) -> dict[str, Any]:
        if not isinstance(entries, list):
            raise ValueError("project memory entries must be an array")
        normalized = []
        for entry in entries:
            if not isinstance(entry, dict) or not all(
                isinstance(entry.get(key), str) for key in ("id", "title", "content")
            ):
                raise ValueError("project memory entries are invalid")
            normalized.append({key: entry[key] for key in ("id", "title", "content")})
        content = "\n\n".join(f"## {entry['title']}\n\n{entry['content']}" for entry in normalized)
        if len(content.encode()) > MAX_PROJECT_MEMORY_BYTES:
            raise ValueError(f"project memory exceeds {MAX_PROJECT_MEMORY_BYTES} bytes")
        value = {"content": content, "entries": normalized, "updatedAt": self._now_ms()}
        with self._lock, self._connection:
            self._group_row(group_id)
            self._ensure_project_group_settings(group_id)
            self._connection.execute(
                "UPDATE project_group_settings SET memory_json = ?, updated_at_ms = ? WHERE group_id = ?",
                (json.dumps(value, sort_keys=True), value["updatedAt"], group_id),
            )
        return value

    def get_project_group_instructions(self, group_id: str) -> str:
        with self._lock, self._connection:
            self._group_row(group_id)
            self._ensure_project_group_settings(group_id)
            row = self._connection.execute(
                "SELECT instructions FROM project_group_settings WHERE group_id = ?", (group_id,)
            ).fetchone()
            return str(row["instructions"])

    def set_project_group_instructions(self, group_id: str, content: str) -> str:
        if not isinstance(content, str) or len(content.encode()) > MAX_PROJECT_GROUP_INSTRUCTIONS_BYTES:
            raise ValueError(f"project instructions exceed {MAX_PROJECT_GROUP_INSTRUCTIONS_BYTES} bytes")
        with self._lock, self._connection:
            self._group_row(group_id)
            self._ensure_project_group_settings(group_id)
            self._connection.execute(
                "UPDATE project_group_settings SET instructions = ?, updated_at_ms = ? WHERE group_id = ?",
                (content, self._now_ms(), group_id),
            )
        return content

    def project_group_context(self, path: str) -> dict[str, Any] | None:
        group = self.project_group_for_path(path)
        if group is None:
            return None
        return {
            "groupId": group["id"],
            "roots": group["roots"],
            "instructions": self.get_project_group_instructions(group["id"]),
            "memory": self.get_project_group_memory(group["id"]),
        }
