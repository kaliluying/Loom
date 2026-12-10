from __future__ import annotations

from .workspace_result import workspace_tool_result

import hashlib
import json
import os
import shutil
import signal
import sqlite3
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable

if TYPE_CHECKING:
    from .store import HostStore

BUDGET_SHELL_MAX_BYTES = 96 * 1024
BUDGET_SHELL_ERR_MAX_BYTES = 96 * 1024
BUDGET_SHELL_MAX_LINES = 4000
CAPTURE_MAX_BYTES = 512 * 1024
MIN_BASH_TIMEOUT_MS = 1_000
MAX_BASH_TIMEOUT_MS = 21_600_000
DEFAULT_BASH_TIMEOUT_MS = 60_000


def _truncate_output(text: str, max_bytes: int, max_lines: int, direction: str) -> tuple[str, bool]:
    encoded = text.encode("utf-8")
    lines = text.splitlines()
    if len(encoded) <= max_bytes and len(lines) <= max_lines:
        return text, False

    window = lines[:max_lines] if direction == "head" else lines[max(0, len(lines) - max_lines):]
    kept = []
    bytes_count = 0
    single_line_clip = None

    if direction == "head":
        for line in window:
            line_bytes = len(line.encode("utf-8")) + (1 if kept else 0)
            if bytes_count + line_bytes > max_bytes:
                break
            kept.append(line)
            bytes_count += line_bytes
    else:
        for line in reversed(window):
            line_bytes = len(line.encode("utf-8")) + (1 if kept else 0)
            if bytes_count + line_bytes > max_bytes:
                break
            kept.append(line)
            bytes_count += line_bytes
        kept.reverse()

    if not kept and window:
        target_line = window[0] if direction == "head" else window[-1]
        line_enc = target_line.encode("utf-8")
        clipped = (
            line_enc[:max_bytes].decode("utf-8", errors="ignore")
            if direction == "head"
            else line_enc[-max_bytes:].decode("utf-8", errors="ignore")
        )
        single_line_clip = len(clipped.encode("utf-8"))
        kept.append(clipped)

    hint = " Narrow the request to see more."
    if single_line_clip is not None:
        marker = f"[truncated: no complete line fits the {max_bytes // 1024}KB limit; kept {single_line_clip} bytes of a single line.{hint}]"
    else:
        which = "first" if direction == "head" else "last"
        marker = f"[truncated: kept the {which} {len(kept)} of {len(lines)} lines; limit {max_lines} lines / {max_bytes // 1024}KB.{hint}]"

    body = "\n".join(kept)
    if direction == "head":
        res = f"{body}\n\n{marker}" if body else marker
    else:
        res = f"{marker}\n\n{body}" if body else marker
    return res, True


def _terminate_process_group(proc: subprocess.Popen, grace_seconds: float = 1.0) -> None:
    if sys.platform == "win32":
        try:
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], capture_output=True, timeout=2.0)
        except Exception:
            proc.kill()
        return

    try:
        pgid = os.getpgid(proc.pid)
    except (OSError, ProcessLookupError):
        return

    try:
        os.killpg(pgid, signal.SIGTERM)
    except (OSError, ProcessLookupError, PermissionError):
        pass

    deadline = time.monotonic() + grace_seconds
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            return
        time.sleep(0.05)

    try:
        os.killpg(pgid, signal.SIGKILL)
    except (OSError, ProcessLookupError, PermissionError):
        pass

    try:
        proc.wait(timeout=0.5)
    except (subprocess.TimeoutExpired, OSError):
        pass


def _resolve_shell_executable(shell_id: str) -> str:
    if shell_id != "bash":
        raise ValueError(f"unknown command shell id '{shell_id}'")
    overridden = os.environ.get("LOOM_BASH")
    if overridden:
        candidate = Path(overridden)
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
        raise ValueError(f"LOOM_BASH points to '{overridden}', which is not an executable file")
    candidate = shutil.which("bash") or "/bin/bash"
    if os.path.exists(candidate) and os.access(candidate, os.X_OK):
        return candidate
    return candidate


