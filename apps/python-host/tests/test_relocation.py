import json
import shutil
import sqlite3
from pathlib import Path

import pytest

from pi_host.relocation import RelocationError, _decode_binary, relocate


def _copy_profile(source: Path, destination: Path) -> None:
    shutil.copytree(source, destination)


def test_relocates_metadata_database_capabilities_and_binary_mirror(tmp_path: Path) -> None:
    source = tmp_path / "old"
    destination = tmp_path / "new"
    source.mkdir()
    (source / "sessions").mkdir()
    (source / "sessions" / "chat.jsonl").write_bytes(b"retired transcript\n")
    (source / "secrets").mkdir()
    (source / "secrets" / "blob").write_bytes(b"retired secret")
    (source / "pi.sqlite").write_bytes(b"retired database")
    (source / "agent-capabilities").mkdir()
    (source / "plugins").mkdir()
    (source / "python-host").mkdir()
    attachment = source / "scratch" / "image.png"
    attachment.parent.mkdir()
    attachment.write_bytes(b"image")

    mirror_text = json.dumps({"details": {"path": str(attachment)}, "content": [{"type": "image", "data": "YWJjLw=="}]}, separators=(",", ":"))
    record = {
        "type": "message",
        "blocks": [{
            "result": {"details": {"path": str(attachment)}, "content": [{"type": "image", "data": None}]},
            "text": mirror_text,
        }],
        "binaryStorage": {
            "version": 1,
            "data": ["YWJjLw=="],
            "refs": [{"path": ["blocks", 0, "result", "content", 0, "data"], "image": 0}],
            "texts": [{"path": ["blocks", 0, "text"], "parts": [
                '{"details":{"path":"' + str(attachment) + '"},"content":[{"type":"image","data":',
                {"image": 0},
                '}]}'
            ]}],
        },
    }
    (source / "session-message-outbox.json").write_text(json.dumps([record]), encoding="utf-8")
    (source / "agent-capabilities" / "skills.json").write_text(json.dumps({
        "values": {json.dumps({"kind": "skills", "level": "project", "id": "lint", "project_path": str(source / "project")}, sort_keys=True, separators=(",", ":")): False}
    }), encoding="utf-8")
    (source / "plugins" / "registry.json").write_text(json.dumps([
        {"source": "installed", "path": str(source / "plugins" / "example")},
        {"source": "dev", "path": str(source / "dev")},
    ]), encoding="utf-8")
    connection = sqlite3.connect(source / "python-host" / "host.sqlite")
    connection.executescript("""
        CREATE TABLE project_groups (primary_path TEXT, detached_paths_json TEXT);
        CREATE TABLE project_group_roots (path TEXT);
        CREATE TABLE project_group_session_roots (path TEXT);
        CREATE TABLE mcp_servers (project_path TEXT);
    """)
    connection.execute(
        "INSERT INTO project_groups VALUES (?, ?)",
        (str(source / "project"), json.dumps([str(attachment)])),
    )
    connection.execute("INSERT INTO project_group_roots(path) VALUES (?)", (str(source / "project"),))
    connection.execute("INSERT INTO project_group_session_roots(path) VALUES (?)", (str(source / "project"),))
    connection.execute("INSERT INTO mcp_servers(project_path) VALUES (?)", (str(source / "project"),))
    connection.commit()
    connection.close()

    _copy_profile(source, destination)
    original_outbox = (source / "session-message-outbox.json").read_bytes()
    relocate(source, destination)

    moved_attachment = destination / "scratch" / "image.png"
    moved = json.loads((destination / "session-message-outbox.json").read_text(encoding="utf-8"))[0]
    assert moved["blocks"][0]["result"]["details"]["path"] == str(moved_attachment)
    assert moved["blocks"][0]["text"] is None
    assert str(destination / "scratch" / "image.png") in json.dumps(moved["binaryStorage"])
    assert moved["binaryStorage"]["data"] == ["YWJjLw=="]
    assert (source / "session-message-outbox.json").read_bytes() == original_outbox
    assert (destination / "sessions" / "chat.jsonl").read_bytes() == b"retired transcript\n"
    assert (destination / "secrets" / "blob").read_bytes() == b"retired secret"
    assert (destination / "pi.sqlite").read_bytes() == b"retired database"

    connection = sqlite3.connect(destination / "python-host" / "host.sqlite")
    assert connection.execute("SELECT primary_path FROM project_groups").fetchone()[0] == str(destination / "project")
    assert connection.execute("SELECT detached_paths_json FROM project_groups").fetchone()[0] == json.dumps([str(moved_attachment)])
    assert connection.execute("SELECT path FROM project_group_roots").fetchone()[0] == str(destination / "project")
    assert connection.execute("SELECT path FROM project_group_session_roots").fetchone()[0] == str(destination / "project")
    assert connection.execute("SELECT project_path FROM mcp_servers").fetchone()[0] == str(destination / "project")
    connection.close()
    capability = json.loads((destination / "agent-capabilities" / "skills.json").read_text(encoding="utf-8"))
    assert str(destination / "project") in next(iter(capability["values"]))
    registry = json.loads((destination / "plugins" / "registry.json").read_text(encoding="utf-8"))
    assert registry[0]["path"] == str(destination / "plugins" / "example")
    assert registry[1]["path"] == str(source / "dev")


