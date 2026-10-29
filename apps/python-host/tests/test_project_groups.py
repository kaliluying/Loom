import sqlite3
from pathlib import Path

import pytest

from pi_host.store import HostStore, SCHEMA_VERSION


def test_v1_database_migrates_existing_session_roots_to_stable_groups(tmp_path: Path) -> None:
    root = tmp_path / "existing"
    root.mkdir()
    db = tmp_path / "host.sqlite"
    with sqlite3.connect(db) as connection:
        connection.executescript(
            """
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY, project_root TEXT NOT NULL, title TEXT NOT NULL,
                status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
            );
            CREATE TABLE capability_grants (
                id TEXT PRIMARY KEY, session_id TEXT NOT NULL, project_root TEXT NOT NULL,
                capability TEXT NOT NULL, capability_class TEXT NOT NULL,
                revoked INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL
            );
            CREATE TABLE events (
                revision INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
                type TEXT NOT NULL, session_id TEXT NOT NULL, payload_json TEXT NOT NULL,
                terminal INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE idempotency (
                session_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
                request_hash TEXT NOT NULL, result_json TEXT NOT NULL,
                PRIMARY KEY (session_id, idempotency_key)
            );
            PRAGMA user_version = 1;
            """,
        )
        connection.execute(
            "INSERT INTO sessions VALUES ('sess-old', ?, 'old', 'active', 10, 20)",
            (str(root),),
        )

    store = HostStore(db)
    try:
        groups = store.list_project_groups()
        assert len(groups) == 1
        assert groups[0]["roots"][0]["path"] == str(root.resolve())
        identity = groups[0]["id"]
        assert store.get_project_group_memory(identity)["entries"] == []
        assert store.get_project_group_instructions(identity) == ""
    finally:
        store.close()

    with sqlite3.connect(db) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION

    restarted = HostStore(db)
    try:
        assert restarted.list_project_groups()[0]["id"] == identity
    finally:
        restarted.close()


def test_project_group_preserves_identity_order_primary_and_settings_across_restart(tmp_path: Path) -> None:
    primary = tmp_path / "primary"
    member = tmp_path / "member"
    primary.mkdir()
    member.mkdir()
    db = tmp_path / "host.sqlite"
    store = HostStore(db)
    group = store.create_project_group("Workspace", [str(primary), str(member)])
    group_id = group["id"]
    try:
        updated = store.update_project_group(
            group_id,
            "Workspace edited",
            [str(primary), str(member)],
            primary=str(member),
        )
        assert updated["id"] == group_id
        assert updated["primaryPath"] == str(member)
        assert [root["position"] for root in updated["roots"]] == [0, 1]
        assert [root["path"] for root in updated["roots"]] == [str(member), str(primary)]
        memory = store.set_project_group_memory(
            group_id, [{"id": "one", "title": "One", "content": "Remember this"}]
        )
        assert memory["content"] == "## One\n\nRemember this"
        assert store.set_project_group_instructions(group_id, "Use the project root.") == "Use the project root."
    finally:
        store.close()

    restarted = HostStore(db)
    try:
        reopened = restarted.project_group_for_path(str(primary))
        assert reopened is not None
        assert reopened["id"] == group_id
        assert restarted.get_project_group_memory(group_id)["entries"][0]["id"] == "one"
        assert restarted.get_project_group_instructions(group_id) == "Use the project root."
    finally:
        restarted.close()


def test_project_group_rejects_invalid_or_duplicate_roots_and_allows_missing_owned_root(tmp_path: Path) -> None:
    first = tmp_path / "first"
    second = tmp_path / "second"
    first.mkdir()
    second.mkdir()
    store = HostStore(tmp_path / "host.sqlite")
    try:
        group = store.create_project_group("First", [str(first)])
        with pytest.raises(ValueError, match="already belongs"):
            store.create_project_group("Duplicate", [str(first)])
        with pytest.raises(ValueError, match="not a directory"):
            store.update_project_group(group["id"], "First", [str(first), str(tmp_path / "missing")])

        first.rename(tmp_path / "moved")
        kept = store.update_project_group(group["id"], "Healed", [str(first)])
        assert kept["roots"][0]["path"] == str(first)
        assert kept["name"] == "Healed"
        with pytest.raises(ValueError, match="primary folder cannot|primary folder must"):
            store.update_project_group(group["id"], "Healed", [str(second)])
    finally:
        store.close()


