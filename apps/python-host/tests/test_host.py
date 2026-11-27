import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sqlite3
from threading import Barrier

import pytest

from pi_host.store import SCHEMA_VERSION, HostStore


@pytest.mark.parametrize("interrupted", [False, True])
def test_workspace_snapshot_v8_migration_preserves_existing_rows(tmp_path: Path, interrupted: bool) -> None:
    db = tmp_path / "host.sqlite"
    store = HostStore(db)
    session_id = store.create_session(str(tmp_path), "v8 snapshot")["id"]
    store.close()

    # Install the actual v8 table shape, then optionally replay just the ALTER.
    with sqlite3.connect(db) as connection:
        connection.execute("DROP TABLE workspace_snapshots")
        connection.execute("""
            CREATE TABLE workspace_snapshots (
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                path TEXT NOT NULL, tag TEXT NOT NULL, content BLOB NOT NULL,
                sha256 TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
                PRIMARY KEY (session_id, path, tag)
            )
        """)
        connection.execute("INSERT INTO workspace_snapshots VALUES (?, ?, ?, ?, ?, ?)",
                           (session_id, "file.txt", "TAG", b"original", "original-hash", 1))
        connection.execute("PRAGMA user_version = 8")
        if interrupted:
            connection.execute("ALTER TABLE workspace_snapshots ADD COLUMN seen_lines_json TEXT")
            connection.execute("UPDATE workspace_snapshots SET seen_lines_json = '[1,2]'")

    upgraded = HostStore(db)
    try:
        row = upgraded.workspace_snapshot(session_id, "file.txt", "TAG")
        assert dict(row) == {
            "session_id": session_id, "path": "file.txt", "tag": "TAG", "content": b"original",
            "sha256": "original-hash", "created_at_ms": 1,
            "seen_lines_json": "[1,2]" if interrupted else None,
        }
        with sqlite3.connect(db) as connection:
            assert connection.execute("PRAGMA user_version").fetchone() == (SCHEMA_VERSION,)
    finally:
        upgraded.close()


def test_create_session_retry_recovers_normalized_result_across_restart(tmp_path: Path) -> None:
    root = tmp_path / "project"
    root.mkdir()
    alias = tmp_path / "alias"
    alias.symlink_to(root, target_is_directory=True)
    db = tmp_path / "host.sqlite"
    store = HostStore(db)
    try:
        first = dict(store.create_session(str(root), "", idempotency_key="create-1"))
        with ThreadPoolExecutor(max_workers=4) as executor:
            retries = list(executor.map(
                lambda _: dict(store.create_session(
                    str(alias), "Untitled session", idempotency_key="create-1"
                )),
                range(4),
            ))
        assert retries == [first] * 4
        assert [event["type"] for event in store.events_after(first["id"], 0)] == [
            "session.created"
        ]
    finally:
        store.close()

    restarted = HostStore(db)
    try:
        assert dict(restarted.create_session(
            str(root), "", idempotency_key="create-1"
        )) == first
        assert dict(restarted.get_session(first["id"])) == first
    finally:
        restarted.close()


def test_grant_retry_recovers_one_approval_across_restart(tmp_path: Path) -> None:
    root = tmp_path / "project"
    root.mkdir()
    alias = tmp_path / "alias"
    alias.symlink_to(root, target_is_directory=True)
    db = tmp_path / "host.sqlite"
    store = HostStore(db)
    try:
        session = store.create_session(str(root), "approval")
        with ThreadPoolExecutor(max_workers=4) as executor:
            results = list(executor.map(
                lambda _: dict(store.grant_capability(
                    session["id"], str(alias), "read", "workspace.read",
                    idempotency_key="approval-1",
                )),
                range(4),
            ))
        assert results == [results[0]] * 4
        assert store.has_capability(session["id"], "read", "workspace.read")
        before = store.snapshot(session["id"], 0)
        assert [event["type"] for event in before["events"]] == [
            "session.created", "capability.granted"
        ]
    finally:
        store.close()

    restarted = HostStore(db)
    try:
        assert dict(restarted.grant_capability(
            session["id"], str(root), "read", "workspace.read",
            idempotency_key="approval-1",
        )) == results[0]
        assert restarted.snapshot(session["id"], 0)["event_revision"] == before["event_revision"]
    finally:
        restarted.close()


