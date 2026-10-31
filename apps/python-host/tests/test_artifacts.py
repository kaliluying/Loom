import hashlib
import sqlite3
from pathlib import Path

import pytest

from pi_host.artifacts import ArtifactStore, MAX_ARTIFACT_BYTES, MAX_ARTIFACT_CHUNK_BYTES, needs_artifact
from pi_host.store import HostStore, SCHEMA_VERSION


def repository(tmp_path: Path) -> tuple[ArtifactStore, sqlite3.Connection]:
    connection = sqlite3.connect(tmp_path / "artifacts.sqlite")
    connection.row_factory = sqlite3.Row
    connection.execute("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY)")
    connection.execute("INSERT OR IGNORE INTO sessions VALUES ('owner')")
    return ArtifactStore(tmp_path / "artifacts", connection), connection


def test_immutable_bounded_snapshot_and_restart(tmp_path: Path) -> None:
    store, connection = repository(tmp_path)
    data = b"content\n" * 20_000
    identity = store.put("owner", "tool", data)
    connection.commit()
    assert identity["sha256"] == hashlib.sha256(data).hexdigest()
    connection.close()
    store, connection = repository(tmp_path)
    assert store.read("owner", identity["id"], 12, 137)["data"] == data[12:149]
    assert store.read("owner", identity["id"], len(data), 1)["eof"]
    assert not store.read("owner", identity["id"], 0, 1)["eof"]
    for offset, length in [(-1, 1), (0, MAX_ARTIFACT_CHUNK_BYTES + 1), (len(data) + 1, 1)]:
        with pytest.raises(ValueError):
            store.read("owner", identity["id"], offset, length)
    connection.close()


def test_scope_and_corruption_fail_closed(tmp_path: Path) -> None:
    store, connection = repository(tmp_path)
    identity = store.put("owner", "tool", b"\x00secret")
    for session, principal in [("foreign", "electron-main"), ("owner", "agent-runtime")]:
        with pytest.raises(PermissionError):
            store.read(session, identity["id"], 0, 6, principal=principal)
    path = store.directory / identity["id"]
    path.chmod(0o600)
    path.write_bytes(b"\x00tamper")
    with pytest.raises(ValueError, match="corrupted"):
        store.read("owner", identity["id"], 0, 1)
    path.unlink()
    with pytest.raises(FileNotFoundError):
        store.read("owner", identity["id"], 0, 1)
    path.symlink_to(tmp_path / "artifacts.sqlite")
    with pytest.raises(OSError):
        store.read("owner", identity["id"], 0, 1)
    with pytest.raises(ValueError):
        store.read("owner", "../artifacts.sqlite", 0, 1)
    connection.close()


def test_cancelled_write_and_retrieval_leave_no_partial_output(tmp_path: Path) -> None:
    store, connection = repository(tmp_path)
    checks = 0

    def cancelled() -> bool:
        nonlocal checks
        checks += 1
        return checks >= 3

    with pytest.raises(InterruptedError):
        store.put("owner", "cancel", b"x" * MAX_ARTIFACT_BYTES, cancelled=cancelled)
    assert list(store.directory.iterdir()) == []
    assert connection.execute("SELECT COUNT(*) FROM artifacts").fetchone()[0] == 0
    with pytest.raises(ValueError):
        store.put("owner", "oversized", b"x" * (MAX_ARTIFACT_BYTES + 1))
    identity = store.put("owner", "read", b"x" * 200_000)
    checks = 0
    with pytest.raises(InterruptedError, match="ARTIFACT_CANCELLED"):
        store.read("owner", identity["id"], 0, 10, cancelled=cancelled)
    assert checks == 3
    assert store.read("owner", identity["id"], 0, 10)["data"] == b"x" * 10
    connection.close()


def test_cleanup_only_owned_incomplete_outputs(tmp_path: Path) -> None:
    store, connection = repository(tmp_path)
    identity = store.put("owner", "keep", b"keep")
    partial = store.directory / f".partial-{'a' * 32}"
    partial.write_bytes(b"incomplete")
    unrelated = store.directory / "notes"
    unrelated.write_bytes(b"unrelated")
    orphan = store.directory / f"artifact_{'b' * 32}"
    orphan.write_bytes(b"published before SQLite rollback")
    ArtifactStore(store.directory, connection)
    assert not partial.exists()
    assert not orphan.exists()
    assert unrelated.read_bytes() == b"unrelated"
    assert store.read("owner", identity["id"], 0, 4)["data"] == b"keep"
    connection.close()


def test_inline_selection_preserves_small_text() -> None:
    assert not needs_artifact(b"small\ntext")
    assert needs_artifact(b"\xff")
    assert needs_artifact(b"a\0b")
    assert needs_artifact(b"x" * 65_537)

def test_rollback_publication_is_cleaned_on_restart(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    (project / "large").write_bytes(b"x" * 100_000)
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(project), "rollback")
    store.grant_capability(session["id"], str(project), "read", "workspace.read")
    store._connection.execute(
        """CREATE TRIGGER fail_artifact_event BEFORE INSERT ON events
        WHEN NEW.type = 'tool.succeeded' BEGIN
        SELECT RAISE(ABORT, 'fixture rollback'); END"""
    )
    with pytest.raises(sqlite3.IntegrityError, match="fixture rollback"):
        store.execute_read(session["id"], "rollback", {"path": "large"}, "rollback")
    assert store._connection.execute("SELECT COUNT(*) FROM artifacts").fetchone()[0] == 0
    assert store._connection.execute(
        "SELECT COUNT(*) FROM idempotency WHERE idempotency_key = 'rollback'"
    ).fetchone()[0] == 0
    store.close()
    assert len(list((tmp_path / "host.sqlite.artifacts").iterdir())) == 1
    reopened = HostStore(tmp_path / "host.sqlite")
    assert list((tmp_path / "host.sqlite.artifacts").iterdir()) == []
    reopened.close()


