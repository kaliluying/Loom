from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager, suppress
import http.server
import io
import json
import sqlite3
import tempfile
import threading
import zipfile
from pathlib import Path

import grpc
import pytest

from agent_host.v1 import host_pb2 as pb
from agent_host.v1 import host_pb2_grpc
from pi_host import plugins as plugins_mod
from pi_host import tool_execution as tool_exec_mod
from pi_host.network_policy import is_cloud_metadata_host
from pi_host.plugins import PluginStore, PluginStoreError, _package_url_allowed
from pi_host.server import serve
from pi_host.store import SCHEMA_VERSION, HostStore
from pi_host.workspace_search import MAX_RESULT_BYTES, _result_size, search


TOKEN = "3" * 64
AUTH = (("x-pi-host-token", TOKEN),)


@asynccontextmanager
async def _running_host(root: Path):
    socket = str(root / "host.sock")
    task = asyncio.create_task(serve(socket, str(root / "host.sqlite"), TOKEN))
    channel = grpc.aio.insecure_channel(f"unix://{socket}")
    try:
        await asyncio.wait_for(channel.channel_ready(), 3)
        yield host_pb2_grpc.HostControlStub(channel), socket
    finally:
        await channel.close()
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task


def _plan_details(connection: sqlite3.Connection, sql: str, params: tuple = ()) -> list[str]:
    return [
        str(row["detail"])
        for row in connection.execute(f"EXPLAIN QUERY PLAN {sql}", params).fetchall()
    ]


