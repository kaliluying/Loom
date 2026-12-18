# pyright: reportAttributeAccessIssue=none
"""Credentials, secrets, and capability admission for the Host store.

These decide whether a browser action, MCP tool, or plugin tool may run and
resolve the secret it runs with. They were part of store.py; they live here
because a capability gate is read on its own more often than the persistence
methods around it. HostStore mixes the class in, so every call site keeps
calling `store.admit_*`.
"""

import hashlib
import json
import sqlite3
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable

from .network_policy import is_cloud_metadata_host
from .secrets import secret_ref_for_credential
from .workspace_search import _sensitive


class AdmissionMixin:
    """Admission checks, credentials, and secrets of one Host store."""

    def set_secret(self, secret_ref: str, value: str) -> None:
        if not secret_ref:
            raise ValueError("secret_ref required")
        with self._lock:
            pending = self._provider_secret_cleanup_pending(secret_ref)
            self.secrets.set(secret_ref, value, durable=pending)
            if pending:
                # A fixed OAuth reference can be written again after a clear.
                with self._connection:
                    self._forget_provider_secret_cleanup(secret_ref)

    def get_secret(self, secret_ref: str) -> str | None:
        if not secret_ref:
            raise ValueError("secret_ref required")
        with self._lock:
            if self._provider_secret_cleanup_pending(secret_ref):
                return None
            return self.secrets.get(secret_ref)

    def has_secret(self, secret_ref: str) -> bool:
        if not secret_ref:
            raise ValueError("secret_ref required")
        with self._lock:
            return not self._provider_secret_cleanup_pending(secret_ref) and self.secrets.has(secret_ref)

    def delete_secret(self, secret_ref: str) -> None:
        if not secret_ref:
            raise ValueError("secret_ref required")
        self.secrets.delete(secret_ref)

    def set_provider_secret(self, id: str, secret_value: str) -> dict[str, Any]:
        return self.update_provider(id=id, secret_value=secret_value)

    def resolve_provider_secret(
        self,
        *,
        session_id: str,
        provider_id: str,
        purpose: str = "",
        turn_id: str = "",
        runtime_generation: int = 0,
        owner: str = "",
        lease_token: str = "",
        principal: str = "electron-main",
    ) -> dict[str, Any]:
        failure = None
        result = None
        with self._lock, self._connection:
            if principal not in {"electron-main", "agent-runtime"}:
                failure = PermissionError("unauthorized principal")
                if session_id:
                    self._append_event(
                        "audit.provider.secret",
                        session_id,
                        {
                            "principal": principal,
                            "sessionId": session_id,
                            "providerId": provider_id,
                            "purpose": purpose or "",
                            "decision": "denied",
                            "secretLength": 0,
                            "secretHash": "",
                            "reason": "unauthorized_principal",
                        },
                    )
            else:
                try:
                    if session_id:
                        self.get_session(session_id)
                    if turn_id:
                        self._turn_for_lease(
                            turn_id=turn_id,
                            session_id=session_id,
                            task_id="",
                            runtime_generation=runtime_generation,
                            owner=owner,
                            lease_token=lease_token,
                        )
                    row = self._connection.execute("SELECT * FROM providers WHERE id = ?", (provider_id,)).fetchone()
                    if not row:
                        failure = KeyError("provider not found")
                        if session_id:
                            self._append_event(
                                "audit.provider.secret",
                                session_id,
                                {
                                    "principal": principal,
                                    "sessionId": session_id,
                                    "providerId": provider_id,
                                    "purpose": purpose or "",
                                    "decision": "denied",
                                    "secretLength": 0,
                                    "secretHash": "",
                                    "reason": "provider_not_found",
                                },
                            )
                    else:
                        provider = dict(row)
                        auth_kind = provider.get("auth_kind") or "api_key_and_base_url"
                        if auth_kind == "none":
                            if session_id:
                                self._append_event(
                                    "audit.provider.secret",
                                    session_id,
                                    {
                                        "principal": principal,
                                        "sessionId": session_id,
                                        "providerId": provider_id,
                                        "purpose": purpose or "",
                                        "decision": "allowed",
                                        "secretLength": 0,
                                        "secretHash": "",
                                    },
                                )
                            result = {
                                "provider_id": provider_id,
                                "secret_value": "",
                                "auth_kind": "none",
                                "base_url": provider.get("base_url") or "",
                                "api_style": provider.get("api_style") or "",
                            }
                        else:
                            secret_ref = self._provider_api_key_reference(provider)
                            try:
                                secret_value = self.secrets.get(secret_ref) if secret_ref else None
                            except (OSError, ValueError, UnicodeDecodeError):
                                secret_value = None
                            if not secret_value:
                                failure = ValueError("PROVIDER_SECRET_MISSING")
                                if session_id:
                                    self._append_event(
                                        "audit.provider.secret",
                                        session_id,
                                        {
                                            "principal": principal,
                                            "sessionId": session_id,
                                            "providerId": provider_id,
                                            "purpose": purpose or "",
                                            "decision": "denied",
                                            "secretLength": 0,
                                            "secretHash": "",
                                            "reason": "secret_missing",
                                        },
                                    )
                            else:
                                secret_hash = hashlib.sha256(secret_value.encode("utf-8")).hexdigest()
                                if session_id:
                                    self._append_event(
                                        "audit.provider.secret",
                                        session_id,
                                        {
                                            "principal": principal,
                                            "sessionId": session_id,
                                            "providerId": provider_id,
                                            "purpose": purpose or "",
                                            "decision": "allowed",
                                            "secretLength": len(secret_value),
                                            "secretHash": secret_hash,
                                        },
                                    )
                                result = {
                                    "provider_id": provider_id,
                                    "secret_value": secret_value,
                                    "auth_kind": auth_kind,
                                    "base_url": provider.get("base_url") or "",
                                    "api_style": provider.get("api_style") or "",
                                }
                except Exception as err:
                    if failure is None:
                        failure = err
        if failure is not None:
            raise failure
        assert result is not None
        return result

    def _credential_from_row(self, row: sqlite3.Row) -> dict[str, Any]:
        data = dict(row)
        secret_ref = data.get("secret_ref") or ""
        data["has_secret"] = bool(secret_ref and self.secrets.has(secret_ref))
        return data

    def list_credentials(self, credential_type: str = "") -> list[dict[str, Any]]:
        with self._lock:
            if credential_type:
                rows = self._connection.execute(
                    "SELECT * FROM credentials WHERE credential_type = ? ORDER BY created_at_ms ASC",
                    (credential_type,),
                ).fetchall()
            else:
                rows = self._connection.execute(
                    "SELECT * FROM credentials ORDER BY created_at_ms ASC"
                ).fetchall()
            return [self._credential_from_row(r) for r in rows]

    def get_credential(self, id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._connection.execute("SELECT * FROM credentials WHERE id = ?", (id,)).fetchone()
            return self._credential_from_row(row) if row else None

    def set_credential(
        self,
        *,
        id: str,
        credential_type: str = "user",
        purpose: str = "",
        secret_value: str = "",
        description: str = "",
    ) -> dict[str, Any]:
        if not id or len(id) > 256:
            raise ValueError("credential id must contain 1 to 256 characters")
        if credential_type not in {"user", "mcp", "plugin"}:
            raise ValueError("credential_type must be user, mcp, or plugin")
        now = self._now_ms()
        ref = secret_ref_for_credential(credential_type, id, purpose)
        with self._lock, self._connection:
            if secret_value:
                self.secrets.set(ref, secret_value)
            row = self._connection.execute("SELECT * FROM credentials WHERE id = ?", (id,)).fetchone()
            if row:
                self._connection.execute(
                    "UPDATE credentials SET credential_type = ?, purpose = ?, secret_ref = ?, description = ?, updated_at_ms = ? WHERE id = ?",
                    (credential_type, purpose, ref, description, now, id),
                )
            else:
                self._connection.execute(
                    "INSERT INTO credentials(id, credential_type, purpose, secret_ref, description, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (id, credential_type, purpose, ref, description, now, now),
                )
            updated = self._connection.execute("SELECT * FROM credentials WHERE id = ?", (id,)).fetchone()
            return self._credential_from_row(updated)

    def delete_credential(self, id: str) -> bool:
        with self._lock, self._connection:
            row = self._connection.execute("SELECT * FROM credentials WHERE id = ?", (id,)).fetchone()
            if not row:
                return False
            ref = row["secret_ref"]
            if ref:
                self.secrets.delete(ref)
            self._connection.execute("DELETE FROM credentials WHERE id = ?", (id,))
            return True

    def resolve_credential(
        self,
        *,
        session_id: str,
        credential_id: str,
        purpose: str = "",
        turn_id: str = "",
        runtime_generation: int = 0,
        owner: str = "",
        lease_token: str = "",
        principal: str = "electron-main",
    ) -> dict[str, Any]:
        failure = None
        result = None
        with self._lock, self._connection:
            is_mcp = principal.startswith("mcp:")
            is_plugin = principal.startswith("plugin:")
            if principal not in {"electron-main", "agent-runtime"} and not is_mcp and not is_plugin:
                failure = PermissionError("unauthorized principal")
                if session_id:
                    self._append_event(
                        "audit.credential.resolved",
                        session_id,
                        {
                            "principal": principal,
                            "sessionId": session_id,
                            "credentialId": credential_id,
                            "purpose": purpose or "",
                            "decision": "denied",
                            "secretLength": 0,
                            "secretHash": "",
                            "reason": "unauthorized_principal",
                        },
                    )
            else:
                try:
                    if session_id:
                        self.get_session(session_id)
                    if turn_id:
                        self._turn_for_lease(
                            turn_id=turn_id,
                            session_id=session_id,
                            task_id="",
                            runtime_generation=runtime_generation,
                            owner=owner,
                            lease_token=lease_token,
                        )
                    row = self._connection.execute("SELECT * FROM credentials WHERE id = ?", (credential_id,)).fetchone()
                    if not row:
                        failure = KeyError("credential not found")
                        if session_id:
                            self._append_event(
                                "audit.credential.resolved",
                                session_id,
                                {
                                    "principal": principal,
                                    "sessionId": session_id,
                                    "credentialId": credential_id,
                                    "purpose": purpose or "",
                                    "decision": "denied",
                                    "secretLength": 0,
                                    "secretHash": "",
                                    "reason": "credential_not_found",
                                },
                            )
                    else:
                        cred = dict(row)
                        cred_type = cred.get("credential_type") or "user"
                        if is_mcp and cred_type != "mcp":
                            failure = PermissionError("unauthorized principal for user credential")
                            if session_id:
                                self._append_event(
                                    "audit.credential.resolved",
                                    session_id,
                                    {
                                        "principal": principal,
                                        "sessionId": session_id,
                                        "credentialId": credential_id,
                                        "credentialType": cred_type,
                                        "purpose": purpose or cred.get("purpose", ""),
                                        "decision": "denied",
                                        "secretLength": 0,
                                        "secretHash": "",
                                        "reason": "unauthorized_principal_for_user_credential",
                                    },
                                )
                        elif is_plugin and cred_type != "plugin":
                            failure = PermissionError("unauthorized principal for user credential")
                            if session_id:
                                self._append_event(
                                    "audit.credential.resolved",
                                    session_id,
                                    {
                                        "principal": principal,
                                        "sessionId": session_id,
                                        "credentialId": credential_id,
                                        "credentialType": cred_type,
                                        "purpose": purpose or cred.get("purpose", ""),
                                        "decision": "denied",
                                        "secretLength": 0,
                                        "secretHash": "",
                                        "reason": "unauthorized_principal_for_user_credential",
                                    },
                                )
                        elif session_id and not self.has_capability(session_id, f"credentials.{cred_type}", f"credentials.{cred_type}"):
                            required_cap = f"credentials.{cred_type}"
                            failure = PermissionError(f"capability {required_cap} not granted")
                            self._append_event(
                                "audit.credential.resolved",
                                session_id,
                                {
                                    "principal": principal,
                                    "sessionId": session_id,
                                    "credentialId": credential_id,
                                    "credentialType": cred_type,
                                    "purpose": purpose or cred.get("purpose", ""),
                                    "decision": "denied",
                                    "secretLength": 0,
                                    "secretHash": "",
                                    "reason": f"missing_capability_{required_cap}",
                                },
                            )
                        else:
                            secret_ref = cred.get("secret_ref") or ""
                            secret_value = self.secrets.get(secret_ref)
                            if not secret_value:
                                failure = ValueError("CREDENTIAL_SECRET_MISSING")
                                if session_id:
                                    self._append_event(
                                        "audit.credential.resolved",
                                        session_id,
                                        {
                                            "principal": principal,
                                            "sessionId": session_id,
                                            "credentialId": credential_id,
                                            "credentialType": cred_type,
                                            "purpose": purpose or cred.get("purpose", ""),
                                            "decision": "denied",
                                            "secretLength": 0,
                                            "secretHash": "",
                                            "reason": "secret_missing",
                                        },
                                    )
                            else:
                                secret_hash = hashlib.sha256(secret_value.encode("utf-8")).hexdigest()
                                if session_id:
                                    self._append_event(
                                        "audit.credential.resolved",
                                        session_id,
                                        {
                                            "principal": principal,
                                            "sessionId": session_id,
                                            "credentialId": credential_id,
                                            "credentialType": cred_type,
                                            "purpose": purpose or cred.get("purpose", ""),
                                            "decision": "allowed",
                                            "secretLength": len(secret_value),
                                            "secretHash": secret_hash,
                                        },
                                    )
                                result = {
                                    "credential_id": credential_id,
                                    "credential_type": cred_type,
                                    "purpose": purpose or cred.get("purpose", ""),
                                    "secret_value": secret_value,
                                }
                except Exception as err:
                    if failure is None:
                        failure = err
        if failure is not None:
            raise failure
        assert result is not None
        return result

    def admit_browser_action(
        self,
        session_id: str,
        action: str,
        url: str = "",
        path: str = "",
        *,
        turn_id: str = "",
        task_id: str = "",
        runtime_generation: int = 0,
        owner: str = "",
        lease_token: str = "",
        principal: str = "electron-main",
        idempotency_key: str = "",
        tool_call_id: str = "",
        target_details_json: str = "",
        cancelled: Callable[[], bool] = lambda: False,
    ) -> dict[str, Any]:
        if principal not in {"electron-main", "agent-runtime"}:
            raise PermissionError("unauthorized principal")
        if principal == "agent-runtime" and not turn_id:
            raise PermissionError("TURN_LEASE: runtime browser actions require a turn lease")
        session = self.get_session(session_id)
        if turn_id:
            self._turn_for_lease(
                turn_id=turn_id,
                session_id=session_id,
                task_id=task_id,
                runtime_generation=runtime_generation,
                owner=owner,
                lease_token=lease_token,
            )

        act = action.strip()
        if act not in {"navigate", "snapshot", "screenshot", "click", "fill", "evaluate", "console", "cdp"}:
            raise ValueError(f"unsupported browser action: {action}")

        if act == "navigate":
            req_cap_class = "browser.open"
            allowed_caps = {("browser.open", "browser.open"), ("open", "browser.open"), ("browser", "browser.open")}
        elif act in {"snapshot", "screenshot", "console", "evaluate"}:
            req_cap_class = "browser.inspect"
            allowed_caps = {
                ("browser.inspect", "browser.inspect"), ("inspect", "browser.inspect"),
                ("browser.control", "browser.control"), ("control", "browser.control"),
            }
        else:
            req_cap_class = "browser.control"
            allowed_caps = {("browser.control", "browser.control"), ("control", "browser.control")}

        has_cap = False
        with self._lock:
            for cap_name, cap_cls in allowed_caps:
                row = self._connection.execute(
                    "SELECT 1 FROM capability_grants WHERE session_id = ? AND capability = ? AND capability_class = ? AND revoked = 0 LIMIT 1",
                    (session_id, cap_name, cap_cls),
                ).fetchone()
                if row is not None:
                    has_cap = True
                    break

        raw_url = url.strip()
        raw_path = path.strip()
        target_summary = (raw_url or raw_path) if act == "navigate" else act
        failure = None
        result: dict[str, Any] | None = None

        if not has_cap:
            failure = PermissionError(f"capability {req_cap_class} not granted")
        elif act == "navigate":
            if bool(raw_url) == bool(raw_path):
                failure = ValueError("navigate requires exactly one of url or path")
            elif raw_url:
                parsed = urllib.parse.urlsplit(raw_url)
                if parsed.scheme not in {"http", "https", "file"}:
                    failure = ValueError(f"disallowed URL scheme: {parsed.scheme}")
                elif parsed.scheme in {"http", "https"}:
                    host = (parsed.hostname or "").lower()
                    if is_cloud_metadata_host(host):
                        failure = PermissionError("access to cloud metadata host is disallowed")
                    else:
                        target_summary = f"{parsed.scheme}://{parsed.netloc.rsplit(chr(64), 1)[-1]}{parsed.path}"
                elif parsed.scheme == "file":
                    raw_root = str(session["project_root"] or "").strip()
                    if not raw_root:
                        failure = PermissionError("temporary session has no project workspace")
                    else:
                        file_path = urllib.request.url2pathname(parsed.path)
                        root = Path(raw_root).resolve()
                        candidate = Path(file_path).resolve()
                        try:
                            candidate.relative_to(root)
                            target_summary = candidate.as_uri()
                        except ValueError:
                            failure = PermissionError("file target is outside project workspace")
                        if failure is None and candidate.exists():
                            try:
                                candidate.resolve().relative_to(root)
                            except ValueError:
                                failure = PermissionError("file target is outside project workspace")
                        if failure is None and _sensitive(candidate):
                            failure = PermissionError("sensitive file targets are disallowed")
            elif raw_path:
                raw_root = str(session["project_root"] or "").strip()
                if not raw_root:
                    failure = PermissionError("temporary session has no project workspace")
                else:
                    root = Path(raw_root).resolve()
                    candidate = (root / raw_path).resolve()
                    try:
                        candidate.relative_to(root)
                        target_summary = candidate.as_uri()
                    except ValueError:
                        failure = PermissionError("file target is outside project workspace")
                    if failure is None and candidate.exists():
                        try:
                            candidate.resolve().relative_to(root)
                        except ValueError:
                            failure = PermissionError("file target is outside project workspace")
                    if failure is None and _sensitive(candidate):
                        failure = PermissionError("sensitive file targets are disallowed")

        if cancelled():
            raise InterruptedError("BROWSER_ACTION_CANCELLED")

        request_hash = ""
        if idempotency_key and failure is None:
            req_data = f"{session_id}:{act}:{url}:{path}:{turn_id}:{idempotency_key}"
            request_hash = hashlib.sha256(req_data.encode("utf-8")).hexdigest()
            with self._lock:
                prev = self._command_result(idempotency_key, request_hash)
                if prev is not None:
                    return prev

        with self._lock, self._connection:
            if failure is not None:
                audit = self._audit_payload(
                    session, "denied", "denied", principal=principal,
                ) | {
                    "action": act,
                    "requiredCapability": req_cap_class,
                    "target": target_summary,
                    "toolCallId": tool_call_id,
                    "reason": str(failure),
                }
                self._append_event("audit.browser.denied", session_id, audit)
            else:
                admission_id = self._id("adm_browser")
                audit = self._audit_payload(
                    session, "allowed", "succeeded", principal=principal,
                ) | {
                    "action": act,
                    "requiredCapability": req_cap_class,
                    "target": target_summary,
                    "toolCallId": tool_call_id,
                    "admissionId": admission_id,
                }
                revision = self._append_event("audit.browser.action", session_id, audit)
                result = {
                    "admitted": True,
                    "sessionId": session_id,
                    "action": act,
                    "requiredCapability": req_cap_class,
                    "target": target_summary,
                    "admissionId": admission_id,
                    "eventRevision": revision,
                    "errorCode": "",
                }
                if idempotency_key:
                    self._connection.execute(
                        "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES ('', ?, ?, ?)",
                        (idempotency_key, request_hash, json.dumps(result, sort_keys=True)),
                    )
        if failure is not None:
            raise failure
        assert result is not None
        return result

    def admit_mcp_tool(
        self,
        session_id: str,
        server_id: str,
        tool_name: str,
        arguments_json: str = "",
        *,
        turn_id: str = "",
        task_id: str = "",
        runtime_generation: int = 0,
        owner: str = "",
        lease_token: str = "",
        principal: str = "electron-main",
        idempotency_key: str = "",
        tool_call_id: str = "",
        cancelled: Callable[[], bool] = lambda: False,
    ) -> dict[str, Any]:
        if principal not in {"electron-main", "agent-runtime"}:
            raise PermissionError("unauthorized principal")
        session = self.get_session(session_id)
        if turn_id:
            self._turn_for_lease(
                turn_id=turn_id,
                session_id=session_id,
                task_id=task_id,
                runtime_generation=runtime_generation,
                owner=owner,
                lease_token=lease_token,
            )

        sid = server_id.strip()
        tname = tool_name.strip()
        if not sid or not tname:
            raise ValueError("server_id and tool_name must be non-empty")

        server = self.get_mcp_server(sid)
        failure: Exception | None = None
        result: dict[str, Any] | None = None
        if server is None:
            failure = KeyError(f"mcp server not found: {sid}")
        elif not server.get("enabled", True):
            failure = PermissionError(f"mcp server {sid} is disabled")
        elif not self._is_mcp_server_active(server, session["project_root"]):
            failure = PermissionError(f"mcp server {sid} is not active in project")

        req_cap_class = "mcp.call"
        allowed_caps = {
            ("mcp.call", "mcp.call"),
            ("mcp", "mcp.call"),
            ("mcp", "mcp"),
            ("mcp.call", "tools.mcp"),
            (f"mcp.{sid}", "mcp.call"),
            (f"mcp.{sid}", f"mcp.{sid}"),
        }
        has_cap = False
        with self._lock:
            for cap_name, cap_cls in allowed_caps:
                row = self._connection.execute(
                    "SELECT 1 FROM capability_grants WHERE session_id = ? AND capability = ? AND capability_class = ? AND revoked = 0 LIMIT 1",
                    (session_id, cap_name, cap_cls),
                ).fetchone()
                if row is not None:
                    has_cap = True
                    break

        if failure is None and not has_cap:
            failure = PermissionError(f"capability {req_cap_class} not granted")

        if cancelled():
            raise InterruptedError("MCP_TOOL_CANCELLED")

        server_principal = f"mcp:{sid}"
        request_hash = ""
        if idempotency_key:
            req_data = f"{session_id}:{sid}:{tname}:{arguments_json}:{turn_id}:{idempotency_key}"
            request_hash = hashlib.sha256(req_data.encode("utf-8")).hexdigest()
            with self._lock:
                prev = self._command_result(idempotency_key, request_hash)
                if prev is not None:
                    return prev

        with self._lock, self._connection:
            if failure is not None:
                audit = self._audit_payload(
                    session, "denied", "denied", principal=principal, capability="mcp.call",
                ) | {
                    "serverId": sid,
                    "serverPrincipal": server_principal,
                    "toolName": tname,
                    "toolCallId": tool_call_id,
                    "reason": str(failure),
                }
                self._append_event("audit.mcp.denied", session_id, audit)
            else:
                admission_id = self._id("adm_mcp")
                audit = self._audit_payload(
                    session, "allowed", "succeeded", principal=principal, capability="mcp.call",
                ) | {
                    "serverId": sid,
                    "serverPrincipal": server_principal,
                    "toolName": tname,
                    "toolCallId": tool_call_id,
                    "admissionId": admission_id,
                }
                revision = self._append_event("audit.mcp.call", session_id, audit)
                result = {
                    "admitted": True,
                    "sessionId": session_id,
                    "serverId": sid,
                    "toolName": tname,
                    "requiredCapability": req_cap_class,
                    "serverPrincipal": server_principal,
                    "admissionId": admission_id,
                    "eventRevision": revision,
                    "errorCode": "",
                }
                if idempotency_key:
                    self._connection.execute(
                        "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES ('', ?, ?, ?)",
                        (idempotency_key, request_hash, json.dumps(result, sort_keys=True)),
                    )
        if failure is not None:
            raise failure
        assert result is not None
        return result

    def admit_plugin_tool(
        self,
        session_id: str,
        plugin_id: str,
        tool_name: str,
        arguments_json: str = "",
        *,
        turn_id: str = "",
        task_id: str = "",
        runtime_generation: int = 0,
        owner: str = "",
        lease_token: str = "",
        principal: str = "agent-runtime",
        idempotency_key: str = "",
        tool_call_id: str = "",
        cancelled: Callable[[], bool] = lambda: False,
    ) -> dict[str, Any]:
        if principal not in {"electron-main", "agent-runtime"}:
            raise PermissionError("unauthorized principal")
        session = self.get_session(session_id)
        if turn_id:
            self._turn_for_lease(
                turn_id=turn_id,
                session_id=session_id,
                task_id=task_id,
                runtime_generation=runtime_generation,
                owner=owner,
                lease_token=lease_token,
            )

        pid = plugin_id.strip()
        tname = tool_name.strip()
        if not pid or not tname:
            raise ValueError("plugin_id and tool_name must be non-empty")

        req_cap_class = "plugin.call"
        allowed_caps = {
            ("plugin.call", "plugin.call"),
            ("plugin", "plugin.call"),
            ("plugin", "plugin"),
            ("plugin.call", "tools.plugin"),
            (f"plugin.{pid}", "plugin.call"),
            (f"plugin.{pid}", f"plugin.{pid}"),
        }
        has_cap = False
        with self._lock:
            for cap_name, cap_cls in allowed_caps:
                row = self._connection.execute(
                    "SELECT 1 FROM capability_grants WHERE session_id = ? AND capability = ? AND capability_class = ? AND revoked = 0 LIMIT 1",
                    (session_id, cap_name, cap_cls),
                ).fetchone()
                if row is not None:
                    has_cap = True
                    break

        failure: Exception | None = None
        result: dict[str, Any] | None = None
        if not has_cap:
            failure = PermissionError(f"capability {req_cap_class} not granted")

        if cancelled():
            raise InterruptedError("PLUGIN_TOOL_CANCELLED")

        plugin_principal = f"plugin:{pid}"
        request_hash = ""
        if idempotency_key:
            req_data = f"{session_id}:{pid}:{tname}:{arguments_json}:{turn_id}:{idempotency_key}"
            request_hash = hashlib.sha256(req_data.encode("utf-8")).hexdigest()
            with self._lock:
                prev = self._command_result(idempotency_key, request_hash)
                if prev is not None:
                    return prev

        with self._lock, self._connection:
            if failure is not None:
                audit = self._audit_payload(
                    session, "denied", "denied", principal=principal, capability="plugin.call",
                ) | {
                    "pluginId": pid,
                    "pluginPrincipal": plugin_principal,
                    "toolName": tname,
                    "toolCallId": tool_call_id,
                    "reason": str(failure),
                }
                self._append_event("audit.plugin.denied", session_id, audit)
            else:
                admission_id = self._id("adm_plugin")
                audit = self._audit_payload(
                    session, "allowed", "succeeded", principal=principal, capability="plugin.call",
                ) | {
                    "pluginId": pid,
                    "pluginPrincipal": plugin_principal,
                    "toolName": tname,
                    "toolCallId": tool_call_id,
                    "admissionId": admission_id,
                }
                revision = self._append_event("audit.plugin.call", session_id, audit)
                result = {
                    "admitted": True,
                    "sessionId": session_id,
                    "pluginId": pid,
                    "toolName": tname,
                    "requiredCapability": req_cap_class,
                    "pluginPrincipal": plugin_principal,
                    "admissionId": admission_id,
                    "eventRevision": revision,
                    "errorCode": "",
                }
                if idempotency_key:
                    self._connection.execute(
                        "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES ('', ?, ?, ?)",
                        (idempotency_key, request_hash, json.dumps(result, sort_keys=True)),
                    )
        if failure is not None:
            raise failure
        assert result is not None
        return result

    def grant_capability(
        self, session_id: str, project_root: str, capability: str, capability_class: str,
        idempotency_key: str = "",
    ) -> sqlite3.Row | dict[str, Any]:
        failure = None
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            provided_root = (project_root or "").strip()
            resolved_root: Path | None = None
            if provided_root:
                resolved_root = self.canonical_project_root(provided_root)
            root_for_hash = str(resolved_root) if resolved_root is not None else ""
            request_hash = self._command_request_hash(
                idempotency_key,
                {
                    "operation": "GrantCapability", "sessionId": session_id,
                    "projectRoot": root_for_hash, "capability": capability,
                    "capabilityClass": capability_class,
                },
            )
            previous = self._command_result(idempotency_key, request_hash)
            if previous is not None:
                return previous
            session = self.get_session(session_id)
            try:
                root = resolved_root if resolved_root is not None else self._session_workspace(session)
                if provided_root and str(root) != str(session["project_root"] or ""):
                    raise PermissionError("capability grant project does not match session")
                if (capability, capability_class) not in {
                    ("read", "workspace.read"), ("write", "workspace.write"),
                    ("edit", "workspace.edit"), ("shell", "workspace.shell"),
                    ("provider.secret", "provider.secret"), ("credentials.provider", "credentials.provider"),
                    ("network.outbound", "network.outbound"),
                    ("credentials.user", "credentials.user"),
                    ("credentials.mcp", "credentials.mcp"),
                    ("browser.open", "browser.open"),
                    ("browser.inspect", "browser.inspect"),
                    ("browser.control", "browser.control"),
                    ("open", "browser.open"),
                    ("inspect", "browser.inspect"),
                    ("control", "browser.control"),
                    ("browser", "browser.open"),
                    ("mcp.call", "mcp.call"),
                    ("mcp", "mcp.call"),
                    ("mcp", "mcp"),
                    ("mcp.call", "tools.mcp"),
                    ("plugin.call", "plugin.call"),
                    ("plugin", "plugin.call"),
                    ("plugin", "plugin"),
                    ("plugin.call", "tools.plugin"),
                    ("credentials.plugin", "credentials.plugin"),
                } and not (
                    (capability.startswith("mcp.") and capability_class in {"mcp.call", capability})
                    or (capability.startswith("plugin.") and capability_class in {"plugin.call", capability})
                ):
                    raise PermissionError("unsupported workspace capability")
            except (PermissionError, ValueError, OSError) as error:
                failure = error
                self._append_event(
                    "audit.capability.denied", session_id,
                    self._audit_payload(session, "denied", "denied", capability=capability if capability in {"read", "write", "edit", "shell", "provider.secret", "credentials.provider", "network.outbound", "credentials.user", "credentials.mcp", "browser.open", "browser.inspect", "browser.control", "open", "inspect", "control", "browser"} else "read") | {"operation": "grant", "reason": "invalid_scope"},
                )
            else:
                now = self._now_ms()
                grant_id = self._id("grant")
                self._connection.execute(
                    "INSERT INTO capability_grants(id, session_id, project_root, capability, capability_class, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
                    (grant_id, session_id, str(root), capability, capability_class, now),
                )
                self._append_event(
                    "capability.granted", session_id,
                    self._audit_payload(session, "allowed", "granted", capability=capability) | {"grantId": grant_id},
                )
                result = self._connection.execute(
                    "SELECT * FROM capability_grants WHERE id = ?", (grant_id,)
                ).fetchone()
                if idempotency_key:
                    self._connection.execute(
                        "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES ('', ?, ?, ?)",
                        (idempotency_key, request_hash, json.dumps(dict(result), sort_keys=True)),
                    )
                return result
        raise failure

    def revoke_capability(
        self, session_id: str, project_root: str, grant_id: str
    ) -> sqlite3.Row:
        failure = None
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            session = self.get_session(session_id)
            try:
                provided_root = (project_root or "").strip()
                root = self.canonical_project_root(provided_root) if provided_root else None
                if root is None:
                    root = self._session_workspace(session)
                if provided_root and str(root) != str(session["project_root"] or ""):
                    raise PermissionError("capability revocation project does not match session")
                if not grant_id or len(grant_id) > 256:
                    raise ValueError("grant_id must contain 1 to 256 characters")
                row = self._connection.execute(
                    "SELECT * FROM capability_grants WHERE id = ? AND session_id = ? AND project_root = ?",
                    (grant_id, session_id, str(root) if provided_root else session["project_root"] or str(root)),
                ).fetchone()
                if row is None:
                    raise PermissionError("capability grant does not match session scope")
            except (PermissionError, ValueError, OSError) as error:
                failure = error
                self._append_event(
                    "audit.capability.denied", session_id,
                    self._audit_payload(session, "denied", "denied") | {"operation": "revoke", "reason": "invalid_scope"},
                )
            else:
                if not row["revoked"]:
                    self._connection.execute(
                        "UPDATE capability_grants SET revoked = 1 WHERE id = ?", (grant_id,)
                    )
                    self._append_event(
                        "capability.revoked", session_id,
                        self._audit_payload(session, "allowed", "revoked", capability=row["capability"]) | {"grantId": grant_id},
                    )
                return self._connection.execute(
                    "SELECT * FROM capability_grants WHERE id = ?", (grant_id,)
                ).fetchone()
        raise failure

    def has_capability(self, session_id: str, capability: str, capability_class: str) -> bool:
        with self._lock:
            row = self._connection.execute(
                "SELECT 1 FROM capability_grants WHERE session_id = ? AND capability = ? AND capability_class = ? AND revoked = 0 LIMIT 1",
                (session_id, capability, capability_class),
            ).fetchone()
        return row is not None