@pytest.mark.parametrize("changed", ["session", "missing-session", "project", "capability", "class", "operation"])
def test_grant_key_rejects_changed_command_identity(tmp_path: Path, changed: str) -> None:
    project = tmp_path / "project"
    project.mkdir()
    store = HostStore(tmp_path / "host.sqlite")
    try:
        session = store.create_session(str(project), "first")
        other = store.create_session(str(project), "other")
        store.grant_capability(
            session["id"], str(project), "read", "workspace.read", "grant"
        )
        before = store.snapshot(session["id"], 0)["event_revision"]
        with pytest.raises(RuntimeError, match="IDEMPOTENCY_CONFLICT"):
            if changed == "operation":
                store.create_session(str(project), "first", "grant")
            else:
                store.grant_capability(
                    other["id"] if changed == "session" else
                    "sess_missing" if changed == "missing-session" else session["id"],
                    str(tmp_path if changed == "project" else project),
                    "write" if changed == "capability" else "read",
                    "workspace.write" if changed == "class" else "workspace.read",
                    "grant",
                )
        assert store.snapshot(session["id"], 0)["event_revision"] == before
        assert not store.has_capability(other["id"], "read", "workspace.read")
    finally:
        store.close()


def test_simultaneous_command_admission_serializes_across_connections(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    stores = [HostStore(tmp_path / "host.sqlite") for _ in range(4)]
    barrier = Barrier(4)
    try:
        def create(store):
            barrier.wait(timeout=3)
            return dict(store.create_session(str(project), "first", "create"))

        with ThreadPoolExecutor(max_workers=4) as executor:
            sessions = list(executor.map(create, stores))
        assert sessions == [sessions[0]] * 4

        def grant(store):
            barrier.wait(timeout=3)
            return dict(store.grant_capability(
                sessions[0]["id"], str(project), "read", "workspace.read", "grant"
            ))

        with ThreadPoolExecutor(max_workers=4) as executor:
            grants = list(executor.map(grant, stores))
        assert grants == [grants[0]] * 4
        assert [event["type"] for event in stores[0].events_after(sessions[0]["id"], 0)] == [
            "session.created", "capability.granted"
        ]
    finally:
        for store in stores:
            store.close()


def test_concurrent_conflicting_commands_commit_only_one_result(tmp_path: Path) -> None:
    store = HostStore(tmp_path / "host.sqlite")
    barrier = Barrier(2)
    try:
        def create(title):
            barrier.wait(timeout=3)
            return dict(store.create_session(str(tmp_path), title, "one-key"))

        with ThreadPoolExecutor(max_workers=2) as executor:
            futures = [executor.submit(create, title) for title in ["first", "second"]]
        results = [future.result() for future in futures if future.exception() is None]
        failures = [future.exception() for future in futures if future.exception() is not None]
        assert len(results) == len(failures) == 1
        assert isinstance(failures[0], RuntimeError)
        assert str(failures[0]) == "IDEMPOTENCY_CONFLICT"
        winner = results[0]
        assert dict(store.create_session(str(tmp_path), winner["title"], "one-key")) == winner
        assert [event["type"] for event in store.events_after(winner["id"], 0)] == [
            "session.created"
        ]
    finally:
        store.close()


def test_optional_command_keys_preserve_legacy_creation_and_bound_supplied_keys(tmp_path: Path) -> None:
    store = HostStore(tmp_path / "host.sqlite")
    try:
        first = store.create_session(str(tmp_path), "legacy")
        second = store.create_session(str(tmp_path), "legacy", "")
        assert first["id"] != second["id"]
        grants = [
            store.grant_capability(first["id"], str(tmp_path), "read", "workspace.read"),
            store.grant_capability(first["id"], str(tmp_path), "read", "workspace.read", ""),
        ]
        assert grants[0]["id"] != grants[1]["id"]
        for request in [
            lambda key: store.create_session(str(tmp_path), "bounded", key),
            lambda key: store.grant_capability(
                second["id"], str(tmp_path), "read", "workspace.read", key
            ),
        ]:
            with pytest.raises(ValueError, match="idempotency_key"):
                request("x" * 257)
        session = store.create_session(str(tmp_path), "bounded", "x" * 256)
        assert dict(store.create_session(str(tmp_path), "bounded", "x" * 256)) == dict(session)
        grant = store.grant_capability(
            second["id"], str(tmp_path), "read", "workspace.read", "y" * 256
        )
        assert dict(store.grant_capability(
            second["id"], str(tmp_path), "read", "workspace.read", "y" * 256
        )) == dict(grant)
        assert not store.has_capability(session["id"], "read", "workspace.read")
    finally:
        store.close()


def test_read_requires_session_grant_and_retries_idempotently(tmp_path: Path) -> None:
    root = tmp_path / "project"
    root.mkdir()
    source = root / "README.md"
    source.write_text("hello host", encoding="utf-8")
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(root), "demo")

    with pytest.raises(PermissionError):
        store.execute_read(session["id"], "call-1", {"path": "README.md"}, "idem-1")

    store.grant_capability(session["id"], str(root), "read", "workspace.read")
    first = store.execute_read(session["id"], "call-1", {"path": "README.md"}, "idem-1")
    second = store.execute_read(session["id"], "call-1", {"path": "README.md"}, "idem-1")
    assert first == second
    assert first["content"][0]["text"] == "hello host"

    with pytest.raises(RuntimeError, match="IDEMPOTENCY_CONFLICT"):
        store.execute_read(session["id"], "call-1", {"path": "missing"}, "idem-1")

    with ThreadPoolExecutor(max_workers=4) as executor:
        results = list(
            executor.map(
                lambda _: store.execute_read(
                    session["id"], "call-2", {"path": "README.md"}, "idem-2"
                ),
                range(4),
            )
        )
    assert all(result == results[0] for result in results)


