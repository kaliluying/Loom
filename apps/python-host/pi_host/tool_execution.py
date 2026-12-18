# pyright: reportAttributeAccessIssue=none
"""Tool execution the agent asks the Host to perform.

`Read`, `Grep`, and outbound HTTP requests reach the store through these,
which own artifact extraction, credential injection, and the audit entry for
each call. They were part of store.py; HostStore mixes the class in so the
tool RPCs keep calling `store.execute_read` and friends.
"""

import hashlib
from pathlib import Path
import http.client
import json
import re
import socket
import ssl
import urllib.parse
from typing import Any, Callable

from .artifacts import needs_artifact
from .network_policy import is_cloud_metadata_host, resolve_public_addresses
from .secrets import secret_ref_for_credential
from .workspace_hashline import normalize_text, section_header, split_lines, tag_of_bytes
from .workspace_search import search as search_workspace

MAX_NETWORK_RESPONSE_BYTES = 4 * 1024 * 1024


def _audit_network_url(value: str) -> str:
    try:
        parsed = urllib.parse.urlsplit(value)
        return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc.rsplit("@", 1)[-1], "/[redacted]", "", ""))
    except ValueError:
        return "[invalid URL]"


def _sensitive_network_header(key: str) -> bool:
    return key.lower() in {"authorization", "proxy-authorization", "cookie", "set-cookie"} or bool(
        re.search(r"(?:api[-_]?key|token|secret|credential)", key, re.IGNORECASE)
    )


