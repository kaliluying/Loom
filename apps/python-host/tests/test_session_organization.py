import asyncio
import json
import sqlite3
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from tempfile import TemporaryDirectory

import grpc
import pytest

from agent_host.v1 import host_pb2 as pb
from agent_host.v1 import host_pb2_grpc
from pi_host.server import serve
from pi_host.store import HostStore

TOKEN = "1" * 64
AUTH = (("x-pi-host-token", TOKEN),)


@asynccontextmanager
async def running_host(root: Path):
    socket = str(root / "host.sock")
    task = asyncio.create_task(serve(socket, str(root / "host.sqlite"), TOKEN))
    channel = grpc.aio.insecure_channel(f"unix://{socket}")
    try:
        await asyncio.wait_for(channel.channel_ready(), 3)
        yield host_pb2_grpc.HostControlStub(channel)
    finally:
        await channel.close()
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task


def test_configure_session_rejects_corrupt_meta(tmp_path: Path) -> None:
    store = HostStore(tmp_path / "host.sqlite")
    root = tmp_path / "repo"
    root.mkdir()
    session = store.create_session(str(root), "Original")
    sid = session["id"]
    with sqlite3.connect(tmp_path / "host.sqlite") as connection:
        connection.execute(
            "INSERT OR REPLACE INTO kv (ns, key, value_json, updated_at) VALUES ('session_meta', ?, 'not-json', 1)",
            (sid,),
        )
    with pytest.raises(ValueError, match="corrupt"):
        store.configure_session(sid, {"providerId": "other"})
    with sqlite3.connect(tmp_path / "host.sqlite") as connection:
        stored = connection.execute(
            "SELECT value_json FROM kv WHERE ns = 'session_meta' AND key = ?", (sid,)
        ).fetchone()[0]
    assert stored == "not-json"


def test_session_rename_lifecycle(tmp_path: Path) -> None:
    store = HostStore(tmp_path / "host.sqlite")
    root = tmp_path / "repo"
    root.mkdir()
    session = store.create_session(str(root), "Original Title")
    sid = session["id"]

    with pytest.raises(ValueError, match="empty"):
        store.rename_session(sid, "   ")
    with pytest.raises(ValueError, match="256"):
        store.rename_session(sid, "a" * 257)
    with pytest.raises(KeyError):
        store.rename_session("nonexistent-id", "New Title")

    renamed = store.rename_session(sid, "Updated Title", idempotency_key="rename-1")
    assert renamed["title"] == "Updated Title"
    assert renamed["updated_at_ms"] >= session["updated_at_ms"]

    replay = store.rename_session(sid, "Updated Title", idempotency_key="rename-1")
    assert replay["title"] == "Updated Title"

    with pytest.raises(RuntimeError, match="IDEMPOTENCY_CONFLICT"):
        store.rename_session(sid, "Conflicting Title", idempotency_key="rename-1")


def test_session_archive_and_restore(tmp_path: Path) -> None:
    store = HostStore(tmp_path / "host.sqlite")
    root = tmp_path / "repo"
    root.mkdir()
    session = store.create_session(str(root), "Session 1")
    sid = session["id"]

    archived = store.archive_session(sid)
    assert archived["status"] == "archived"

    active_only = store.list_sessions(include_archived=False)
    assert sid not in [s["id"] for s in active_only]

    all_sessions = store.list_sessions(include_archived=True)
    assert sid in [s["id"] for s in all_sessions]

    restored = store.restore_session(sid)
    assert restored["status"] == "active"
    active_again = store.list_sessions(include_archived=False)
    assert sid in [s["id"] for s in active_again]


