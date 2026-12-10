from __future__ import annotations

from .workspace_result import workspace_tool_result

import hashlib
import json
import os
import sqlite3
import stat
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable

from .workspace_hashline import normalize_text, section_header, split_lines, tag_of_bytes
from .review import record_change

if TYPE_CHECKING:
    from .store import HostStore

MAX_WRITE_BYTES = 1_048_576


class UnknownWriteOutcome(OSError):
    pass


def _open_parent(path: Path) -> int:
    directory = os.open(path.anchor, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in path.parts[1:]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            os.close(directory)
            directory = child
        return directory
    except BaseException:
        os.close(directory)
        raise


def _target_state(directory: int, name: str):
    try:
        info = os.stat(name, dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("Write requires a regular file without hard links")
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns, stat.S_IMODE(info.st_mode)


def _atomic_replace(path: Path, data: bytes, cancelled: Callable[[], bool]) -> None:
    directory = _open_parent(path.parent)
    temporary = f".pi-write-{uuid.uuid4().hex}"
    created = False
    try:
        original = _target_state(directory, path.name)
        if cancelled():
            raise InterruptedError("TOOL_ABORTED")
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                     0o600, dir_fd=directory)
        created = True
        with os.fdopen(fd, "wb") as output:
            output.write(data)
            output.flush()
            if original:
                os.fchmod(output.fileno(), original[-1])
            os.fsync(output.fileno())
        # A descriptor must not silently follow a replaced directory or target.
        check = _open_parent(path.parent)
        try:
            if not os.path.samestat(os.fstat(directory), os.fstat(check)):
                raise PermissionError("Write parent changed")
        finally:
            os.close(check)
        if _target_state(directory, path.name) != original:
            raise PermissionError("Write target changed")
        if cancelled():
            raise InterruptedError("TOOL_ABORTED")
        try:
            os.replace(temporary, path.name, src_dir_fd=directory, dst_dir_fd=directory)
        except OSError as error:
            # A failed replace can be known-safe when the target is unchanged;
            # an altered or unreadable target remains an uncertain mutation.
            try:
                current = _target_state(directory, path.name)
            except (OSError, ValueError) as state_error:
                raise UnknownWriteOutcome("TOOL_UNKNOWN_OUTCOME") from state_error
            if current != original:
                raise UnknownWriteOutcome("TOOL_UNKNOWN_OUTCOME") from error
            raise
        created = False
        try:
            os.fsync(directory)
        except OSError as error:
            # The replacement is complete, but durable directory metadata is
            # unknown, so retries must not repeat the mutation.
            raise UnknownWriteOutcome("TOOL_UNKNOWN_OUTCOME") from error
    finally:
        try:
            if created:
                try:
                    os.unlink(temporary, dir_fd=directory)
                except FileNotFoundError:
                    pass
        finally:
            os.close(directory)


def _validate_path(root: Path, args: dict, protected_paths: tuple[Path, ...]) -> tuple[Path, bytes]:
    if set(args) != {"path", "content"} or not isinstance(args.get("content"), str):
        raise ValueError("Write requires only path and UTF-8 content")
    raw = args.get("path")
    if not isinstance(raw, str) or not raw or len(raw) > 4096 or "\x00" in raw:
        raise ValueError("Write requires a non-empty path")
    relative = Path(raw)
    if relative.is_absolute():
        try:
            relative = relative.relative_to(root)
        except ValueError:
            raise PermissionError("Write path escapes the session project") from None
    if not relative.parts or ".." in relative.parts:
        raise PermissionError("Write path escapes the session project")
    name = relative.name.lower()
    sensitive = (
        name in {"id_rsa", "id_ed25519", "credentials.json", ".env"}
        or (name.startswith(".env.") and not name.endswith((".example", ".sample", ".template")))
        or any(name.endswith(suffix) and len(name) > len(suffix)
               for suffix in (".pem", ".key", ".p12", ".pfx"))
        or any(part.lower() == ".git" for part in relative.parts)
    )
    candidate = root / relative
    if sensitive or any(candidate == path or path in candidate.parents for path in protected_paths):
        raise PermissionError("WORKSPACE_PATH_DENIED")
    data = args["content"].encode("utf-8")
    if len(data) > MAX_WRITE_BYTES:
        raise ValueError("Write content exceeds 1048576 bytes")
    return candidate, data


def execute_write(
    store: HostStore, session_id: str, tool_call_id: str, args: dict, idempotency_key: str,
    *, turn_id: str = "", task_id: str = "", runtime_generation: int = 0, owner: str = "",
    lease_token: str = "", principal: str = "electron-main",
    cancelled: Callable[[], bool] = lambda: False,
) -> dict:
    if not tool_call_id or len(tool_call_id) > 256 or not idempotency_key or len(idempotency_key) > 256:
        raise ValueError("Write requires ToolCall and idempotency identities of 1 to 256 characters")
    if not isinstance(args, dict):
        raise ValueError("Write arguments must be an object")
    request_hash = hashlib.sha256(store._json({
        "tool": "Write", "toolCallId": tool_call_id, "args": args, "turnId": turn_id,
        "taskId": task_id, "runtimeGeneration": runtime_generation, "owner": owner,
        "principal": principal,
    }).encode()).hexdigest()
    connection = store._connection
    with store._lock:
        session = store.get_session(session_id)
        audit = store._audit_payload(session, "allowed", "unknown_outcome", principal=principal,
                                     capability="write") | {
            "turnId": turn_id, "taskId": task_id, "toolCallId": tool_call_id, "requestHash": request_hash,
            "argumentSummary": {
                "pathHash": hashlib.sha256(str(args.get("path", "")).encode(errors="surrogatepass")).hexdigest(),
            },
        }
        failure: Exception | None = None
        path: Path | None = None
        data: bytes | None = None
        before_exists = False
        before: bytes | None = None
        unknown: dict[str, Any] | None = None
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            previous = connection.execute(
                "SELECT request_hash, result_json FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
                (session_id, idempotency_key),
            ).fetchone()
            if previous is not None and previous["request_hash"] == request_hash:
                return json.loads(previous["result_json"])
            try:
                if previous is not None:
                    raise RuntimeError("IDEMPOTENCY_CONFLICT")
                if not turn_id or principal != "agent-runtime":
                    raise PermissionError("Write requires an admitted Runtime Turn")
                if task_id:
                    raise PermissionError("TASK_WRITE_UNSUPPORTED")
                if session["mode"] != "agent":
                    raise PermissionError("Write requires agent mode")
                store._turn_for_lease(turn_id, session_id, "", runtime_generation, owner, lease_token)
                if not store.has_capability(session_id, "write", "workspace.write"):
                    raise PermissionError("workspace.write capability is not granted")
                path, data = _validate_path(store._session_workspace(session), args, store._protected_paths)
                before_exists = path.is_file()
                before = path.read_bytes() if before_exists and path.stat().st_size <= 16 * 1024 * 1024 else None
            except (PermissionError, ValueError, RuntimeError) as error:
                failure = error
                store._append_event("audit.write", session_id, audit | {
                    "decision": "denied", "outcome": "denied",
                    "reason": "idempotency_conflict" if isinstance(error, RuntimeError) else "invalid_scope_or_policy",
                })
            if failure is None:
                unknown = workspace_tool_result("unknown_outcome", "TOOL_UNKNOWN_OUTCOME",
                                  "Unknown Outcome: Write may have occurred. Do not replay this operation.")
                unknown["eventRevision"] = store._append_event("audit.write", session_id, audit)
                # This reservation must commit before touching the workspace.
                connection.execute(
                    "INSERT INTO idempotency VALUES (?, ?, ?, ?)",
                    (session_id, idempotency_key, request_hash, store._json(unknown)),
                )
        if failure is not None:
            raise failure
        assert path is not None and data is not None and unknown is not None
        try:
            _atomic_replace(path, data, cancelled)
            result = workspace_tool_result("succeeded", "", "Workspace file written.")
            result["sha256"] = hashlib.sha256(data).hexdigest()
            result["size"] = len(data)
            result["tag"] = tag_of_bytes(data)
            result["header"] = section_header(str(args["path"]), result["tag"])
        except UnknownWriteOutcome:
            result = unknown
        except InterruptedError:
            result = workspace_tool_result("cancelled", "TOOL_ABORTED", "Write cancelled before file replacement.")
        except (OSError, ValueError):
            result = workspace_tool_result("failed", "TOOL_FAILED", "Write failed before file replacement.")
        try:
            with connection:
                connection.execute("BEGIN IMMEDIATE")
                if result["status"] == "succeeded":
                    text, _, _, _ = normalize_text(data)
                    store.record_workspace_snapshot(
                        session_id, str(path), result["tag"], data,
                        set(range(1, len(split_lines(text)) + 1)),
                    )
                    try:
                        result["review"] = record_change(
                            store._data_dir, session_id, tool_call_id, str(args["path"]), "Write",
                            before_exists, before, True, data,
                        )
                    except (OSError, ValueError):
                        pass
                store._append_event("audit.write", session_id, audit | {"outcome": result["status"]})
                result["eventRevision"] = store._append_event(
                    "tool.succeeded" if result["status"] == "succeeded" else "tool.failed",
                    session_id, {"toolCallId": tool_call_id, "toolName": "Write",
                                 "status": result["status"], "errorCode": result["errorCode"]},
                )
                connection.execute(
                    "UPDATE idempotency SET result_json = ? WHERE session_id = ? AND idempotency_key = ?",
                    (store._json(result), session_id, idempotency_key),
                )
            return result
        except (sqlite3.Error, OSError):
            # The separately committed reservation remains the authoritative answer.
            return json.loads(connection.execute(
                "SELECT result_json FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
                (session_id, idempotency_key),
            ).fetchone()["result_json"])