def _run_shell_process(
    command: str,
    shell_id: str,
    cwd: Path,
    timeout_sec: float,
    cancelled: Callable[[], bool],
) -> tuple[int | None, str, str, bool, bool, bool]:
    """
    Executes shell command in its own process group, draining stdout/stderr concurrently.
    Returns: (exit_code, stdout, stderr, timed_out, was_cancelled, truncated)
    """
    executable = _resolve_shell_executable(shell_id)
    args = [executable, "-lc", command]

    proc = subprocess.Popen(
        args,
        cwd=str(cwd),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )

    stdout_chunks: list[bytes] = []
    stderr_chunks: list[bytes] = []

    def read_stdout(stream: Any) -> None:
        try:
            while True:
                chunk = stream.read(8192)
                if not chunk:
                    break
                current = sum(len(c) for c in stdout_chunks)
                if current < CAPTURE_MAX_BYTES:
                    stdout_chunks.append(chunk[: CAPTURE_MAX_BYTES - current])
        except Exception:
            pass
        finally:
            try:
                stream.close()
            except Exception:
                pass

    def read_stderr(stream: Any) -> None:
        try:
            while True:
                chunk = stream.read(8192)
                if not chunk:
                    break
                stderr_chunks.append(chunk)
                total = sum(len(c) for c in stderr_chunks)
                if total > CAPTURE_MAX_BYTES + 65536:
                    joined = b"".join(stderr_chunks)
                    stderr_chunks.clear()
                    stderr_chunks.append(joined[-CAPTURE_MAX_BYTES:])
        except Exception:
            pass
        finally:
            try:
                stream.close()
            except Exception:
                pass

    t_out = threading.Thread(target=read_stdout, args=(proc.stdout,), daemon=True)
    t_err = threading.Thread(target=read_stderr, args=(proc.stderr,), daemon=True)
    t_out.start()
    t_err.start()

    start_time = time.monotonic()
    timed_out = False
    was_cancelled = False

    while True:
        if cancelled():
            was_cancelled = True
            _terminate_process_group(proc)
            break
        if time.monotonic() - start_time >= timeout_sec:
            timed_out = True
            _terminate_process_group(proc)
            break
        if proc.poll() is not None:
            break
        time.sleep(0.02)

    t_out.join(timeout=1.0)
    t_err.join(timeout=1.0)

    try:
        proc.wait(timeout=0.5)
    except Exception:
        pass

    exit_code = proc.poll()

    raw_stdout = b"".join(stdout_chunks).decode("utf-8", errors="replace")
    raw_stderr = b"".join(stderr_chunks).decode("utf-8", errors="replace")

    stdout_text, trunc_out = _truncate_output(raw_stdout, BUDGET_SHELL_MAX_BYTES, BUDGET_SHELL_MAX_LINES, "head")
    stderr_text, trunc_err = _truncate_output(raw_stderr, BUDGET_SHELL_ERR_MAX_BYTES, BUDGET_SHELL_MAX_LINES, "tail")
    truncated = trunc_out or trunc_err

    return exit_code, stdout_text, stderr_text, timed_out, was_cancelled, truncated




