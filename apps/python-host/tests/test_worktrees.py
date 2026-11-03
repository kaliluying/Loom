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
