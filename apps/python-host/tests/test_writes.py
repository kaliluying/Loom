import hashlib
import json
import multiprocessing
import os
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from pi_host.store import HostStore


def setup_write(tmp_path):
    project = tmp_path / "project"
    project.mkdir()
    (project / "keep.txt").write_text("unrelated")
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(project), "write")
    turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
    scope = dict(turn_id=turn["id"], runtime_generation=1, owner="electron-main",
                 lease_token=turn["lease_token"], principal="agent-runtime")
    return store, project, session["id"], scope


def approve(store, project, session):
    return store.grant_capability(session, str(project), "write", "workspace.write")


def write(store, session, scope, *, path="result.txt", content="approved content", key="write", **kwargs):
    return store.execute_write(session, key, {"path": path, "content": content}, key, **(scope | kwargs))


def test_distinct_permission_and_execution_ownership(tmp_path):
    store, project, session, scope = setup_write(tmp_path)
    try:
        store.grant_capability(session, str(project), "read", "workspace.read")
        with pytest.raises(PermissionError, match="workspace.write"):
            write(store, session, scope)
        approve(store, project, session)
        for changed in [{"turn_id": ""}, {"lease_token": "stale"}, {"runtime_generation": 2},
                        {"owner": "foreign"}, {"principal": "electron-main"}, {"task_id": "foreign"}]:
            with pytest.raises((PermissionError, ValueError, KeyError)):
                write(store, session, scope, **changed)
        assert not (project / "result.txt").exists()
        assert write(store, session, scope)["status"] == "succeeded"
        assert (project / "result.txt").read_text() == "approved content"
    finally:
        store.close()


def test_committed_retry_never_rewrites_changed_content_after_revocation_and_restart(tmp_path):
    store, project, session, scope = setup_write(tmp_path)
    grant = approve(store, project, session)
    result = write(store, session, scope)
    assert result["sha256"] == hashlib.sha256(b"approved content").hexdigest()
    (project / "result.txt").write_text("later user edit")
    store.revoke_capability(session, str(project), grant["id"])
    assert write(store, session, scope) == result
    with pytest.raises(RuntimeError, match="IDEMPOTENCY_CONFLICT"):
        write(store, session, scope, content="different")
    with pytest.raises(PermissionError):
        write(store, session, scope, key="revoked")
    store.close()
    reopened = HostStore(tmp_path / "host.sqlite")
    try:
        assert write(reopened, session, scope) == result
        assert (project / "result.txt").read_text() == "later user edit"
        assert (project / "keep.txt").read_text() == "unrelated"
    finally:
        reopened.close()


@pytest.mark.parametrize("path", ["../outside.txt", ".env", "secret.pem", "id_rsa",
                                 ".git/objects/object", ".git/config", "credentials.json"])
def test_containment_and_security_policy(tmp_path, path):
    store, project, session, scope = setup_write(tmp_path)
    approve(store, project, session)
    try:
        with pytest.raises(PermissionError):
            write(store, session, scope, path=path)
        assert not (tmp_path / "outside.txt").exists()
        assert sorted(p.name for p in project.iterdir()) == ["keep.txt"]
    finally:
        store.close()


def test_symlinks_hardlinks_special_files_and_parent_swap(tmp_path, monkeypatch):
    store, project, session, scope = setup_write(tmp_path)
    approve(store, project, session)
    outside = tmp_path / "outside.txt"
    outside.write_text("outside")
    (project / "alias").symlink_to(outside)
    (project / "dir").symlink_to(tmp_path, target_is_directory=True)
    os.link(outside, project / "hard")
    os.mkfifo(project / "pipe")
    try:
        for path in ["alias", "dir/outside.txt", "hard", "pipe"]:
            result = write(store, session, scope, key=path, path=path)
            assert result["status"] == "failed"
        parent = project / "sub"
        parent.mkdir()
        original_fsync = os.fsync

        def swap_after_staging(fd):
            original_fsync(fd)
            if parent.is_dir() and not parent.is_symlink():
                parent.rename(tmp_path / "moved")
                parent.symlink_to(tmp_path, target_is_directory=True)

        monkeypatch.setattr(os, "fsync", swap_after_staging)
        result = write(store, session, scope, key="swap", path="sub/result.txt")
        assert result["status"] == "failed"
        assert not (tmp_path / "result.txt").exists()
        assert not (tmp_path / "moved" / "result.txt").exists()
        assert not list((tmp_path / "moved").iterdir())
        assert outside.read_text() == "outside"
    finally:
        store.close()