def execute_shell(
    store: HostStore,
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
    session = store.get_session(session_id)
    if not idempotency_key or len(idempotency_key) > 256 or not tool_call_id or len(tool_call_id) > 256:
        raise ValueError("tool call and idempotency keys must contain 1 to 256 characters")

    command = args.get("command")
    if not isinstance(command, str) or not command.strip():
        raise ValueError("command must be a non-empty string")
    if "\0" in command:
        raise ValueError("command contains an embedded NUL")

    command_shell_id = args.get("commandShellId") or "bash"
    if command_shell_id != "bash":
        raise ValueError(f"unknown command shell id '{command_shell_id}'")

    raw_timeout = args.get("timeoutMs", args.get("timeout_ms", DEFAULT_BASH_TIMEOUT_MS))
    if not isinstance(raw_timeout, int) or not (MIN_BASH_TIMEOUT_MS <= raw_timeout <= MAX_BASH_TIMEOUT_MS):
        raise ValueError(f"timeoutMs must be an integer between {MIN_BASH_TIMEOUT_MS} and {MAX_BASH_TIMEOUT_MS}")
    timeout_ms = raw_timeout
    run_in_background = bool(args.get("runInBackground") or args.get("run_in_background"))

    request_hash = hashlib.sha256(
        store._json({
            "tool": "Bash",
            "toolCallId": tool_call_id,
            "args": args,
            "turnId": turn_id,
            "taskId": task_id,
            "runtimeGeneration": runtime_generation,
            "owner": owner,
            "principal": principal,
        }).encode()
    ).hexdigest()

    failure: Exception | None = None
    audit: dict[str, Any] | None = None
    unknown: dict[str, Any] | None = None
    with store._lock, store._connection as connection:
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
                raise PermissionError("Bash requires an admitted Runtime Turn")

            delegated = bool(
                task_id and connection.execute("SELECT 1 FROM tasks WHERE id = ?", (task_id,)).fetchone()
            )
            if delegated:
                store._task_for_lease(turn_id, session_id, task_id, runtime_generation, owner, lease_token)
            else:
                store._turn_for_lease(turn_id, session_id, "", runtime_generation, owner, lease_token)

            if not store.has_capability(session_id, "shell", "workspace.shell"):
                raise PermissionError("workspace.shell capability is not granted")
        except (PermissionError, ValueError, RuntimeError) as error:
            failure = error
            command_bytes = command.encode("utf-8")
            store._append_event(
                "audit.shell",
                session_id,
                store._audit_payload(session, "denied", "denied", capability="shell", principal=principal)
                | {
                    "commandHash": hashlib.sha256(command_bytes).hexdigest(),
                    "commandLength": len(command_bytes),
                    "commandShellId": command_shell_id,
                    "toolName": "Bash",
                    "toolCallId": tool_call_id,
                    "requestHash": request_hash,
                    "reason": "idempotency_conflict" if isinstance(error, RuntimeError) else "invalid_scope_or_policy",
                },
            )

        if failure is None:
            command_bytes = command.encode("utf-8")
            audit = store._audit_payload(
                session, "allowed", "pending", capability="shell", principal=principal
            ) | {
                "commandHash": hashlib.sha256(command_bytes).hexdigest(),
                "commandLength": len(command_bytes),
                "commandShellId": command_shell_id,
                "toolName": "Bash",
                "toolCallId": tool_call_id,
                "requestHash": request_hash,
            }
            unknown = workspace_tool_result(
                "unknown_outcome",
                "TOOL_UNKNOWN_OUTCOME",
                "Unknown Outcome: Bash may have executed. Do not replay this operation.",
            )
            unknown["exitCode"] = None
            unknown["commandShellId"] = command_shell_id
            unknown["stdout"] = ""
            unknown["stderr"] = ""
            unknown["eventRevision"] = store._append_event("audit.shell", session_id, audit)
            connection.execute(
                "INSERT INTO idempotency VALUES (?, ?, ?, ?)",
                (session_id, idempotency_key, request_hash, store._json(unknown)),
            )

    if failure is not None:
        raise failure
    assert audit is not None and unknown is not None

    cwd = store._session_workspace(session)
    if run_in_background:
        started = store.start_background_task(session_id, command, command_shell_id)
        result = workspace_tool_result("succeeded", "", "Background command started.")
        result.update({**started, "exitCode": None, "stdout": "", "stderr": ""})
    elif cancelled():
        result = workspace_tool_result("cancelled", "TOOL_ABORTED", "Command cancelled before execution.")
        result["exitCode"] = None
        result["commandShellId"] = command_shell_id
        result["stdout"] = ""
        result["stderr"] = ""
    else:
        try:
            exit_code, stdout_text, stderr_text, timed_out, was_cancelled, truncated = _run_shell_process(
                command, command_shell_id, cwd, timeout_ms / 1000.0, cancelled
            )
            if was_cancelled:
                result = workspace_tool_result("cancelled", "TOOL_ABORTED", "Command cancelled.")
            elif timed_out:
                result = workspace_tool_result("failed", "TOOL_TIMEOUT", "Command timed out.")
            elif exit_code != 0:
                summary = stdout_text or stderr_text or f"Command exited with status {exit_code}."
                result = workspace_tool_result("failed", "TOOL_FAILED", summary)
            else:
                summary = stdout_text or stderr_text or "Command finished."
                result = workspace_tool_result("succeeded", "", summary)

            result["exitCode"] = exit_code
            result["commandShellId"] = command_shell_id
            result["stdout"] = stdout_text
            result["stderr"] = stderr_text
            result["truncated"] = truncated
        except Exception:
            result = unknown

    payload_for_hash = {
        "exitCode": result.get("exitCode"),
        "stdout": result.get("stdout"),
        "stderr": result.get("stderr"),
    }
    result["sha256"] = hashlib.sha256(json.dumps(payload_for_hash, sort_keys=True).encode("utf-8")).hexdigest()

    try:
        with store._lock, store._connection as connection:
            connection.execute("BEGIN IMMEDIATE")
            store._append_event(
                "audit.shell",
                session_id,
                audit
                | {
                    "outcome": result["status"],
                    "exitCode": result.get("exitCode"),
                    "resultHash": result["sha256"],
                },
            )
            result["eventRevision"] = store._append_event(
                "tool.succeeded" if result["status"] == "succeeded" else "tool.failed",
                session_id,
                {
                    "toolCallId": tool_call_id,
                    "toolName": "Bash",
                    "status": result["status"],
                    "errorCode": result["errorCode"],
                },
            )
            connection.execute(
                "UPDATE idempotency SET result_json = ? WHERE session_id = ? AND idempotency_key = ?",
                (store._json(result), session_id, idempotency_key),
            )
        return result
    except (sqlite3.Error, OSError):
        with store._lock:
            return json.loads(
                connection.execute(
                    "SELECT result_json FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
                    (session_id, idempotency_key),
                ).fetchone()["result_json"]
            )
