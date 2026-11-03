import asyncio
import os
import sqlite3
import uuid
from pathlib import Path
from tempfile import TemporaryDirectory

import grpc
import pytest

from agent_host.v1 import host_pb2 as pb
from agent_host.v1 import host_pb2_grpc
from pi_host.server import HostControlServicer
from pi_host.store import HostStore


@pytest.fixture
def workspace(tmp_path):
    project = tmp_path / "project"
    project.mkdir()
    (project / "readme").write_text("hello host", encoding="utf-8")
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(project), "test")
    store.grant_capability(session["id"], str(project), "read", "workspace.read")
    try:
        yield store, session["id"], project
    finally:
        store.close()


def test_read_rejects_parent_directory_replaced_with_symlink(workspace, monkeypatch, tmp_path):
    store, session_id, project = workspace
    folder = project / "folder"
    folder.mkdir()
    (folder / "file").write_text("allowed")
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "file").write_text("secret")
    original = Path.resolve
    swapped = False

    def resolve_then_swap(path, *args, **kwargs):
        nonlocal swapped
        resolved = original(path, *args, **kwargs)
        if path == folder / "file" and not swapped:
            folder.rename(project / "moved")
            folder.symlink_to(outside, target_is_directory=True)
            swapped = True
        return resolved

    monkeypatch.setattr(Path, "resolve", resolve_then_swap)
    with pytest.raises((PermissionError, OSError)):
        store.execute_read(session_id, "call", {"path": "folder/file"}, "key")


def test_read_is_bounded_before_loading_file(workspace, monkeypatch):
    store, session_id, _ = workspace
    original = os.fdopen

    class BoundedFile:
        def __init__(self, fd, mode):
            self.file = original(fd, mode)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            self.file.close()

        def read(self, size=-1):
            assert 0 < size <= 6, "Read must bound I/O before truncating"
            return self.file.read(size)

        def fileno(self):
            return self.file.fileno()

    monkeypatch.setattr(os, "fdopen", BoundedFile)
    result = store.execute_read(session_id, "call", {"path": "readme", "maxBytes": 5}, "key")
    assert result["content"][0]["text"] == "hello"
    assert result["truncated"]


def test_tool_identity_is_part_of_idempotency(workspace):
    store, session_id, _ = workspace
    store.execute_read(session_id, "first", {"path": "readme"}, "key")
    with pytest.raises(RuntimeError, match="IDEMPOTENCY_CONFLICT"):
        store.execute_read(session_id, "different-call", {"path": "readme"}, "key")


def test_result_and_event_roll_back_together(workspace, tmp_path):
    store, session_id, _ = workspace
    before = store.snapshot(session_id, 0)["event_revision"]
    with sqlite3.connect(tmp_path / "host.sqlite") as connection:
        connection.execute(
            """CREATE TRIGGER reject_result BEFORE INSERT ON idempotency
               BEGIN SELECT RAISE(ABORT, 'injected failure'); END"""
        )
    with pytest.raises(sqlite3.IntegrityError):
        store.execute_read(session_id, "call", {"path": "readme"}, "key")
    assert store.snapshot(session_id, 0)["event_revision"] == before
    assert not any(row["type"] == "tool.succeeded" for row in store.events_after(session_id, 0))


@pytest.mark.parametrize("command", ["session", "grant"])
@pytest.mark.parametrize("failed_table", ["events", "idempotency"])
def test_command_state_event_and_retry_record_roll_back_together(
    tmp_path, monkeypatch, command, failed_table
):
    project = tmp_path / "project"
    project.mkdir()
    db = tmp_path / "host.sqlite"
    store = HostStore(db)
    session = store.create_session(str(project), "baseline")
    before = store.snapshot(session["id"], 0)["event_revision"]
    fixed_id = uuid.UUID(int=1)
    monkeypatch.setattr(uuid, "uuid4", lambda: fixed_id)

    def request(host):
        if command == "session":
            return host.create_session(str(project), "new", "retry")
        return host.grant_capability(
            session["id"], str(project), "read", "workspace.read", "retry"
        )

    try:
        with sqlite3.connect(db) as connection:
            connection.execute(
                f"""CREATE TRIGGER reject_commit BEFORE INSERT ON {failed_table}
                    BEGIN SELECT RAISE(ABORT, 'injected failure'); END"""
            )
        with pytest.raises(sqlite3.IntegrityError, match="injected failure"):
            request(store)
        assert store.snapshot(session["id"], 0)["event_revision"] == before
        if command == "session":
            with pytest.raises(KeyError):
                store.get_session(f"sess_{fixed_id.hex}")
        else:
            assert not store.has_capability(session["id"], "read", "workspace.read")
        with sqlite3.connect(db) as connection:
            connection.execute("DROP TRIGGER reject_commit")
    finally:
        store.close()

    restarted = HostStore(db)
    try:
        result = dict(request(restarted))
        assert dict(request(restarted)) == result
        owner = result["id"] if command == "session" else session["id"]
        events = restarted.events_after(owner, before)
        assert [event["type"] for event in events] == [
            "session.created" if command == "session" else "capability.granted"
        ]
    finally:
        restarted.close()


@pytest.mark.parametrize("max_bytes", [True, 0, -1, 1_048_577, "5"])
def test_invalid_read_limit_is_rejected(workspace, max_bytes):
    store, session_id, _ = workspace
    with pytest.raises(ValueError):
        store.execute_read(
            session_id, "call", {"path": "readme", "maxBytes": max_bytes}, "key"
        )


def test_grant_cannot_follow_another_session_or_project(workspace, tmp_path):
    store, session_id, project = workspace
    other = store.create_session(str(project), "other")
    with pytest.raises(PermissionError):
        store.execute_read(other["id"], "call", {"path": "readme"}, "key")
    with pytest.raises(PermissionError):
        store.grant_capability(session_id, str(tmp_path), "read", "workspace.read")


@pytest.mark.parametrize("path", ["", "\x00", "missing", "readme"])
def test_invalid_project_path_is_rejected(tmp_path, path):
    (tmp_path / "readme").write_text("file")
    store = HostStore(tmp_path / "host.sqlite")
    try:
        value = path if path in ("", "\x00") else str(tmp_path / path)
        if path == "":
            session = store.create_session(value, "temporary")
            assert session["project_root"] == ""
        else:
            with pytest.raises((ValueError, OSError)):
                store.create_session(value, "invalid")
    finally:
        store.close()


def test_event_subscription_uses_async_context(workspace):
    async def run(socket):
        store, session_id, _ = workspace
        server = grpc.aio.server()
        host_pb2_grpc.add_HostControlServicer_to_server(
            HostControlServicer(store, "0" * 64), server
        )
        address = f"unix://{socket}"
        server.add_insecure_port(address)
        await server.start()
        try:
            async with grpc.aio.insecure_channel(address) as channel:
                client = host_pb2_grpc.HostControlStub(channel)
                stream = client.SubscribeEvents(
                    pb.SubscribeEventsRequest(session_id=session_id),
                    metadata=(("x-pi-host-token", "0" * 64),),
                    timeout=2,
                )
                event = await stream.read()
                assert event.type == "session.created"
                stream.cancel()
        finally:
            await server.stop(0)

    with TemporaryDirectory(prefix="ph-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder) / "events.sock"))
