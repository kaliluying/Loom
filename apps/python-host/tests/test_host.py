from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from pi_host.store import HostStore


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
