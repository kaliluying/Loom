import hashlib
import json
import os
import sys
import time
from pathlib import Path

import pytest

from pi_host.store import HostStore


def setup_shell(tmp_path: Path):
    project = tmp_path / "project"
    project.mkdir()
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(project), "shell-test")
    turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
    scope = dict(
        turn_id=turn["id"],
        runtime_generation=1,
        owner="electron-main",
        lease_token=turn["lease_token"],
        principal="agent-runtime",
    )
    return store, project, session["id"], scope


def approve_shell(store: HostStore, project: Path, session_id: str):
    return store.grant_capability(session_id, str(project), "shell", "workspace.shell")


def run_shell(store: HostStore, session_id: str, scope: dict, command: str, key: str = "bash-1", **kwargs):
    args = {"command": command}
    if "timeoutMs" in kwargs:
        args["timeoutMs"] = kwargs.pop("timeoutMs")
    if "commandShellId" in kwargs:
        args["commandShellId"] = kwargs.pop("commandShellId")
    return store.execute_shell(session_id, key, args, key, **(scope | kwargs))


def test_shell_capability_isolation(tmp_path: Path):
    store, project, session_id, scope = setup_shell(tmp_path)
    try:
        # Read grant does NOT grant shell
        store.grant_capability(session_id, str(project), "read", "workspace.read")
        with pytest.raises(PermissionError, match="workspace.shell"):
            run_shell(store, session_id, scope, "echo hello")

        # Write grant does NOT grant shell
        store.grant_capability(session_id, str(project), "write", "workspace.write")
        with pytest.raises(PermissionError, match="workspace.shell"):
            run_shell(store, session_id, scope, "echo hello")

        # Edit grant does NOT grant shell
        store.grant_capability(session_id, str(project), "edit", "workspace.edit")
        with pytest.raises(PermissionError, match="workspace.shell"):
            run_shell(store, session_id, scope, "echo hello")

        # Explicit shell grant allows execution
        grant = approve_shell(store, project, session_id)
        res = run_shell(store, session_id, scope, "echo 'granted'")
        assert res["status"] == "succeeded"
        assert "granted" in res["stdout"]

        # Revocation immediately blocks subsequent execution
        store.revoke_capability(session_id, str(project), grant["id"])
        with pytest.raises(PermissionError, match="workspace.shell"):
            run_shell(store, session_id, scope, "echo 'after-revoke'", key="bash-2")
    finally:
        store.close()


def test_shell_lease_and_principal_validation(tmp_path: Path):
    store, project, session_id, scope = setup_shell(tmp_path)
    try:
        approve_shell(store, project, session_id)

        # Missing turn_id
        with pytest.raises(PermissionError, match="admitted Runtime Turn"):
            run_shell(store, session_id, scope, "echo 1", key="k1", turn_id="")

        # Wrong principal
        with pytest.raises(PermissionError, match="admitted Runtime Turn"):
            run_shell(store, session_id, scope, "echo 1", key="k2", principal="electron-main")

        # Stale lease token
        with pytest.raises(PermissionError):
            run_shell(store, session_id, scope, "echo 1", key="k3", lease_token="invalid")

        # Wrong generation
        with pytest.raises(PermissionError):
            run_shell(store, session_id, scope, "echo 1", key="k4", runtime_generation=999)
    finally:
        store.close()


def test_shell_execution_success_and_nonzero_exit(tmp_path: Path):
    store, project, session_id, scope = setup_shell(tmp_path)
    try:
        approve_shell(store, project, session_id)

        # Successful command
        res_ok = run_shell(store, session_id, scope, "printf 'foo stdout'; printf 'bar stderr' >&2", key="cmd-ok")
        assert res_ok["status"] == "succeeded"
        assert res_ok["errorCode"] == ""
        assert res_ok["exitCode"] == 0
        assert res_ok["stdout"] == "foo stdout"
        assert res_ok["stderr"] == "bar stderr"
        assert res_ok["truncated"] is False
        assert res_ok["commandShellId"] == "bash"

        # Non-zero exit code
        res_fail = run_shell(store, session_id, scope, "echo 'exiting with 42' >&2; exit 42", key="cmd-fail")
        assert res_fail["status"] == "failed"
        assert res_fail["errorCode"] == "TOOL_FAILED"
        assert res_fail["exitCode"] == 42
        assert "exiting with 42" in res_fail["stderr"]
    finally:
        store.close()


def test_shell_output_truncation(tmp_path: Path):
    store, project, session_id, scope = setup_shell(tmp_path)
    try:
        approve_shell(store, project, session_id)

        # Generate >96 KiB stdout
        res = run_shell(store, session_id, scope, f"{sys.executable} -c \"print('A' * 120000)\"", key="cmd-trunc")
        assert res["status"] == "succeeded"
        assert res["truncated"] is True
        assert "[truncated:" in res["stdout"]
        assert len(res["stdout"].encode("utf-8")) <= 98304 + 1024
    finally:
        store.close()