@pytest.mark.parametrize("phase", ["before", "replace-before", "after", "commit"])
def test_failures_never_blindly_replay(tmp_path, monkeypatch, phase):
    store, project, session, scope = setup_write(tmp_path)
    approve(store, project, session)
    target = project / "result.txt"
    target.write_text("original")
    original_replace = os.replace
    original_fsync = os.fsync

    if phase == "before":
        monkeypatch.setattr(os, "fsync", lambda _: (_ for _ in ()).throw(OSError("fixture before")))
    elif phase == "replace-before":
        monkeypatch.setattr(os, "replace", lambda *args, **kwargs: (_ for _ in ()).throw(OSError("fixture replace")))
    elif phase == "after":
        def replace_then_fail(*args, **kwargs):
            original_replace(*args, **kwargs)
            raise OSError("fixture after")
        monkeypatch.setattr(os, "replace", replace_then_fail)
    else:
        store._connection.execute("""CREATE TRIGGER fail_write_commit BEFORE INSERT ON events
            WHEN NEW.type = 'tool.succeeded' BEGIN SELECT RAISE(ABORT, 'fixture commit'); END""")
    result = write(store, session, scope)
    assert result["status"] == ("failed" if phase in {"before", "replace-before"} else "unknown_outcome")
    assert result["errorCode"] == ("TOOL_FAILED" if phase in {"before", "replace-before"} else "TOOL_UNKNOWN_OUTCOME")
    assert target.read_text() == ("original" if phase in {"before", "replace-before"} else "approved content")
    target.write_text("user edit after failure")
    monkeypatch.setattr(os, "replace", original_replace)
    monkeypatch.setattr(os, "fsync", original_fsync)
    assert write(store, session, scope) == result
    store.close()
    reopened = HostStore(tmp_path / "host.sqlite")
    try:
        assert write(reopened, session, scope) == result
        assert target.read_text() == "user edit after failure"
        assert not list(project.glob(".pi-write-*"))
    finally:
        reopened.close()


def test_concurrent_retries_replace_only_once_and_audit_is_redacted(tmp_path, monkeypatch):
    store, project, session, scope = setup_write(tmp_path)
    approve(store, project, session)
    original = os.replace
    mutations = []

    def replace(*args, **kwargs):
        mutations.append(True)
        return original(*args, **kwargs)

    monkeypatch.setattr(os, "replace", replace)
    try:
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(lambda _: write(store, session, scope), range(4)))
        assert results == [results[0]] * 4
        assert mutations == [True]
        records = [json.loads(row["payload_json"]) for row in store.events_after(session, 0)
                   if row["type"] == "audit.write"]
        assert [row["outcome"] for row in records] == ["unknown_outcome", "succeeded"]
        for row in records:
            assert row["capability"] == "write"
            assert row["capabilityClass"] == "workspace.write"
            assert len(json.dumps(row)) < 2048
        encoded = json.dumps(records)
        assert "approved content" not in encoded and "result.txt" not in encoded
    finally:
        store.close()