def test_schema_v21_upgrade_backfills_message_id_and_uses_indexes(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    db_path = tmp_path / "host.sqlite"
    store = HostStore(db_path)
    session = store.create_session(str(project), "Indexed")
    turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
    store.append_message(
        session["id"],
        {"id": "msg-v20", "role": "user", "content": "hello index"},
        turn["id"],
    )
    store.grant_capability(session["id"], str(project), "read", "workspace.read")
    store.close()

    with sqlite3.connect(db_path) as conn:
        conn.execute("DROP INDEX IF EXISTS idx_turn_messages_turn_msg_id")
        conn.execute("DROP INDEX IF EXISTS idx_turn_messages_msg_id")
        conn.execute("ALTER TABLE turn_messages DROP COLUMN message_id")
        conn.execute("PRAGMA user_version = 20")
        conn.commit()

    upgraded = HostStore(db_path)
    try:
        assert (
            upgraded._connection.execute("PRAGMA user_version").fetchone()[0]
            == SCHEMA_VERSION
        )
        row = upgraded._connection.execute(
            "SELECT message_id FROM turn_messages WHERE turn_id = ?",
            (turn["id"],),
        ).fetchone()
        assert row["message_id"] == "msg-v20"

        transcript_plan = _plan_details(
            upgraded._connection,
            "SELECT turn_messages.* FROM turn_messages "
            "JOIN turns ON turns.id = turn_messages.turn_id "
            "WHERE turns.session_id = ? "
            "ORDER BY turns.created_at_ms, turns.rowid, turn_messages.sequence",
            (session["id"],),
        )
        assert any("idx_turns_session_created" in line for line in transcript_plan)

        events_plan = _plan_details(
            upgraded._connection,
            "SELECT * FROM events WHERE session_id = ? AND revision > ? ORDER BY revision ASC LIMIT 128",
            (session["id"], 0),
        )
        assert any("idx_events_session_rev" in line for line in events_plan)

        grants_plan = _plan_details(
            upgraded._connection,
            "SELECT 1 FROM capability_grants WHERE session_id = ? AND capability = ? AND capability_class = ? AND revoked = 0 LIMIT 1",
            (session["id"], "read", "workspace.read"),
        )
        assert any("idx_capability_grants_session" in line for line in grants_plan)

        msg_row_plan = _plan_details(
            upgraded._connection,
            "SELECT tm.* FROM turn_messages tm JOIN turns t ON t.id = tm.turn_id "
            "WHERE t.session_id = ? AND tm.message_id = ? LIMIT 1",
            (session["id"], "msg-v20"),
        )
        assert any("idx_turn_messages_msg_id" in line or "idx_turn_messages_turn_msg_id" in line for line in msg_row_plan)
    finally:
        upgraded.close()


def test_execute_read_rejects_protected_host_paths(tmp_path: Path) -> None:
    store = HostStore(tmp_path / "host.sqlite")
    try:
        store.secrets.set("test:secret", "super-secret", durable=True)
        session = store.create_session(str(tmp_path), "Read Guard")
        turn = store.begin_turn(session["id"], runtime_generation=1, owner="agent-runtime")
        store.grant_capability(session["id"], str(tmp_path), "read", "workspace.read")

        for rel in ("host.sqlite", "secrets/.machine-key"):
            with pytest.raises(PermissionError, match="protected"):
                store.execute_read(
                    session["id"],
                    f"call-{rel}",
                    {"path": rel},
                    f"idem-{rel}",
                    turn_id=turn["id"],
                    runtime_generation=1,
                    owner="agent-runtime",
                    lease_token=turn["lease_token"],
                    principal="agent-runtime",
                )
    finally:
        store.close()


def test_plugin_store_blocks_remote_file_urls_zip_bombs_and_oversized_file_catalogs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert _package_url_allowed("file:///tmp/demo.zip", "https://plugins.aiuo.net/catalog.json") is False
    assert _package_url_allowed("file:///tmp/demo.zip", "file:///tmp/catalog.json") is True

    store = PluginStore(tmp_path / "data")
    big_catalog = tmp_path / "catalog.json"
    big_catalog.write_bytes(b"{}" * 32)
    with pytest.raises(PluginStoreError, match="exceeds size limit"):
        store._request(big_catalog.as_uri(), limit=10)

    monkeypatch.setattr(plugins_mod, "MAX_PACKAGE_BYTES", 100)
    archive_path = tmp_path / "bomb.piplug"
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("manifest.json", json.dumps({"id": "a.b", "name": "B", "version": "1.0.0", "main": "index.js"}))
        zf.writestr("payload.txt", "A" * 512)
    raw = bytearray(buf.getvalue())
    # Spoof payload.txt's uncompressed size in both local file header and central directory.
    target = b"payload.txt"
    lfh_name_pos = raw.index(target)
    raw[lfh_name_pos - 8 : lfh_name_pos - 4] = (1).to_bytes(4, "little")
    cd_name_pos = raw.rindex(target)
    raw[cd_name_pos - 22 : cd_name_pos - 18] = (1).to_bytes(4, "little")
    archive_path.write_bytes(bytes(raw))
    with zipfile.ZipFile(archive_path) as check_zf:
        info = check_zf.getinfo("payload.txt")
        assert info.file_size == 1
    with pytest.raises(PluginStoreError, match="exceeds 50MB limit"):
        store._extract(archive_path, tmp_path / "extract", expected=None)


def test_network_request_truncates_strips_headers_and_blocks_encoded_metadata_hosts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert is_cloud_metadata_host("169.254.169.254") is True
    assert is_cloud_metadata_host("metadata.google.internal.") is True
    assert is_cloud_metadata_host("2852039166") is True
    assert is_cloud_metadata_host("0xa9fea9fe") is True
    assert is_cloud_metadata_host("[::ffff:169.254.169.254]") is True
    assert is_cloud_metadata_host("127.0.0.1") is False

    monkeypatch.setattr(tool_exec_mod, "MAX_NETWORK_RESPONSE_BYTES", 16)

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, _format, *_args):
            pass

        def do_GET(self):
            if self.path == "/big":
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"0123456789abcdefghijklmnopqrstuvwxyz")
            elif self.path == "/redir":
                self.send_response(302)
                self.send_header("Location", f"http://127.0.0.1:{self.server.other_port}/echo")
                self.end_headers()
            else:
                self.send_response(200)
                self.end_headers()
                payload = {
                    "auth": self.headers.get("Authorization"),
                    "cookie": self.headers.get("Cookie"),
                    "proxy": self.headers.get("Proxy-Authorization"),
                }
                self.wfile.write(json.dumps(payload).encode("utf-8"))

    s1 = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    s2 = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    s1.other_port = s2.server_port
    s2.other_port = s1.server_port
    t1 = threading.Thread(target=s1.serve_forever, daemon=True)
    t2 = threading.Thread(target=s2.serve_forever, daemon=True)
    t1.start()
    t2.start()

    store = HostStore(tmp_path / "host.sqlite")
    try:
        project = tmp_path / "project"
        project.mkdir()
        session = store.create_session(str(project), "Net")
        store.grant_capability(session["id"], str(project), "network.outbound", "network.outbound")

        big = store.execute_network_request(
            session["id"],
            f"http://127.0.0.1:{s1.server_port}/big",
            allowed_destinations=[f"127.0.0.1:{s1.server_port}"],
        )
        assert big["truncated"] is True
        assert big["body"] == "0123456789abcdef"

        monkeypatch.setattr(tool_exec_mod, "MAX_NETWORK_RESPONSE_BYTES", 4096)
        redir = store.execute_network_request(
            session["id"],
            f"http://127.0.0.1:{s1.server_port}/redir",
            headers={
                "authorization": "Bearer topsecret",
                "Cookie": "sid=abc",
                "Proxy-Authorization": "Basic xyz",
            },
            allowed_destinations=[f"127.0.0.1:{s1.server_port}", f"127.0.0.1:{s2.server_port}"],
        )
        echoed = json.loads(redir["body"])
        assert echoed == {"auth": None, "cookie": None, "proxy": None}
    finally:
        store.close()
        s1.shutdown()
        s2.shutdown()
        t1.join(timeout=2)
        t2.join(timeout=2)
        s1.server_close()
        s2.server_close()