def test_session_delete_modes_and_guard(tmp_path: Path) -> None:
    store = HostStore(tmp_path / "host.sqlite")
    root = tmp_path / "repo"
    root.mkdir()
    session = store.create_session(str(root), "To Delete")
    sid = session["id"]

    store.grant_capability(sid, str(root), "read", "workspace.read", idempotency_key="grant-1")
    turn = store.enqueue_turn(sid, runtime_generation=1, owner="agent-1")
    tid = turn["id"]

    with pytest.raises(ValueError):
        store.delete_session(sid, mode="invalid_mode")

    soft_del = store.delete_session(sid, mode="trash")
    assert soft_del["ok"] is True
    assert soft_del["mode"] == "trash"

    with pytest.raises(KeyError):
        store.get_session(sid)

    row = store.get_session(sid, include_deleted=True)
    assert row["status"] == "soft_deleted"
    assert row["deleted_at_ms"] is not None

    listed = store.list_sessions(include_deleted=False)
    assert sid not in [s["id"] for s in listed]
    listed_all = store.list_sessions(include_deleted=True)
    assert sid in [s["id"] for s in listed_all]

    queued_turn = store.get_turn(tid)
    assert queued_turn["status"] == "cancelled"

    restored = store.restore_session(sid)
    assert restored["status"] == "active"
    assert restored["deleted_at_ms"] is None

    perm_del = store.delete_session(sid, mode="permanent")
    assert perm_del["ok"] is True
    assert perm_del["mode"] == "permanent"

    with pytest.raises(KeyError):
        store.get_session(sid, include_deleted=True)


def test_session_delete_rejects_active_turn(tmp_path: Path) -> None:
    store = HostStore(tmp_path / "host.sqlite")
    root = tmp_path / "repo"
    root.mkdir()
    session = store.create_session(str(root), "Active Turn Session")
    sid = session["id"]

    store.begin_turn(sid, runtime_generation=1, owner="agent-1")

    with pytest.raises(RuntimeError, match="Cannot delete session with active turn"):
        store.delete_session(sid, mode="trash")

    with pytest.raises(RuntimeError, match="Cannot delete session with active turn"):
        store.delete_session(sid, mode="permanent")


def test_permanent_delete_removes_tasks_before_artifacts(tmp_path: Path) -> None:
    store = HostStore(tmp_path / "host.sqlite")
    root = tmp_path / "repo"
    root.mkdir()
    session = store.create_session(str(root), "Session with task")
    sid = session["id"]
    admission = store.begin_turn(sid, runtime_generation=1, owner="agent-1")
    turn_id = admission["id"]
    store.begin_task(
        turn_id,
        sid,
        "task-1",
        "call-1",
        1,
        "agent-1",
        admission["lease_token"],
    )
    with store._connection:
        store._connection.execute(
            "UPDATE tasks SET status = 'completed' WHERE id = 'task-1'"
        )
        store._connection.execute(
            "UPDATE turns SET status = 'completed' WHERE id = ?", (turn_id,)
        )
        artifact = store._artifacts.put(sid, "call-1", b"artifact payload")
    artifact_path = store._artifacts.directory / artifact["id"]
    assert artifact_path.exists()

    assert store.delete_session(sid, mode="permanent")["ok"] is True

    assert not artifact_path.exists()
    assert store._connection.execute(
        "SELECT COUNT(*) FROM tasks WHERE session_id = ?", (sid,)
    ).fetchone()[0] == 0
    with pytest.raises(KeyError):
        store.get_session(sid, include_deleted=True)