def test_read_does_not_escape_project_root(tmp_path: Path) -> None:
    root = tmp_path / "project"
    root.mkdir()
    outside = tmp_path / "outside.txt"
    outside.write_text("private", encoding="utf-8")
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(root), "demo")
    store.grant_capability(session["id"], str(root), "read", "workspace.read")

    with pytest.raises(PermissionError):
        store.execute_read(session["id"], "call-1", {"path": "../outside.txt"}, "idem-2")

    link = root / "outside-link.txt"
    link.symlink_to(outside)
    with pytest.raises(PermissionError):
        store.execute_read(session["id"], "call-2", {"path": link.name}, "idem-3")


def test_session_and_idempotency_survive_store_restart(tmp_path: Path) -> None:
    root = tmp_path / "project"
    root.mkdir()
    (root / "README.md").write_text("persisted", encoding="utf-8")
    db = tmp_path / "host.sqlite"
    store = HostStore(db)
    session = store.create_session(str(root), "demo")
    store.grant_capability(session["id"], str(root), "read", "workspace.read")
    first = store.execute_read(session["id"], "call-1", {"path": "README.md"}, "idem-1")
    store.close()

    restarted = HostStore(db)
    assert restarted.get_session(session["id"])["title"] == "demo"
    assert restarted.execute_read(
        session["id"], "call-1", {"path": "README.md"}, "idem-1"
    ) == first
    restarted.close()


@pytest.mark.parametrize("version", [3, 5, 8, 17])
def test_upgrade_backfills_turn_task_id_for_any_older_version(tmp_path: Path, version: int) -> None:
    """An older database can stop at any version; the column must still arrive."""
    db = tmp_path / "host.sqlite"
    project = tmp_path / "project"
    project.mkdir()
    HostStore(db).close()

    with sqlite3.connect(db) as connection:
        connection.execute("ALTER TABLE turns DROP COLUMN task_id")
        connection.execute(f"PRAGMA user_version = {version}")

    upgraded = HostStore(db)
    try:
        session_id = upgraded.create_session(str(project), "legacy turn")["id"]
        turn = upgraded.begin_turn(session_id, runtime_generation=1, owner="electron-main")
        assert turn["session_id"] == session_id
    finally:
        upgraded.close()


def test_upgrade_backfills_seen_lines_for_a_version_3_database(tmp_path: Path) -> None:
    db = tmp_path / "host.sqlite"
    store = HostStore(db)
    session_id = store.create_session(str(tmp_path), "legacy snapshot")["id"]
    store.close()

    with sqlite3.connect(db) as connection:
        connection.execute("ALTER TABLE workspace_snapshots DROP COLUMN seen_lines_json")
        connection.execute("PRAGMA user_version = 3")

    upgraded = HostStore(db)
    try:
        upgraded.record_workspace_snapshot(session_id, "file.txt", "TAG", b"one", {1})
        upgraded.record_workspace_snapshot(session_id, "file.txt", "TAG", b"one", {2})
        stored = upgraded.workspace_snapshot(session_id, "file.txt", "TAG")
        assert json.loads(stored["seen_lines_json"]) == [1, 2]
    finally:
        upgraded.close()