def test_temporary_sessions_reject_browser_file_and_plan_workspace(tmp_path: Path) -> None:
    store = HostStore(tmp_path / "host.sqlite")
    try:
        session = store.create_session("", "Temp")
        store.grant_capability(session["id"], "", "browser.open", "browser.open")
        with pytest.raises(PermissionError, match="temporary session has no project workspace"):
            store.admit_browser_action(session["id"], "navigate", url="file:///etc/hosts")
        with pytest.raises(PermissionError, match="temporary session has no project workspace"):
            store.admit_browser_action(session["id"], "navigate", path="index.html")

        turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
        with pytest.raises(ValueError, match="PLAN_WORKSPACE_REQUIRED"):
            store.enter_plan_mode(session["id"], turn["id"], "enter-1", "plan")
    finally:
        store.close()


def test_queue_reorder_survives_position_gaps_after_remove(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    store = HostStore(tmp_path / "host.sqlite")
    try:
        session = store.create_session(str(project), "Queue")
        first = store.queue_push({"sessionId": session["id"], "content": "one"})
        second = store.queue_push({"sessionId": session["id"], "content": "two"})
        third = store.queue_push({"sessionId": session["id"], "content": "three"})
        assert store.queue_remove(second["id"]) is True
        assert store.queue_reorder(third["id"], "up") is True
        ordered = [entry["id"] for entry in store.queue_list(session["id"])]
        assert ordered == [third["id"], first["id"]]
    finally:
        store.close()


def test_subscribe_events_wakes_immediately_without_polling_delay() -> None:
    async def run() -> None:
        with tempfile.TemporaryDirectory(dir="/tmp") as tmp_dir:
            root = Path(tmp_dir)
            project = root / "project"
            project.mkdir()
            async with _running_host(root) as (client, _):
                created = await client.CreateSession(
                    pb.CreateSessionRequest(project_root=str(project), title="Events"),
                    metadata=AUTH,
                )
                stream = client.SubscribeEvents(
                    pb.SubscribeEventsRequest(session_id=created.id, after_revision=1),
                    metadata=AUTH,
                    timeout=3,
                )
                await stream.initial_metadata()

                async def emit_later() -> None:
                    await asyncio.sleep(0.05)
                    await client.RenameSession(
                        pb.RenameSessionRequest(session_id=created.id, title="Renamed"),
                        metadata=AUTH,
                    )

                emitter = asyncio.create_task(emit_later())
                event = await asyncio.wait_for(stream.read(), timeout=0.6)
                assert event.type == "session.renamed"
                await emitter
                stream.cancel()

    asyncio.run(run())


def test_workspace_search_glob_and_grep_respect_max_result_bytes(tmp_path: Path) -> None:
    project = tmp_path / "project"
    nested = project / ("dir_" + "x" * 160) / ("sub_" + "y" * 160)
    nested.mkdir(parents=True)
    for idx in range(300):
        (nested / f"match_file_{idx:04d}_{'z' * 160}.txt").write_text(
            f"needle line in file {idx} " + ("z" * 600) + "\n",
            encoding="utf-8",
        )

    glob_res = search(str(project), "Glob", {"pattern": "*.txt", "limit": 1000}, lambda: False)
    assert glob_res["truncated"] is True
    assert _result_size(glob_res) <= MAX_RESULT_BYTES

    grep_res = search(
        str(project),
        "Grep",
        {"pattern": "needle", "headLimit": 1000, "outputMode": "content"},
        lambda: False,
    )
    assert grep_res["truncated"] is True
    assert _result_size(grep_res) <= MAX_RESULT_BYTES

    files_res = search(
        str(project),
        "Grep",
        {"pattern": "needle", "headLimit": 1000, "outputMode": "filesWithMatches"},
        lambda: False,
    )
    assert files_res["truncated"] is True
    assert _result_size(files_res) <= MAX_RESULT_BYTES
