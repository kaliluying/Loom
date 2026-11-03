from pathlib import Path

from pi_host.store import HostStore
from pi_host.workspace_search import search
from pi_host.workspace_shell import execute_shell


def _store(tmp_path: Path) -> HostStore:
    return HostStore(tmp_path / "host.sqlite")


def test_create_temporary_session_without_project_root(tmp_path: Path) -> None:
    store = _store(tmp_path)
    try:
        session = dict(store.create_session("", "Temporary"))
        assert session["project_root"] == ""
        assert session["id"] in {row["id"] for row in store.list_sessions()}
    finally:
        store.close()


def test_temporary_session_tools_use_scratch_workspace(tmp_path: Path) -> None:
    store = _store(tmp_path)
    try:
        session = dict(store.create_session("", "Temporary"))
        workspace = store._session_workspace(session)
        (workspace / "note.txt").write_text("scratch", encoding="utf-8")
        turn = store.begin_turn(session["id"], runtime_generation=1, owner="test")
        store.grant_capability(session["id"], "", "shell", "workspace.shell")
        shell = execute_shell(
            store, session["id"], "call-1", {"command": "pwd"}, "key-1",
            principal="agent-runtime", turn_id=turn["id"],
            runtime_generation=1, owner="test", lease_token=turn["lease_token"],
            cancelled=lambda: False,
        )
        assert shell["status"] == "succeeded"
        assert workspace.name in shell["stdout"]
        search_result = search(
            str(workspace), "Glob", {"pattern": "note.txt"}, lambda: False,
            store._protected_paths,
        )
        assert search_result["matches"] == ["note.txt"]
    finally:
        store.close()


def test_temporary_session_capability_grants_use_scratch_root(tmp_path: Path) -> None:
    store = _store(tmp_path)
    try:
        session = dict(store.create_session("", "Temporary"))
        grant = dict(store.grant_capability(session["id"], "", "read", "workspace.read"))
        assert grant["project_root"] == str(store._session_workspace(session))
        revoked = dict(store.revoke_capability(session["id"], "", grant["id"]))
        assert revoked["revoked"] == 1
    finally:
        store.close()


def test_isolated_session_still_requires_project_root(tmp_path: Path) -> None:
    store = _store(tmp_path)
    try:
        try:
            store.create_session("", "Isolated", isolated=True)
        except ValueError as error:
            assert "project root" in str(error)
        else:
            raise AssertionError("isolated temporary session should be rejected")
    finally:
        store.close()
