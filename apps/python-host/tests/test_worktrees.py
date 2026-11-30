import subprocess
from pathlib import Path

import pytest

from pi_host.store import HostStore, WorktreeError


def git(path: Path, *args: str) -> str:
    result = subprocess.run(["git", *args], cwd=path, text=True, capture_output=True, check=True)
    return result.stdout.strip()


def repository(path: Path) -> Path:
    path.mkdir()
    git(path, "init", "-q", "-b", "main")
    subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=path, check=True)
    subprocess.run(["git", "config", "user.name", "Python Host Tests"], cwd=path, check=True)
    (path / "README.md").write_text("base\n", encoding="utf-8")
    git(path, "add", "README.md")
    git(path, "commit", "-q", "-m", "base")
    return path


def test_isolated_session_creates_and_merges_a_python_owned_worktree(tmp_path: Path) -> None:
    project = repository(tmp_path / "project")
    store = HostStore(tmp_path / "host.sqlite")

    session = store.create_session(str(project), "isolated", isolated=True)
    session_id = session["id"]
    assert store.worktree_summary(session_id) == {
        "branch": f"pi-desktop/{''.join(c for c in session_id if c.isalnum())[:12]}",
        "status": "active",
        "setupStatus": "none",
    }

    location = store._desktop_rpc("worktree.location", {"sessionId": session_id})["path"]
    worktree = Path(location)
    (worktree / "README.md").write_text("from isolated\n", encoding="utf-8")
    preview = store._desktop_rpc("worktree.preview", {"sessionId": session_id})["preview"]
    assert preview["files"] == [{"status": "M", "path": "README.md", "uncommitted": True}]

    outcome = store._desktop_rpc("worktree.merge", {
        "sessionId": session_id,
        "previewToken": preview["previewToken"],
    })
    assert outcome["outcome"]["result"] == "merged"
    assert (project / "README.md").read_text(encoding="utf-8") == "from isolated\n"
    assert git(project, "branch", "--show-current") == "main"

    store.close()
    reopened = HostStore(tmp_path / "host.sqlite")
    assert reopened.worktree_summary(session_id)["status"] == "merged"
    reopened.delete_session(session_id, "permanent")
    assert not worktree.exists()
    assert f"pi-desktop/" not in git(project, "branch", "--list")