@pytest.mark.parametrize("after_mutation", [False, True])
def test_cancellation_boundary(tmp_path, monkeypatch, after_mutation):
    store, project, session, scope = setup_write(tmp_path)
    approve(store, project, session)
    cancellation = threading.Event()
    original_replace, original_fsync = os.replace, os.fsync

    def replace(*args, **kwargs):
        original_replace(*args, **kwargs)
        cancellation.set()

    def fsync(fd):
        original_fsync(fd)
        if not after_mutation:
            cancellation.set()

    monkeypatch.setattr(os, "replace", replace)
    monkeypatch.setattr(os, "fsync", fsync)
    try:
        result = write(store, session, scope, cancelled=cancellation.is_set)
        assert result["status"] == ("succeeded" if after_mutation else "cancelled")
        assert (project / "result.txt").exists() == after_mutation
        assert write(store, session, scope) == result
    finally:
        store.close()


def test_revocation_waits_for_admitted_write_and_denies_later_admission(tmp_path, monkeypatch):
    store, project, session, scope = setup_write(tmp_path)
    grant = approve(store, project, session)
    entered, release, revoking, revoked = (threading.Event() for _ in range(4))
    original = os.replace

    def replace(*args, **kwargs):
        entered.set()
        assert release.wait(5)
        return original(*args, **kwargs)

    def revoke():
        revoking.set()
        store.revoke_capability(session, str(project), grant["id"])
        revoked.set()

    monkeypatch.setattr(os, "replace", replace)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            writing = pool.submit(write, store, session, scope)
            assert entered.wait(5)
            revocation = pool.submit(revoke)
            assert revoking.wait(5)
            assert not revoked.is_set()
            release.set()
            assert writing.result(5)["status"] == "succeeded"
            revocation.result(5)
        with pytest.raises(PermissionError):
            write(store, session, scope, key="after-revoke")
    finally:
        release.set()
        store.close()


def crash_writer(root, phase, ready):
    from unittest.mock import patch
    from pi_host import workspace_write

    store, project, session, scope = setup_write(Path(root))
    approve(store, project, session)
    ready.send((session, scope))
    original = workspace_write._atomic_replace

    def interrupted(*args, **kwargs):
        if phase == "after":
            original(*args, **kwargs)
        os._exit(27)

    with patch.object(workspace_write, "_atomic_replace", interrupted):
        write(store, session, scope)


@pytest.mark.parametrize("phase", ["before", "after"])
def test_process_interruption_restores_uncertain_operation_without_replay(tmp_path, phase):
    context = multiprocessing.get_context("spawn")
    receive, send = context.Pipe(duplex=False)
    process = context.Process(target=crash_writer, args=(str(tmp_path), phase, send))
    process.start()
    send.close()
    try:
        assert receive.poll(10), "fixture Host did not admit the operation"
        session, scope = receive.recv()
        process.join(10)
        assert process.exitcode == 27
        target = tmp_path / "project" / "result.txt"
        assert target.exists() == (phase == "after")
        store = HostStore(tmp_path / "host.sqlite")
        try:
            result = write(store, session, scope)
            assert result["status"] == "unknown_outcome"
            assert result["errorCode"] == "TOOL_UNKNOWN_OUTCOME"
            assert target.exists() == (phase == "after")
            assert store.snapshot(session, 0)["turns"][0]["status"] == "interrupted"
        finally:
            store.close()
    finally:
        receive.close()
        if process.is_alive():
            process.terminate()
            process.join(5)


def test_host_state_is_not_a_workspace_write_target(tmp_path):
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(tmp_path), "state protection")["id"]
    approve(store, tmp_path, session)
    turn = store.begin_turn(session, runtime_generation=1, owner="electron-main")
    scope = dict(turn_id=turn["id"], runtime_generation=1, owner="electron-main",
                 lease_token=turn["lease_token"], principal="agent-runtime")
    try:
        for path in ["host.sqlite", "host.sqlite-wal", "host.sqlite-shm", "host.sqlite.lock",
                     "host.sqlite.artifacts/output", "artifacts/output"]:
            with pytest.raises(PermissionError, match="WORKSPACE_PATH_DENIED"):
                write(store, session, scope, key=path, path=path)
        assert store.get_session(session)["title"] == "state protection"
    finally:
        store.close()
