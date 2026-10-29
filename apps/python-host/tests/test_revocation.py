import hashlib
import json
import os
import sqlite3
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from pi_host.store import HostStore


def test_revoked_grant_denies_new_reads_but_preserves_committed_retries(tmp_path: Path):
    project = tmp_path / "project"
    project.mkdir()
    (project / "readme").write_text("approved content")
    database = tmp_path / "host.sqlite"
    store = HostStore(database)
    session = store.create_session(str(project), "revoke")
    session_id = session["id"]
    grant = store.grant_capability(session_id, str(project), "read", "workspace.read")
    original = store.execute_read(session_id, "read", {"path": "readme"}, "read")

    revoked = store.revoke_capability(session_id, str(project), grant["id"])
    assert revoked["revoked"]
    revision = store.snapshot(session_id, 0)["event_revision"]
    assert dict(store.revoke_capability(session_id, str(project), grant["id"])) == dict(revoked)
    assert store.snapshot(session_id, 0)["event_revision"] == revision
    with pytest.raises(PermissionError):
        store.execute_read(session_id, "later", {"path": "readme"}, "later")
    store.close()

    with_store = HostStore(database)
    try:
        assert dict(with_store.revoke_capability(session_id, str(project), grant["id"])) == dict(revoked)
        assert with_store.execute_read(session_id, "read", {"path": "readme"}, "read") == original
        with pytest.raises(PermissionError):
            with_store.execute_read(session_id, "restart", {"path": "readme"}, "restart")
    finally:
        with_store.close()


def test_security_decisions_are_durable_bounded_and_redacted(tmp_path: Path):
    project = tmp_path / "private-project-name"
    project.mkdir()
    secret_path = "credential-file-name"
    (project / secret_path).write_text("raw private file contents")
    database = tmp_path / "host.sqlite"
    store = HostStore(database)
    session_id = store.create_session(str(project), "demo")["id"]
    args = {
        "path": secret_path, "maxBytes": 10,
        "authorization": "Bearer do-not-retain", "cookie": "private-cookie",
        "extra": "x" * 100_000,
    }
    with pytest.raises(PermissionError):
        store.execute_read(session_id, "denied", args, "denied")
    grant = store.grant_capability(session_id, str(project), "read", "workspace.read")
    store.execute_read(session_id, "allowed", args, "allowed")
    with pytest.raises(FileNotFoundError):
        store.execute_read(session_id, "missing", {"path": "secret-missing-file"}, "missing")
    store.revoke_capability(session_id, str(project), grant["id"])
    store.close()

    store = HostStore(database)
    try:
        events = store.snapshot(session_id, 0)["events"]
        records = [
            json.loads(row["payload_json"]) for row in events
            if row["type"] in {"audit.read", "capability.granted", "capability.revoked"}
        ]
        assert [(row["decision"], row["outcome"]) for row in records] == [
            ("denied", "denied"), ("allowed", "granted"), ("allowed", "succeeded"),
            ("allowed", "failed"), ("allowed", "revoked"),
        ]
        for record in records:
            assert record["principal"] == "electron-main"
            assert record["sessionId"] == session_id
            assert record["capability"] == "read"
            assert record["capabilityClass"] == "workspace.read"
            assert record["projectRootHash"] == hashlib.sha256(str(project.resolve()).encode()).hexdigest()
            assert len(json.dumps(record).encode()) < 2048
        assert records[0]["toolCallId"] == "denied"
        assert records[2]["toolCallId"] == "allowed"
        assert records[2]["argumentSummary"] == {
            "pathHash": hashlib.sha256(secret_path.encode()).hexdigest(), "maxBytes": 10,
        }
        assert records[3]["reason"] == "not_found"
        encoded = json.dumps(records)
        for secret in [
            secret_path, "private-project-name", str(project), "raw private",
            "Bearer do-not-retain", "private-cookie", "secret-missing-file", "xxxx",
        ]:
            assert secret not in encoded
    finally:
        store.close()


def test_foreign_session_cannot_revoke_or_observe_another_sessions_decisions(tmp_path):
    project = tmp_path / "project"
    project.mkdir()
    (project / "readme").write_text("local")
    store = HostStore(tmp_path / "host.sqlite")
    try:
        owner = store.create_session(str(project), "owner")["id"]
        other = store.create_session(str(project), "other")["id"]
        grant = store.grant_capability(owner, str(project), "read", "workspace.read")
        owner_events = [dict(row) for row in store.events_after(owner, 0)]
        with pytest.raises(PermissionError):
            store.revoke_capability(other, str(project), grant["id"])
        with pytest.raises(PermissionError):
            store.revoke_capability(owner, str(tmp_path), grant["id"])
        with pytest.raises(PermissionError):
            store.grant_capability(other, str(tmp_path), "read", "workspace.read")
        store.execute_read(owner, "still-allowed", {"path": "readme"}, "still-allowed")
        assert [dict(row) for row in store.events_after(owner, 0)][:len(owner_events)] == owner_events
        foreign_events = store.snapshot(other, 0)["events"]
        assert all(row["session_id"] == other for row in foreign_events)
        assert [row["type"] for row in foreign_events] == [
            "session.created", "audit.capability.denied", "audit.capability.denied",
        ]
        denied = [json.loads(row["payload_json"]) for row in foreign_events[1:]]
        assert [row["operation"] for row in denied] == ["revoke", "grant"]
        assert all(row["decision"] == "denied" for row in denied)
        assert all(owner not in row["payload_json"] and grant["id"] not in row["payload_json"] for row in foreign_events)
    finally:
        store.close()