def test_failed_session_delete_preserves_the_worktree(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = repository(tmp_path / "project")
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(project), "isolated", isolated=True)
    session_id = session["id"]
    worktree = Path(store._desktop_rpc("worktree.location", {"sessionId": session_id})["path"])

    def fail_event(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("event append failed")

    monkeypatch.setattr(store, "_append_event", fail_event)
    with pytest.raises(RuntimeError, match="event append failed"):
        store.delete_session(session_id, mode="permanent")

    assert worktree.is_dir()
    assert store.worktree_summary(session_id)["status"] == "active"


def test_permanent_delete_defers_failed_worktree_cleanup_and_retries_on_restart(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = repository(tmp_path / "project")
    store = HostStore(tmp_path / "host.sqlite")
    session_id = store.create_session(str(project), "isolated", isolated=True)["id"]
    worktree = Path(store._desktop_rpc("worktree.location", {"sessionId": session_id})["path"])

    def fail_cleanup(*_args: object, **_kwargs: object) -> None:
        raise WorktreeError("WORKTREE_GIT_FAILED", "forced cleanup failure")

    monkeypatch.setattr(store, "_remove_worktree", fail_cleanup)
    outcome = store.delete_session(session_id, mode="permanent")

    assert outcome["ok"] is True
    with pytest.raises(KeyError):
        store.get_session(session_id, include_deleted=True)
    assert worktree.is_dir()
    assert store._connection.execute(
        "SELECT COUNT(*) FROM worktrees WHERE session_id IS NULL"
    ).fetchone()[0] == 1

    store.close()
    reopened = HostStore(tmp_path / "host.sqlite")
    try:
        assert not worktree.exists()
        assert reopened._connection.execute("SELECT COUNT(*) FROM worktrees").fetchone()[0] == 0
        assert "pi-desktop/" not in git(project, "branch", "--list")
    finally:
        reopened.close()


def test_permanent_delete_retries_cleanup_when_the_project_returns(tmp_path: Path) -> None:
    project = repository(tmp_path / "project")
    store = HostStore(tmp_path / "host.sqlite")
    session_id = store.create_session(str(project), "isolated", isolated=True)["id"]
    worktree = Path(store._desktop_rpc("worktree.location", {"sessionId": session_id})["path"])
    moved = tmp_path / "project-moved"
    project.rename(moved)

    assert store.delete_session(session_id, mode="permanent")["ok"] is True

    assert not worktree.exists()
    assert tuple(
        store._connection.execute("SELECT COUNT(*), MAX(port_base) FROM worktrees").fetchone()
    ) == (1, None)

    store.close()
    moved.rename(project)
    reopened = HostStore(tmp_path / "host.sqlite")
    try:
        assert reopened._connection.execute("SELECT COUNT(*) FROM worktrees").fetchone()[0] == 0
        assert "pi-desktop/" not in git(project, "branch", "--list")
        assert str(worktree) not in git(project, "worktree", "list")
    finally:
        reopened.close()


def test_worktree_cleanup_refuses_paths_outside_the_managed_directory(tmp_path: Path) -> None:
    store = HostStore(tmp_path / "host.sqlite")
    managed = store._data_dir / "worktrees"
    managed.mkdir(exist_ok=True)
    (managed / "sub").mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    sentinel = store._data_dir / "sentinel"
    sentinel.write_text("keep", encoding="utf-8")

    for candidate in (
        outside,
        managed,
        tmp_path / "worktrees" / ".." / "outside",
        tmp_path / "worktrees" / "..",
        tmp_path / "worktrees" / "sub" / "..",
    ):
        with pytest.raises(WorktreeError) as error:
            store._remove_worktree(
                {"id": "worktree_outside", "path": str(candidate), "branch": "pi-desktop/outside", "common_dir": ""},
                "",
                str(tmp_path / "missing-project"),
            )
        assert error.value.code == "WORKTREE_PATH_INVALID"

    assert outside.is_dir()
    assert managed.is_dir()
    assert sentinel.exists()


def test_worktree_probe_rejects_non_git_projects_without_creating_session(tmp_path: Path) -> None:
    project = tmp_path / "plain"
    project.mkdir()
    store = HostStore(tmp_path / "host.sqlite")

    result = store._desktop_rpc("worktree.probe", {"projectPath": str(project)})
    assert result["available"] is False
    assert result["errorCode"] == "WORKTREE_NOT_GIT"
    with pytest.raises(WorktreeError) as error:
        store.create_session(str(project), "isolated", isolated=True)
    assert error.value.code == "WORKTREE_NOT_GIT"
    assert store.list_sessions() == []


def test_worktree_preview_token_rejects_changes(tmp_path: Path) -> None:
    project = repository(tmp_path / "project")
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(project), "isolated", isolated=True)
    location = Path(store._desktop_rpc("worktree.location", {"sessionId": session["id"]})["path"])
    (location / "new.txt").write_text("new\n", encoding="utf-8")
    preview = store._desktop_rpc("worktree.preview", {"sessionId": session["id"]})["preview"]
    (location / "new.txt").write_text("changed\n", encoding="utf-8")
    with pytest.raises(WorktreeError) as error:
        store._desktop_rpc("worktree.merge", {"sessionId": session["id"], "previewToken": preview["previewToken"]})
    assert error.value.code == "WORKTREE_CHANGED_SINCE_PREVIEW"


def test_worktree_setup_stops_cleanly_when_store_closes(tmp_path: Path) -> None:
    project = repository(tmp_path / "project")
    store = HostStore(tmp_path / "host.sqlite")
    store._desktop_rpc(
        "worktree.setupCommand.set",
        {"projectPath": str(project), "command": "sleep 5"},
    )
    session = store.create_session(str(project), "isolated", isolated=True)
    assert store.worktree_summary(session["id"])["setupStatus"] == "running"

    store.close()
    assert not store._worktree_setup_threads
    assert not store._worktree_setup_procs