def test_shell_timeout_and_process_cleanup(tmp_path: Path):
    store, project, session_id, scope = setup_shell(tmp_path)
    try:
        approve_shell(store, project, session_id)

        start = time.monotonic()
        res = run_shell(store, session_id, scope, "sleep 10", key="cmd-timeout", timeoutMs=1000)
        duration = time.monotonic() - start

        assert res["status"] == "failed"
        assert res["errorCode"] == "TOOL_TIMEOUT"
        assert duration < 5.0
    finally:
        store.close()


def test_shell_cancellation_and_process_cleanup(tmp_path: Path):
    store, project, session_id, scope = setup_shell(tmp_path)
    try:
        approve_shell(store, project, session_id)

        cancelled_flag = False

        def cancel_check():
            return cancelled_flag

        def cancel_after():
            time.sleep(0.1)
            nonlocal cancelled_flag
            cancelled_flag = True

        import threading
        t = threading.Thread(target=cancel_after)
        t.start()

        start = time.monotonic()
        res = run_shell(store, session_id, scope, "sleep 10", key="cmd-cancel", cancelled=cancel_check)
        t.join()
        duration = time.monotonic() - start

        assert res["status"] == "cancelled"
        assert res["errorCode"] == "TOOL_ABORTED"
        assert duration < 3.0
    finally:
        store.close()


def test_shell_idempotency_and_conflict(tmp_path: Path):
    store, project, session_id, scope = setup_shell(tmp_path)
    try:
        approve_shell(store, project, session_id)

        marker_file = project / "marker.txt"
        # First call creates marker and prints output
        res1 = run_shell(store, session_id, scope, f"echo 'run1' >> '{marker_file}'; echo 'result1'", key="idem-1")
        assert res1["status"] == "succeeded"
        assert res1["stdout"].strip() == "result1"
        assert marker_file.read_text().strip() == "run1"

        # Replay with same key and same command returns cached result without running command again
        res2 = run_shell(store, session_id, scope, f"echo 'run1' >> '{marker_file}'; echo 'result1'", key="idem-1")
        assert res2 == res1
        # Content in marker file did NOT increase to two lines!
        assert marker_file.read_text().strip() == "run1"

        # Calling with same idempotency key but different command raises IDEMPOTENCY_CONFLICT
        with pytest.raises(RuntimeError, match="IDEMPOTENCY_CONFLICT"):
            run_shell(store, session_id, scope, "echo 'different'", key="idem-1")
    finally:
        store.close()


def test_shell_audit_event_privacy(tmp_path: Path):
    store, project, session_id, scope = setup_shell(tmp_path)
    try:
        approve_shell(store, project, session_id)

        secret_cmd = "echo 'SUPER_SECRET_TOKEN_12345'"
        res = run_shell(store, session_id, scope, secret_cmd, key="audit-privacy")
        assert res["status"] == "succeeded"

        snapshot = store.snapshot(session_id, 0)
        audit_events = [
            json.loads(e["payload_json"])
            for e in snapshot["events"]
            if e["type"] == "audit.shell"
        ]
        assert len(audit_events) >= 2  # pending reservation + completed outcome

        for event in audit_events:
            assert "SUPER_SECRET_TOKEN_12345" not in json.dumps(event)
            assert event["commandShellId"] == "bash"
            assert event["commandHash"] == hashlib.sha256(secret_cmd.encode("utf-8")).hexdigest()
            assert event["commandLength"] == len(secret_cmd.encode("utf-8"))
            assert event["capability"] == "shell"
            assert event["capabilityClass"] == "workspace.shell"
    finally:
        store.close()


def test_shell_argument_validation(tmp_path: Path):
    store, project, session_id, scope = setup_shell(tmp_path)
    try:
        approve_shell(store, project, session_id)

        # Empty command
        with pytest.raises(ValueError, match="non-empty string"):
            store.execute_shell(session_id, "k", {"command": ""}, "k", **scope)

        # Embedded NUL
        with pytest.raises(ValueError, match="embedded NUL"):
            store.execute_shell(session_id, "k", {"command": "echo\0bad"}, "k", **scope)

        # Invalid timeout
        with pytest.raises(ValueError, match="timeoutMs"):
            store.execute_shell(session_id, "k", {"command": "echo 1", "timeoutMs": 0}, "k", **scope)
        with pytest.raises(ValueError, match="timeoutMs"):
            store.execute_shell(session_id, "k", {"command": "echo 1", "timeoutMs": 500}, "k", **scope)
        with pytest.raises(ValueError, match="timeoutMs"):
            store.execute_shell(session_id, "k", {"command": "echo 1", "timeoutMs": 999999999}, "k", **scope)

        # Unknown shell ID
        with pytest.raises(ValueError, match="unknown command shell id"):
            store.execute_shell(session_id, "k", {"command": "echo 1", "commandShellId": "fish"}, "k", **scope)
    finally:
        store.close()
