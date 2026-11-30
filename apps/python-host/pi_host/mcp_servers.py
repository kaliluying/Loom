"""MCP server records and their activation state.

An MCP server belongs to a project or the app, and whether it is active
depends on the session's project path. That is configuration, not turn
state, so it lives here; HostStore mixes the class in and keeps the RPC
entry points.
"""

import json
import sqlite3
import urllib.parse
from typing import Any


class McpServerMixin:
    """MCP server configuration of one Host store."""

    @staticmethod
    def _mcp_server_from_row(row: sqlite3.Row) -> dict[str, Any]:
        data = dict(row)
        for key, default in (
            ("args_json", []),
            ("env_json", {}),
            ("headers_json", {}),
        ):
            raw = data.pop(key, None)
            target_key = key.replace("_json", "")
            if isinstance(raw, str):
                try:
                    data[target_key] = json.loads(raw)
                except (TypeError, ValueError, json.JSONDecodeError):
                    data[target_key] = default
            else:
                data[target_key] = default
        data["enabled"] = bool(data.get("enabled", 1))
        return data

    @staticmethod
    def _is_mcp_server_active(server: dict[str, Any], project_path: str = "") -> bool:
        if not server.get("enabled", True):
            return False
        srv_proj = server.get("project_path") or ""
        if server.get("level") == "project" and srv_proj:
            if not project_path:
                return False
            if not self._path_matches(srv_proj, project_path):
                return False
        scope_raw = server.get("scope_json") or "{}"
        try:
            scope = json.loads(scope_raw) if isinstance(scope_raw, str) else (scope_raw or {})
        except (TypeError, ValueError, json.JSONDecodeError):
            scope = {}
        mode = scope.get("mode", "global")
        if mode == "global":
            return True
        if mode == "projects":
            if not project_path:
                return False
            projects = scope.get("projects") or []
            return any(
                isinstance(p, str) and self._path_matches(p, project_path)
                for p in projects
            )
        return True

    def list_mcp_servers(self, project_path: str = "", include_disabled: bool = False) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._connection.execute("SELECT * FROM mcp_servers ORDER BY created_at_ms ASC").fetchall()
            servers = [self._mcp_server_from_row(r) for r in rows]
            if not include_disabled:
                servers = [s for s in servers if s.get("enabled", True)]
            if project_path:
                servers = [s for s in servers if self._is_mcp_server_active(s, project_path)]
            return servers

    def get_mcp_server(self, server_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._connection.execute("SELECT * FROM mcp_servers WHERE id = ?", (server_id,)).fetchone()
            if not row:
                return None
            return self._mcp_server_from_row(row)

    def set_mcp_server(self, server: dict[str, Any]) -> dict[str, Any]:
        server_id = str(server.get("id") or "").strip()
        if not server_id:
            raise ValueError("id must be a non-empty string")
        label = str(server.get("label") or "").strip()
        if not label:
            raise ValueError("label must be a non-empty string")
        transport = str(server.get("transport") or "").strip().lower()
        if transport not in {"stdio", "http"}:
            raise ValueError(f"unsupported transport: {transport}")

        command = str(server.get("command") or "").strip()
        args = server.get("args") or []
        env = server.get("env") or {}
        url = str(server.get("url") or "").strip()
        headers = server.get("headers") or {}

        if transport == "stdio":
            if not command:
                raise ValueError("stdio transport requires non-empty command")
        elif transport == "http":
            if not url:
                raise ValueError("http transport requires non-empty url")
            parsed = urllib.parse.urlsplit(url)
            if parsed.scheme not in {"http", "https"}:
                raise ValueError(f"disallowed URL scheme: {parsed.scheme}")
            if not parsed.hostname:
                raise ValueError("http URL requires host")
            if parsed.username or parsed.password:
                raise ValueError("credentials in URL not allowed")
            cloud_metadata_hosts = {
                "169.254.169.254", "metadata.google.internal", "metadata",
                "instance-data", "100.100.100.200", "fd00:ec2::254",
            }
            if parsed.hostname.lower() in cloud_metadata_hosts:
                raise PermissionError("access to cloud metadata host is disallowed")

        timeout_seconds = int(server.get("timeout_seconds") or 0)
        enabled = 1 if server.get("enabled", True) else 0
        scope_json = str(server.get("scope_json") or "{}")
        description = str(server.get("description") or "")
        level = str(server.get("level") or "global")
        project_path = str(server.get("project_path") or "")
        now = self._clock()

        with self._lock, self._connection:
            existing = self._connection.execute("SELECT created_at_ms FROM mcp_servers WHERE id = ?", (server_id,)).fetchone()
            created_at_ms = existing[0] if existing else now
            self._connection.execute(
                """
                INSERT INTO mcp_servers (
                    id, label, transport, command, args_json, env_json,
                    url, headers_json, timeout_seconds, enabled, scope_json,
                    description, level, project_path, created_at_ms, updated_at_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    label = excluded.label,
                    transport = excluded.transport,
                    command = excluded.command,
                    args_json = excluded.args_json,
                    env_json = excluded.env_json,
                    url = excluded.url,
                    headers_json = excluded.headers_json,
                    timeout_seconds = excluded.timeout_seconds,
                    enabled = excluded.enabled,
                    scope_json = excluded.scope_json,
                    description = excluded.description,
                    level = excluded.level,
                    project_path = excluded.project_path,
                    updated_at_ms = excluded.updated_at_ms
                """,
                (
                    server_id, label, transport, command,
                    json.dumps(args), json.dumps(env),
                    url, json.dumps(headers), timeout_seconds, enabled,
                    scope_json, description, level, project_path,
                    created_at_ms, now,
                ),
            )
            return self.get_mcp_server(server_id)

    def delete_mcp_server(self, server_id: str) -> bool:
        with self._lock, self._connection:
            cursor = self._connection.execute("DELETE FROM mcp_servers WHERE id = ?", (server_id,))
            return cursor.rowcount > 0