def test_relocation_ignores_retired_rust_directories(tmp_path: Path) -> None:
    source = tmp_path / "old"
    destination = tmp_path / "new"
    source.mkdir()
    (destination / "sessions").mkdir(parents=True)
    (destination / "secrets").mkdir()
    retired = [
        destination / "sessions" / "chat.jsonl",
        destination / "secrets" / "blob",
        destination / "pi.sqlite",
    ]
    for index, path in enumerate(retired):
        path.write_bytes(f"retired-{index}".encode())

    relocate(source, destination)

    assert [path.read_bytes() for path in retired] == [
        b"retired-0",
        b"retired-1",
        b"retired-2",
    ]


def test_relocation_rejects_symlinked_metadata(tmp_path: Path) -> None:
    source = tmp_path / "old"
    destination = tmp_path / "new"
    external = tmp_path / "external.sqlite"
    source.mkdir()
    destination.mkdir()
    (destination / "python-host").mkdir()
    external.write_text("private", encoding="utf-8")
    (destination / "python-host" / "host.sqlite").symlink_to(external)

    with pytest.raises(RelocationError):
        relocate(source, destination)

    assert external.read_text(encoding="utf-8") == "private"


@pytest.mark.parametrize("fixture_name", ["binary-storage.json", "binary-storage-nested.json"])
def test_relocation_preserves_current_outbox_binary_storage_fixtures(tmp_path: Path, fixture_name: str) -> None:
    fixture_path = Path(__file__).resolve().parents[3] / "packages" / "host-runtime" / "src" / "fixtures" / fixture_name
    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
    source = tmp_path / "old"
    destination = tmp_path / "new"
    source.mkdir()
    destination.mkdir()
    outbox = destination / "session-message-outbox.json"
    outbox.write_text(json.dumps([fixture["encoded"]]), encoding="utf-8")

    relocate(source, destination)

    moved = json.loads(outbox.read_text(encoding="utf-8"))[0]
    decoded, _ = _decode_binary(moved)
    assert decoded == fixture["original"]
    assert moved["binaryStorage"]["data"] == ["A/B="]