def test_path_escape_and_conflicting_retry_are_audited_as_denials(tmp_path):
    project = tmp_path / "project"
    project.mkdir()
    (project / "readme").write_text("allowed")
    (tmp_path / "secret").write_text("private")
    store = HostStore(tmp_path / "host.sqlite")
    try:
        session_id = store.create_session(str(project), "audit denial")["id"]
        store.grant_capability(session_id, str(project), "read", "workspace.read")
        store.execute_read(session_id, "original", {"path": "readme"}, "key")
        before = store.snapshot(session_id, 0)["event_revision"]
        with pytest.raises(PermissionError):
            store.execute_read(session_id, "escape", {"path": "../secret"}, "escape")
        with pytest.raises(RuntimeError, match="IDEMPOTENCY_CONFLICT"):
            store.execute_read(session_id, "conflict", {"path": "readme"}, "key")
        records = [json.loads(row["payload_json"]) for row in store.events_after(session_id, before)]
        assert [(row["toolCallId"], row["decision"], row["outcome"]) for row in records] == [
            ("escape", "denied", "denied"), ("conflict", "denied", "denied"),
        ]
        assert records[1]["reason"] == "idempotency_conflict"
    finally:
        store.close()


def test_admitted_read_finishes_before_concurrent_revoke_commits(tmp_path, monkeypatch):
    project = tmp_path / "project"
    project.mkdir()
    (project / "readme").write_text("admitted")
    store = HostStore(tmp_path / "host.sqlite")
    session_id = store.create_session(str(project), "race")["id"]
    grant = store.grant_capability(session_id, str(project), "read", "workspace.read")
    at_read = threading.Event()
    release_read = threading.Event()
    revoke_started = threading.Event()
    original = os.fdopen

    class PausedFile:
        def __init__(self, fd, mode):
            self.file = original(fd, mode)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            self.file.close()

        def fileno(self):
            return self.file.fileno()

        def read(self, size):
            at_read.set()
            assert release_read.wait(3), "test did not release admitted file I/O"
            return self.file.read(size)

    def revoke():
        revoke_started.set()
        return store.revoke_capability(session_id, str(project), grant["id"])

    monkeypatch.setattr(os, "fdopen", PausedFile)
    try:
        with ThreadPoolExecutor(max_workers=2) as executor:
            reading = executor.submit(store.execute_read, session_id, "admitted", {"path": "readme"}, "key")
            try:
                assert at_read.wait(3)
                revoking = executor.submit(revoke)
                assert revoke_started.wait(3)
                assert not revoking.done()
            finally:
                release_read.set()
            result = reading.result(timeout=3)
            assert result["content"][0]["text"] == "admitted"
            assert revoking.result(timeout=3)["revoked"]
        with pytest.raises(PermissionError):
            store.execute_read(session_id, "late", {"path": "readme"}, "late")
        rows = store.events_after(session_id, result["eventRevision"])
        assert [row["type"] for row in rows] == ["capability.revoked", "audit.read"]
        assert json.loads(rows[-1]["payload_json"])["outcome"] == "denied"
    finally:
        store.close()


@pytest.mark.parametrize("operation", ["grant", "revoke", "read"])
def test_audit_failure_rolls_back_permission_or_result_change(tmp_path, operation):
    project = tmp_path / "project"
    project.mkdir()
    (project / "readme").write_text("no unaudited content")
    database = tmp_path / "host.sqlite"
    store = HostStore(database)
    try:
        session_id = store.create_session(str(project), "rollback")["id"]
        if operation != "grant":
            grant = store.grant_capability(session_id, str(project), "read", "workspace.read")
        before = store.snapshot(session_id, 0)["event_revision"]
        with sqlite3.connect(database) as connection:
            connection.execute(
                """CREATE TRIGGER reject_audit BEFORE INSERT ON events
                   WHEN NEW.type IN ('capability.granted', 'capability.revoked', 'audit.read')
                   BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END"""
            )
        with pytest.raises(sqlite3.IntegrityError, match="injected audit failure"):
            if operation == "grant":
                store.grant_capability(session_id, str(project), "read", "workspace.read")
            elif operation == "revoke":
                store.revoke_capability(session_id, str(project), grant["id"])
            else:
                store.execute_read(session_id, "read", {"path": "readme"}, "key")
        assert store.snapshot(session_id, 0)["event_revision"] == before
        assert store.has_capability(session_id, "read", "workspace.read") == (operation != "grant")
        with sqlite3.connect(database) as connection:
            connection.execute("DROP TRIGGER reject_audit")
        if operation == "revoke":
            assert store.revoke_capability(session_id, str(project), grant["id"])["revoked"]
        elif operation == "read":
            (project / "readme").write_text("retry after rollback")
            assert store.execute_read(session_id, "read", {"path": "readme"}, "key")["content"][0]["text"] == "retry after rollback"
    finally:
        store.close()


def test_repeated_old_revocation_does_not_revoke_an_independent_new_grant(tmp_path):
    store = HostStore(tmp_path / "host.sqlite")
    try:
        session_id = store.create_session(str(tmp_path), "reapproval")["id"]
        old = store.grant_capability(session_id, str(tmp_path), "read", "workspace.read")
        store.revoke_capability(session_id, str(tmp_path), old["id"])
        new = store.grant_capability(session_id, str(tmp_path), "read", "workspace.read")
        store.revoke_capability(session_id, str(tmp_path), old["id"])
        assert store.has_capability(session_id, "read", "workspace.read")
        store.revoke_capability(session_id, str(tmp_path), new["id"])
        assert not store.has_capability(session_id, "read", "workspace.read")
    finally:
        store.close()