class ToolExecutionMixin:
    """Runs one agent tool call against the workspace or the network."""

    def execute_network_request(
        self,
        session_id: str,
        url: str,
        method: str = "GET",
        headers: dict[str, str] | None = None,
        body: str = "",
        redirect_policy: str = "follow",
        credential_id: str = "",
        credential_purpose: str = "",
        allowed_destinations: list[str] | None = None,
        timeout_ms: int = 15000,
        idempotency_key: str = "",
        *,
        turn_id: str = "",
        task_id: str = "",
        runtime_generation: int = 0,
        owner: str = "",
        lease_token: str = "",
        principal: str = "electron-main",
        cancelled: Callable[[], bool] = lambda: False,
    ) -> dict[str, Any]:
        is_mcp = principal.startswith("mcp:")
        if principal not in {"electron-main", "agent-runtime"} and not is_mcp:
            raise PermissionError("unauthorized principal")
        if principal != "electron-main" and not turn_id:
            raise PermissionError("TURN_LEASE: runtime network requests require a turn lease")
        self.get_session(session_id)
        if turn_id:
            self._turn_for_lease(
                turn_id=turn_id,
                session_id=session_id,
                task_id=task_id,
                runtime_generation=runtime_generation,
                owner=owner,
                lease_token=lease_token,
            )
        cred_ref = ""
        cred_purpose = ""
        secret_values: list[str] = []
        req_headers = dict(headers or {})
        request_headers = dict(req_headers)
        request_hash = ""
        hop = 0
        network_started = False
        try:
            if not self.has_capability(session_id, "network.outbound", "network.outbound"):
                raise PermissionError("capability network.outbound not granted")
            if credential_id:
                resolved = self.resolve_credential(
                    session_id=session_id,
                    credential_id=credential_id,
                    purpose=credential_purpose,
                    turn_id=turn_id,
                    runtime_generation=runtime_generation,
                    owner=owner,
                    lease_token=lease_token,
                    principal=principal,
                )
                if not any(k.lower() == "authorization" for k in req_headers):
                    req_headers["Authorization"] = f"Bearer {resolved['secret_value']}"
                secret_values.append(resolved["secret_value"])
                cred_ref = secret_ref_for_credential(resolved["credential_type"], credential_id, credential_purpose or resolved.get("purpose", ""))
                cred_purpose = credential_purpose or resolved.get("purpose", "")

            for key, value in req_headers.items():
                if _sensitive_network_header(key) and value:
                    secret_values.append(value)
                    if key.lower() in {"authorization", "proxy-authorization"}:
                        parts = value.split(None, 1)
                        if len(parts) == 2:
                            secret_values.append(parts[1])

            def redact(value: str) -> str:
                for secret in secret_values:
                    value = value.replace(secret, "[redacted]")
                return value

            parsed = urllib.parse.urlsplit(url)
            if parsed.scheme not in {"http", "https"}:
                raise ValueError("only http(s) URLs allowed")
            host = (parsed.hostname or "").lower()
            if is_cloud_metadata_host(host):
                raise PermissionError("egress to cloud metadata host is disallowed")

            def is_allowed_dest(h: str, port: int | None, patterns: list[str]) -> bool:
                for pat in patterns:
                    p = pat.strip().lower()
                    if p.startswith("*."):
                        s = p[2:]
                        if h == s or h.endswith("." + s):
                            return True
                    elif ":" in p:
                        hp = f"{h}:{port}" if port else h
                        if hp == p:
                            return True
                    else:
                        if h == p:
                            return True
                return False

            if allowed_destinations is not None and len(allowed_destinations) > 0:
                if not is_allowed_dest(host, parsed.port, allowed_destinations):
                    raise PermissionError(f"destination {host} not allowed by network policy")

            if idempotency_key:
                request_hash = self._command_request_hash(idempotency_key, {
                    "sessionId": session_id, "url": url, "method": method or "GET",
                    "headers": request_headers, "body": body, "redirectPolicy": redirect_policy or "follow",
                    "allowedDestinations": list(allowed_destinations or []), "timeoutMs": timeout_ms or 15000,
                    "credentialId": credential_id, "credentialPurpose": credential_purpose,
                    "idempotencyKey": idempotency_key,
                })
                with self._lock:
                    prev = self._command_result(idempotency_key, request_hash)
                    if prev is not None:
                        return prev

            current_url = url
            current_headers = dict(req_headers)
            timeout_sec = max(0.1, timeout_ms / 1000.0)
            if timeout_ms < 100 or timeout_ms > 120000:
                raise ValueError("timeout is outside limits")
            hop = 0
            while True:
                if cancelled():
                    raise InterruptedError("network request cancelled")
                if not self.has_capability(session_id, "network.outbound", "network.outbound"):
                    raise PermissionError("capability network.outbound not granted")
                p = urllib.parse.urlsplit(current_url)
                is_https = p.scheme == "https"
                port = p.port or (443 if is_https else 80)
                path = p.path or "/"
                if p.query:
                    path = f"{path}?{p.query}"
                if not p.hostname:
                    raise ValueError("INVALID_URL: missing hostname")
                if p.username or p.password:
                    raise ValueError("URL credentials are disallowed")
                dial_addresses = resolve_public_addresses(
                    p.hostname, port,
                    loopback_allowed=bool(allowed_destinations and is_allowed_dest(p.hostname.lower(), port, allowed_destinations)),
                )
                _, dial_address = dial_addresses[0]
                conn_class = http.client.HTTPSConnection if is_https else http.client.HTTPConnection
                conn = conn_class(p.hostname, port, timeout=timeout_sec)
                try:
                    raw_socket = socket.create_connection((dial_address, port), timeout=timeout_sec, source_address=None)
                    conn.sock = ssl.create_default_context().wrap_socket(raw_socket, server_hostname=p.hostname) if is_https else raw_socket
                    body_bytes = body.encode("utf-8") if isinstance(body, str) else (body or None)
                    network_started = True
                    conn.request(method.upper(), path, body=body_bytes, headers=current_headers)
                    resp = conn.getresponse()
                    status = resp.status
                    resp_headers = {k: v for k, v in resp.getheaders()}
                    raw_data = resp.read(MAX_NETWORK_RESPONSE_BYTES + 1)
                    if cancelled():
                        raise InterruptedError("network request cancelled")
                    truncated = len(raw_data) > MAX_NETWORK_RESPONSE_BYTES
                    body_data = raw_data[:MAX_NETWORK_RESPONSE_BYTES]
                    body_text = body_data.decode("utf-8", errors="replace")
                except socket.timeout as exc:
                    raise TimeoutError("network request timed out") from exc
                except InterruptedError:
                    raise
                except OSError as e:
                    raise OSError(f"network connection failed: {e}") from e
                finally:
                    conn.close()

                is_redirect = 300 <= status <= 399
                location = resp_headers.get("Location") or resp_headers.get("location")

                if is_redirect and redirect_policy == "error":
                    raise ValueError("REDIRECT_DISALLOWED: net.fetch redirect policy refused a 3xx response")

                if is_redirect and redirect_policy == "follow" and location:
                    if hop >= 5:
                        raise ValueError("TOO_MANY_REDIRECTS: too many redirects")
                    new_url = urllib.parse.urljoin(current_url, location)
                    new_p = urllib.parse.urlsplit(new_url)
                    if new_p.scheme not in {"http", "https"}:
                        raise PermissionError("redirect to non-http(s) URL disallowed")
                    new_host = (new_p.hostname or "").lower()
                    if is_cloud_metadata_host(new_host):
                        raise PermissionError("egress to cloud metadata host is disallowed")
                    if allowed_destinations and not is_allowed_dest(new_host, new_p.port, allowed_destinations):
                        raise PermissionError(f"redirect to unauthorized destination {new_host} refused")
                    if new_p.scheme != p.scheme or new_p.netloc != p.netloc:
                        if body:
                            raise PermissionError("cross-origin redirect with request body is disallowed")
                        for key in list(current_headers.keys()):
                            if _sensitive_network_header(key):
                                current_headers.pop(key, None)
                    current_url = new_url
                    hop += 1
                    continue
                break

            with self._lock, self._connection:
                if cancelled():
                    raise InterruptedError("network request cancelled")
                self._append_event(
                    "audit.network.request",
                    session_id,
                    {
                        "principal": principal,
                        "sessionId": session_id,
                        "turnId": turn_id or "",
                        "url": _audit_network_url(url),
                        "method": method.upper(),
                        "status": status,
                        "decision": "allowed",
                        "credentialRef": cred_ref,
                        "credentialPurpose": cred_purpose,
                        "redirectCount": hop,
                        "bytes": len(body_data),
                    },
                )
                result = {
                    "status": status,
                    "headers": {key: redact(value) if not _sensitive_network_header(key) else "[redacted]" for key, value in resp_headers.items()},
                    "body": redact(body_text),
                    "final_url": current_url,
                    "redirect_count": hop,
                    "truncated": truncated,
                    "result_hash": hashlib.sha256(body_data).hexdigest(),
                    "error_code": "",
                }
                if idempotency_key:
                    self._connection.execute(
                        "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES ('', ?, ?, ?)",
                        (idempotency_key, request_hash, json.dumps(result, sort_keys=True)),
                    )
                return result
        except Exception as error:
            with self._lock, self._connection:
                self._append_event(
                    "audit.network.request", session_id, {
                        "principal": principal, "sessionId": session_id, "turnId": turn_id or "",
                        "url": _audit_network_url(url), "method": method.upper(), "status": 0,
                        "decision": "cancelled" if isinstance(error, InterruptedError) else "timed_out" if isinstance(error, TimeoutError) and network_started else "denied",
                        "outcome": "unknown" if network_started else "denied",
                        "credentialRef": cred_ref, "credentialPurpose": cred_purpose,
                        "redirectCount": hop, "bytes": 0,
                        "reason": "request failed after dispatch; remote outcome unknown" if network_started else str(error),
                    },
                )
            raise

    def execute_search(
        self, session_id: str, tool_name: str, tool_call_id: str, args: dict[str, Any], idempotency_key: str,
        *, turn_id: str = "", task_id: str = "", runtime_generation: int = 0, owner: str = "",
        lease_token: str = "", principal: str = "electron-main", cancelled: Callable[[], bool] = lambda: False,
    ) -> dict[str, Any]:
        session = self.get_session(session_id)
        if tool_name not in {"Glob", "Grep"}:
            raise ValueError("unsupported search tool")
        if not turn_id:
            raise PermissionError("TURN_LEASE")
        if not idempotency_key or len(idempotency_key) > 256 or not tool_call_id or len(tool_call_id) > 256:
            raise ValueError("tool call and idempotency keys must contain 1 to 256 characters")
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            delegated = bool(task_id and self._connection.execute("SELECT 1 FROM tasks WHERE id = ?", (task_id,)).fetchone())
            request_hash = hashlib.sha256(self._json({
                "tool": tool_name, "toolCallId": tool_call_id, "args": args,
                "turnId": turn_id, "taskId": task_id, "runtimeGeneration": runtime_generation,
                "owner": owner, "principal": principal,
            }).encode()).hexdigest()
            previous = self._connection.execute(
                "SELECT request_hash, result_json FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
                (session_id, idempotency_key),
            ).fetchone()
            admitted = False
            failure: Exception | None = None
            result_fields: dict[str, Any] | None = None
            snapshots: list[tuple[Path, bytes, set[int]]] = []
            try:
                if principal != "agent-runtime":
                    raise PermissionError("search requires an admitted Runtime Principal")
                if previous is not None:
                    if previous["request_hash"] != request_hash:
                        raise RuntimeError("IDEMPOTENCY_CONFLICT")
                    # Authenticated Main can recover this exact completed call after
                    # revocation/restart, without admitting new filesystem access.
                    return json.loads(previous["result_json"])
                if delegated:
                    self._task_for_lease(turn_id, session_id, task_id, runtime_generation, owner, lease_token)
                if turn_id:
                    if not task_id and runtime_generation <= 0:
                        raise ValueError("Turn tool calls require lease ownership")
                    if not delegated:
                        self._turn_for_lease(turn_id, session_id, task_id, runtime_generation, owner, lease_token)
                if not self.has_capability(session_id, "read", "workspace.read"):
                    raise PermissionError("workspace.read capability is not granted")
                if cancelled():
                    raise InterruptedError("SEARCH_CANCELLED")
                admitted = True
                result_fields = search_workspace(
                    str(self._session_workspace(session)), tool_name, args, cancelled, self._protected_paths,
                    lambda path, data, seen: snapshots.append((path, data, seen)),
                )
                if cancelled():
                    raise InterruptedError("SEARCH_CANCELLED")
            except (InterruptedError, PermissionError, ValueError, OSError, RuntimeError) as error:
                failure = error
            denied = not admitted or isinstance(failure, (PermissionError, ValueError, RuntimeError))
            outcome = (
                "succeeded" if failure is None else
                "cancelled" if isinstance(failure, InterruptedError) else
                "denied" if denied else "failed"
            )
            audit = self._audit_payload(
                session,
                "denied" if denied else "allowed",
                outcome,
                principal=principal,
            ) | {
                "toolName": tool_name, "toolCallId": tool_call_id, "requestHash": request_hash,
            }
            if failure is not None:
                audit["reason"] = (
                    "permission_denied" if isinstance(failure, PermissionError) else
                    "invalid_argument" if isinstance(failure, ValueError) else
                    "idempotency_conflict" if isinstance(failure, RuntimeError) else
                    "cancelled" if isinstance(failure, InterruptedError) else
                    "search_timeout" if isinstance(failure, TimeoutError) else
                    "not_found" if isinstance(failure, FileNotFoundError) else "search_failed"
                )
            payload: dict[str, Any] | None = None
            if result_fields is not None and failure is None:
                for path, data, seen in snapshots:
                    self.record_workspace_snapshot(session_id, str(path), tag_of_bytes(data), data, seen)
                payload = {"status": "succeeded", "content": [], **result_fields}
                encoded = self._json(payload).encode()
                payload["sha256"] = hashlib.sha256(encoded).hexdigest()
                audit.update({"resultHash": payload["sha256"], "count": payload.get("count", 0)})
            self._append_event("audit.read", session_id, audit)
            if failure is None and payload is not None:
                revision = self._append_event("tool.succeeded", session_id, {
                    "toolCallId": tool_call_id, "toolName": tool_name, "count": payload.get("count", 0),
                })
                payload["eventRevision"] = revision
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES (?, ?, ?, ?)",
                    (session_id, idempotency_key, request_hash, self._json(payload)),
                )
                return payload
        if failure is not None:
            raise failure
        raise RuntimeError("SEARCH_RESULT_MISSING")

    def execute_read(
        self,
        session_id: str,
        tool_call_id: str,
        args: dict[str, Any],
        idempotency_key: str,
        *,
        turn_id: str = "",
        task_id: str = "",
        runtime_generation: int = 0,
        owner: str = "",
        lease_token: str = "",
        principal: str = "electron-main",
        cancelled: Callable[[], bool] = lambda: False,
    ) -> dict[str, Any]:
        session = self.get_session(session_id)
        if not idempotency_key or len(idempotency_key) > 256:
            raise ValueError("idempotency_key must contain 1 to 256 characters")
        if not tool_call_id or len(tool_call_id) > 256:
            raise ValueError("tool_call_id must contain 1 to 256 characters")
        # Serialize the check, side effect, and result insert so one key cannot
        # execute twice when duplicate requests arrive concurrently.
        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            delegated = bool(task_id and self._connection.execute(
                "SELECT 1 FROM tasks WHERE id = ?", (task_id,)
            ).fetchone())
            request_hash = hashlib.sha256(json.dumps(
                {"tool": "Read", "toolCallId": tool_call_id, "args": args,
                 **({"turnId": turn_id, "taskId": task_id} if delegated else {})},
                sort_keys=True, separators=(",", ":"),
            ).encode()).hexdigest()
            previous = self._connection.execute(
                "SELECT request_hash, result_json FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
                (session_id, idempotency_key),
            ).fetchone()
            if previous is not None and previous["request_hash"] == request_hash and not delegated:
                return json.loads(previous["result_json"])
            admitted = False
            failure = None
            try:
                if delegated:
                    self._task_for_lease(turn_id, session_id, task_id, runtime_generation, owner, lease_token)
                    if previous is not None and previous["request_hash"] == request_hash:
                        return json.loads(previous["result_json"])
                if previous is not None:
                    raise RuntimeError("IDEMPOTENCY_CONFLICT")
                if turn_id:
                    if not task_id and runtime_generation <= 0:
                        raise ValueError("Turn tool calls require lease ownership")
                    if not delegated:
                        self._turn_for_lease(turn_id, session_id, task_id, runtime_generation, owner, lease_token)
                if not self.has_capability(session_id, "read", "workspace.read"):
                    raise PermissionError("workspace.read capability is not granted")
                admitted = True
                raw_path = args.get("path")
                if not isinstance(raw_path, str) or not raw_path or "\x00" in raw_path:
                    raise ValueError("Read path must be a non-empty string")
                root = self._session_workspace(session)
                candidate = (root / raw_path).resolve(strict=True)
                if candidate != root and root not in candidate.parents:
                    raise PermissionError("Read path escapes the session project")
                protected = tuple(Path(path).resolve() for path in self._protected_paths)
                if any(candidate == path or path in candidate.parents for path in protected):
                    raise PermissionError("Read path targets protected host storage")
                max_bytes = args.get("maxBytes", 1_048_576)
                if type(max_bytes) is not int or max_bytes <= 0 or max_bytes > 1_048_576:
                    raise ValueError("maxBytes must be between 1 and 1048576")
                if cancelled():
                    raise InterruptedError("READ_CANCELLED")
                data = self._read_file(candidate, max_bytes)
                if cancelled():
                    raise InterruptedError("READ_CANCELLED")
                truncated = len(data) > max_bytes
                data = data[:max_bytes]
                result = {
                    "status": "succeeded",
                    "content": [{"kind": "text", "text": data.decode("utf-8", errors="replace")}],
                    "truncated": truncated,
                    "toolCallId": tool_call_id,
                    "sha256": hashlib.sha256(data).hexdigest(),
                    "size": len(data),
                }
                if not truncated:
                    try:
                        tag = tag_of_bytes(data)
                    except UnicodeDecodeError:
                        # Binary Reads remain artifacts and are not editable text snapshots.
                        pass
                    else:
                        result["tag"] = tag
                        result["header"] = section_header(str(raw_path), tag)
                        normalized, _, _, _ = normalize_text(data)
                        self.record_workspace_snapshot(
                            session_id, str(candidate), tag, data,
                            set(range(1, len(split_lines(normalized)) + 1)),
                        )
                if needs_artifact(data):
                    result["artifact"] = self._artifacts.put(
                        session_id, tool_call_id, data, cancelled=cancelled,
                    )
                    result["content"] = [{"kind": "text", "text": "Read output is stored as an immutable Artifact."}]
            except InterruptedError:
                raise
            except (PermissionError, ValueError, OSError, RuntimeError) as error:
                failure = error
                result = None
            denied = not admitted or isinstance(failure, (PermissionError, ValueError, RuntimeError))
            audit = self._audit_payload(
                session,
                "denied" if denied else "allowed",
                "succeeded" if failure is None else ("denied" if denied else "failed"),
                principal=principal,
            ) | {"toolCallId": tool_call_id, "requestHash": request_hash}
            summary = {}
            if isinstance(args.get("path"), str):
                summary["pathHash"] = hashlib.sha256(args["path"].encode(errors="surrogatepass")).hexdigest()
            limit = args.get("maxBytes", 1_048_576)
            if type(limit) is int and 0 < limit <= 1_048_576:
                summary["maxBytes"] = limit
            audit["argumentSummary"] = summary
            if failure is not None:
                audit["reason"] = (
                    "permission_denied" if isinstance(failure, PermissionError) else
                    "invalid_argument" if isinstance(failure, ValueError) else
                    "idempotency_conflict" if isinstance(failure, RuntimeError) else
                    "not_found" if isinstance(failure, FileNotFoundError) else "unsafe_path_or_io"
                )
            elif result is not None:
                audit.update({"size": result["size"], "sha256": result["sha256"]})
            self._append_event("audit.read", session_id, audit)
            if failure is None and result is not None:
                revision = self._append_event(
                    "tool.succeeded",
                    session_id,
                    {"toolCallId": tool_call_id, "toolName": "Read", "size": result["size"]},
                )
                result["eventRevision"] = revision
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) VALUES (?, ?, ?, ?)",
                    (session_id, idempotency_key, request_hash, json.dumps(result, sort_keys=True)),
                )
                return result
        # Denials are durable even though the caller receives an RPC error.
        if failure is not None:
            raise failure
        raise RuntimeError("READ_RESULT_MISSING")