def test_relocation_rewrites_python_host_database_paths(tmp_path: Path) -> None:
    source = tmp_path / "old"
    destination = tmp_path / "new"
    source.mkdir()
    (destination / "python-host").mkdir(parents=True)
    database = destination / "python-host" / "host.sqlite"
    connection = sqlite3.connect(database)
    connection.executescript("""
        CREATE TABLE sessions (project_root TEXT);
        CREATE TABLE capability_grants (project_root TEXT);
        CREATE TABLE project_groups (primary_path TEXT, detached_paths_json TEXT);
        CREATE TABLE project_group_roots (path TEXT);
        CREATE TABLE project_group_session_roots (path TEXT);
        CREATE TABLE project_group_settings (memory_json TEXT);
        CREATE TABLE workspace_snapshots (path TEXT);
        CREATE TABLE mcp_servers (project_path TEXT);
        CREATE TABLE worktrees (path TEXT);
        CREATE TABLE worktree_setup_commands (project_path TEXT);
        CREATE TABLE turn_queue (attachments_json TEXT);
        CREATE TABLE turn_messages (message_json TEXT);
        CREATE TABLE scheduled_tasks (config_json TEXT);
    """)
    old_project = str(source / "project")
    old_attachment = str(source / "attachments" / "image.png")
    connection.execute("INSERT INTO sessions VALUES (?)", (old_project,))
    connection.execute("INSERT INTO capability_grants VALUES (?)", (old_project,))
    connection.execute("INSERT INTO project_groups VALUES (?, ?)", (old_project, json.dumps([old_project])))
    connection.execute("INSERT INTO project_group_roots VALUES (?)", (old_project,))
    connection.execute("INSERT INTO project_group_session_roots VALUES (?)", (old_project,))
    connection.execute("INSERT INTO project_group_settings VALUES (?)", (json.dumps({"path": old_project}),))
    connection.execute("INSERT INTO workspace_snapshots VALUES (?)", (old_attachment,))
    connection.execute("INSERT INTO mcp_servers VALUES (?)", (old_project,))
    connection.execute("INSERT INTO worktrees VALUES (?)", (old_project,))
    connection.execute("INSERT INTO worktree_setup_commands VALUES (?)", (old_project,))
    connection.execute("INSERT INTO turn_queue VALUES (?)", (json.dumps({"attachmentsDir": old_attachment}),))
    connection.execute("INSERT INTO turn_messages VALUES (?)", (json.dumps({
        "id": "message",
        "content": f"Historical path: {old_attachment}",
        "attachments": [{"ref": old_attachment}],
    }),))
    connection.execute("INSERT INTO scheduled_tasks VALUES (?)", (json.dumps({"projectPath": old_project}),))
    connection.commit()
    connection.close()

    relocate(source, destination)

    connection = sqlite3.connect(database)
    new_project = str(destination / "project")
    new_attachment = str(destination / "attachments" / "image.png")
    assert connection.execute("SELECT project_root FROM sessions").fetchone()[0] == new_project
    assert connection.execute("SELECT project_root FROM capability_grants").fetchone()[0] == new_project
    assert connection.execute("SELECT primary_path FROM project_groups").fetchone()[0] == new_project
    assert connection.execute("SELECT path FROM project_group_roots").fetchone()[0] == new_project
    assert connection.execute("SELECT path FROM project_group_session_roots").fetchone()[0] == new_project
    assert json.loads(connection.execute("SELECT memory_json FROM project_group_settings").fetchone()[0])["path"] == new_project
    assert connection.execute("SELECT path FROM workspace_snapshots").fetchone()[0] == new_attachment
    assert connection.execute("SELECT project_path FROM mcp_servers").fetchone()[0] == new_project
    assert connection.execute("SELECT path FROM worktrees").fetchone()[0] == new_project
    assert connection.execute("SELECT project_path FROM worktree_setup_commands").fetchone()[0] == new_project
    assert json.loads(connection.execute("SELECT attachments_json FROM turn_queue").fetchone()[0])["attachmentsDir"] == new_attachment
    message = json.loads(connection.execute("SELECT message_json FROM turn_messages").fetchone()[0])
    assert message["attachments"][0]["ref"] == new_attachment
    assert message["content"] == f"Historical path: {old_attachment}"
    assert json.loads(connection.execute("SELECT config_json FROM scheduled_tasks").fetchone()[0])["projectPath"] == new_project
    connection.close()