def test_failed_permanent_delete_keeps_artifacts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = HostStore(tmp_path / "host.sqlite")
    root = tmp_path / "repo"
    root.mkdir()
    sid = store.create_session(str(root), "Session with artifact")["id"]
    with store._connection:
        artifact = store._artifacts.put(sid, "call-1", b"artifact payload")
    artifact_path = store._artifacts.directory / artifact["id"]
    assert artifact_path.exists()

    def fail_event(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("event append failed")

    monkeypatch.setattr(store, "_append_event", fail_event)
    with pytest.raises(RuntimeError, match="event append failed"):
        store.delete_session(sid, mode="permanent")

    assert artifact_path.exists()
    assert store.get_session(sid, include_deleted=True)["id"] == sid
    assert store._connection.execute(
        "SELECT COUNT(*) FROM artifacts WHERE session_id = ?", (sid,)
    ).fetchone()[0] == 1


def test_move_session_project(tmp_path: Path) -> None:
    store = HostStore(tmp_path / "host.sqlite")
    root1 = tmp_path / "repo1"
    root1.mkdir()
    root2 = tmp_path / "repo2"
    root2.mkdir()

    session = store.create_session(str(root1), "Moveable Session")
    sid = session["id"]
    store.grant_capability(sid, str(root1), "read", "workspace.read", idempotency_key="grant-1")

    with pytest.raises(ValueError, match="not a directory"):
        store.move_session_project(sid, str(tmp_path / "nonexistent"))

    moved = store.move_session_project(sid, str(root2), idempotency_key="move-1")
    assert moved["project_root"] == str(root2.resolve())

    grants = store._connection.execute(
        "SELECT * FROM capability_grants WHERE session_id = ?", (sid,)
    ).fetchall()
    assert all(g["revoked"] == 1 for g in grants)

    replay = store.move_session_project(sid, str(root2), idempotency_key="move-1")
    assert replay["project_root"] == str(root2.resolve())


def test_search_sessions_metadata_and_messages(tmp_path: Path) -> None:
    store = HostStore(tmp_path / "host.sqlite")
    repo = tmp_path / "my_project"
    repo.mkdir()

    s1 = store.create_session(str(repo), "Authentication Service Refactor")
    s2 = store.create_session(str(repo), "Payment Gateway Implementation")

    turn = store.begin_turn(s2["id"], runtime_generation=1, owner="owner-1")
    store.commit_turn_result({
        "turnId": turn["id"],
        "sessionId": turn["session_id"],
        "runtimeGeneration": turn["runtime_generation"],
        "owner": turn["owner"],
        "leaseToken": turn["lease_token"],
        "status": "completed",
        "messages": [
            {"id": "msg-1", "role": "user", "content": "How do we handle stripe webhooks?"},
            {"id": "msg-2", "role": "assistant", "content": "We can verify signatures using the webhook secret key."},
        ],
    })

    empty = store.search_sessions("")
    assert empty == {"hits": [], "nextOffset": None}

    title_hits = store.search_sessions("authentication")
    assert len(title_hits["hits"]) == 1
    assert title_hits["hits"][0]["session"]["id"] == s1["id"]
    assert title_hits["hits"][0]["metadataMatch"] is True

    content_hits = store.search_sessions("webhook secret")
    assert len(content_hits["hits"]) == 1
    assert content_hits["hits"][0]["session"]["id"] == s2["id"]
    assert len(content_hits["hits"][0]["matches"]) == 1
    assert "webhook secret" in content_hits["hits"][0]["matches"][0]["snippet"]

    store.delete_session(s1["id"], mode="trash")
    after_del = store.search_sessions("authentication")
    assert len(after_del["hits"]) == 0


def test_grpc_session_organization() -> None:
    async def run(root: Path):
        repo1 = root / "project1"
        repo1.mkdir()
        repo2 = root / "project2"
        repo2.mkdir()

        async with running_host(root) as client:
            create_req = pb.CreateSessionRequest(project_root=str(repo1), title="Alpha Project")
            session = await client.CreateSession(create_req, metadata=AUTH)
            sid = session.id
            assert session.title == "Alpha Project"

            rename_req = pb.RenameSessionRequest(session_id=sid, title="Beta Project", idempotency_key="r1")
            renamed = await client.RenameSession(rename_req, metadata=AUTH)
            assert renamed.title == "Beta Project"

            archive_req = pb.ArchiveSessionRequest(session_id=sid)
            archived = await client.ArchiveSession(archive_req, metadata=AUTH)
            assert archived.status == "archived"

            active_list = await client.ListSessions(pb.ListSessionsRequest(include_archived=False), metadata=AUTH)
            assert sid not in [s.id for s in active_list.sessions]

            restore_req = pb.RestoreSessionRequest(session_id=sid)
            restored = await client.RestoreSession(restore_req, metadata=AUTH)
            assert restored.status == "active"

            move_req = pb.MoveSessionProjectRequest(session_id=sid, project_root=str(repo2))
            moved = await client.MoveSessionProject(move_req, metadata=AUTH)
            assert moved.project_root == str(repo2.resolve())

            search_req = pb.SearchSessionsRequest(query="Beta")
            search_res = await client.SearchSessions(search_req, metadata=AUTH)
            assert len(search_res.hits) == 1
            assert search_res.hits[0].session.id == sid

            del_req = pb.DeleteSessionRequest(session_id=sid, mode="trash")
            del_res = await client.DeleteSession(del_req, metadata=AUTH)
            assert del_res.ok is True
            assert del_res.mode == "trash"

            empty_search = await client.SearchSessions(pb.SearchSessionsRequest(query="Beta"), metadata=AUTH)
            assert len(empty_search.hits) == 0

    with TemporaryDirectory(prefix="ph-session-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))