def test_project_group_cannot_detach_root_used_by_session_and_read_stays_session_scoped(tmp_path: Path) -> None:
    first = tmp_path / "first"
    second = tmp_path / "second"
    first.mkdir()
    second.mkdir()
    (first / "allowed.txt").write_text("allowed", encoding="utf-8")
    (second / "private.txt").write_text("private", encoding="utf-8")
    store = HostStore(tmp_path / "host.sqlite")
    try:
        group = store.create_project_group("Scoped", [str(first), str(second)])
        session = store.create_session(str(second), "session")
        store.grant_capability(session["id"], str(second), "read", "workspace.read")
        with pytest.raises(PermissionError, match="still used"):
            store.update_project_group(group["id"], "Scoped", [str(first)])
        assert store.execute_read(session["id"], "allowed", {"path": "private.txt"}, "allowed")["status"] == "succeeded"
        with pytest.raises(PermissionError):
            store.execute_read(session["id"], "foreign", {"path": str(first / "allowed.txt")}, "foreign")
    finally:
        store.close()


def test_project_group_retains_detached_root_history_and_clears_it_when_readded(tmp_path: Path) -> None:
    primary = tmp_path / "primary"
    detached = tmp_path / "detached"
    primary.mkdir()
    detached.mkdir()
    store = HostStore(tmp_path / "host.sqlite")
    try:
        group = store.create_project_group("History", [str(primary), str(detached)])
        updated = store.update_project_group(group["id"], "History", [str(primary)])
        assert updated["detachedPaths"] == [str(detached.resolve())]

        restored = store.update_project_group(
            group["id"], "History", [str(primary), str(detached)]
        )
        assert restored["detachedPaths"] == []
    finally:
        store.close()


def test_import_project_groups_is_idempotent_and_protects_rust_session_roots(tmp_path: Path) -> None:
    primary = tmp_path / "primary"
    member = tmp_path / "member"
    primary.mkdir()
    member.mkdir()
    store = HostStore(tmp_path / "host.sqlite")
    payload = {
        "id": "group_stable",
        "name": "Imported",
        "primaryPath": str(primary),
        "roots": [
            {"path": str(primary), "name": "primary", "position": 0},
            {"path": str(member), "name": "member", "position": 1},
        ],
        "createdAt": 10,
        "updatedAt": 20,
        "pinned": True,
        "lastOpenedAt": 20,
        "detachedPaths": [],
        "memory": {"content": "Remember", "entries": [], "updatedAt": 20},
        "instructions": "Use both roots.",
    }
    try:
        first = store.import_project_groups("rust-project-groups-v1", [payload], [str(member)])
        assert first == {"imported": 1, "alreadyComplete": False}
        assert store.list_project_groups()[0]["id"] == "group_stable"
        assert store.get_project_group_instructions("group_stable") == "Use both roots."
        with pytest.raises(PermissionError, match="still used"):
            store.update_project_group("group_stable", "Imported", [str(primary)])
        assert store.import_project_groups("rust-project-groups-v1", [], []) == {
            "imported": 0,
            "alreadyComplete": True,
        }
    finally:
        store.close()


def test_import_project_groups_rejects_conflicting_existing_id(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    store = HostStore(tmp_path / "host.sqlite")
    try:
        existing = store.create_project_group("Existing", [str(root)])
        conflicting = {
            "id": existing["id"],
            "name": "Imported",
            "primaryPath": str(root),
            "roots": [{"path": str(root), "name": "root", "position": 0}],
            "createdAt": existing["createdAt"],
            "updatedAt": existing["updatedAt"],
            "pinned": False,
            "lastOpenedAt": existing["lastOpenedAt"],
            "detachedPaths": [],
            "memory": {"content": "", "entries": [], "updatedAt": 0},
            "instructions": "",
        }
        with pytest.raises(ValueError, match="conflicts with existing id"):
            store.import_project_groups("rust-project-groups-v1", [conflicting], [])
    finally:
        store.close()


def test_completed_import_replaces_session_root_snapshot(tmp_path: Path) -> None:
    primary = tmp_path / "primary"
    member = tmp_path / "member"
    primary.mkdir()
    member.mkdir()
    store = HostStore(tmp_path / "host.sqlite")
    payload = {
        "id": "group_stable",
        "name": "Imported",
        "primaryPath": str(primary),
        "roots": [
            {"path": str(primary), "name": "primary", "position": 0},
            {"path": str(member), "name": "member", "position": 1},
        ],
        "createdAt": 10,
        "updatedAt": 20,
        "pinned": False,
        "lastOpenedAt": 20,
        "detachedPaths": [],
        "memory": {"content": "", "entries": [], "updatedAt": 0},
        "instructions": "",
    }
    try:
        store.import_project_groups("rust-project-groups-v1", [payload], [str(member)])
        with pytest.raises(PermissionError, match="still used"):
            store.update_project_group("group_stable", "Imported", [str(primary)])
        assert store.import_project_groups("rust-project-groups-v1", [], []) == {
            "imported": 0,
            "alreadyComplete": True,
        }
        assert store.update_project_group("group_stable", "Imported", [str(primary)])["detachedPaths"] == [
            str(member.resolve())
        ]
    finally:
        store.close()