def test_read_artifact_is_durable_idempotent_and_session_owned(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    data = b"large Read\n" * 20_000
    source = project / "large.txt"
    source.write_bytes(data)
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(project), "owner")
    store.grant_capability(session["id"], str(project), "read", "workspace.read")
    original = store.execute_read(session["id"], "large", {"path": "large.txt"}, "large")
    assert original["artifact"]["size"] == len(data)
    assert len(str(original).encode()) < 4096
    identity = original["artifact"]["id"]
    foreign = store.create_session(str(project), "foreign")
    with pytest.raises(PermissionError):
        store.read_artifact(foreign["id"], identity, 0, 5)
    source.write_bytes(b"changed source")
    assert store.execute_read(session["id"], "large", {"path": "large.txt"}, "large") == original
    store.close()
    store = HostStore(tmp_path / "host.sqlite")
    assert store.read_artifact(session["id"], identity, 6, 33)["data"] == data[6:39]
    assert store.execute_read(session["id"], "large", {"path": "large.txt"}, "large") == original
    store.close()


def test_artifact_files_are_isolated_between_host_databases(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    (project / "large.txt").write_bytes(b"x" * 100_000)
    first = HostStore(tmp_path / "first.sqlite")
    session = first.create_session(str(project), "first")
    first.grant_capability(session["id"], str(project), "read", "workspace.read")
    result = first.execute_read(session["id"], "large", {"path": "large.txt"}, "large")
    artifact_path = tmp_path / "first.sqlite.artifacts" / result["artifact"]["id"]
    assert artifact_path.exists()
    first.close()

    second = HostStore(tmp_path / "second.sqlite")
    second.close()
    assert artifact_path.exists()
    first = HostStore(tmp_path / "first.sqlite")
    try:
        restored = first.read_artifact(session["id"], result["artifact"]["id"], 0, 7)
        assert restored["data"] == b"x" * 7
    finally:
        first.close()


def test_legacy_shared_artifact_is_readable_and_never_swept_by_another_database(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    (project / "large.txt").write_bytes(b"legacy" * 20_000)
    database = tmp_path / "legacy.sqlite"
    legacy = HostStore(database)
    session = legacy.create_session(str(project), "legacy")
    legacy.grant_capability(session["id"], str(project), "read", "workspace.read")
    identity = legacy.execute_read(session["id"], "large", {"path": "large.txt"}, "large")["artifact"]
    legacy.close()

    legacy_path = tmp_path / "artifacts" / identity["id"]
    legacy_path.parent.mkdir(mode=0o700, exist_ok=True)
    (tmp_path / "legacy.sqlite.artifacts" / identity["id"]).replace(legacy_path)
    unrelated = legacy_path.parent / "unrelated.txt"
    unrelated.write_text("keep", encoding="utf-8")
    assert legacy_path.exists()
    unrelated = HostStore(tmp_path / "unrelated.sqlite")
    unrelated.close()
    assert legacy_path.exists()
    assert (legacy_path.parent / "unrelated.txt").read_text(encoding="utf-8") == "keep"

    restored = HostStore(database)
    try:
        result = restored.read_artifact(session["id"], identity["id"], 0, 6)
        assert result["data"] == b"legacy"
    finally:
        restored.close()


def test_binary_read_and_max_bytes_keep_rpc_payload_bounded(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    (project / "binary").write_bytes(b"\x00\xff" * 600_000)
    (project / "small").write_bytes(b"small")
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(project), "bounded")
    store.grant_capability(session["id"], str(project), "read", "workspace.read")
    result = store.execute_read(session["id"], "binary", {"path": "binary"}, "binary")
    assert result["truncated"]
    assert result["artifact"]["size"] == MAX_ARTIFACT_BYTES
    assert result["artifact"]["mediaType"] == "application/octet-stream"
    assert "artifact" not in store.execute_read(session["id"], "small", {"path": "small"}, "small")
    assert not list(project.glob("artifact_*"))
    store.close()


def test_version_five_database_preserves_transcript_and_gets_artifacts(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(project), "existing")
    turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
    store.commit_turn_result({
        "sessionId": session["id"], "turnId": turn["id"],
        "runtimeGeneration": 1, "owner": "electron-main", "leaseToken": turn["lease_token"],
        "status": "completed", "messages": [
            {"id": "existing-user", "role": "user", "content": "preserved prompt"},
            {"id": "existing-assistant", "role": "assistant", "content": "preserved answer"},
        ],
    })
    store.close()
    with sqlite3.connect(tmp_path / "host.sqlite") as connection:
        connection.execute("DROP TABLE artifacts")
        connection.execute("PRAGMA user_version = 5")
    reopened = HostStore(tmp_path / "host.sqlite")
    assert reopened.get_session(session["id"])["title"] == "existing"
    assert [item["content"] for item in reopened.snapshot(session["id"], 0)["messages"]] == [
        "preserved prompt", "preserved answer",
    ]
    assert reopened._connection.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION
    reopened.close()
