import os
from pathlib import Path

import pytest

from pi_host.store import HostStore


def _message(message_id: str, role: str, content: str) -> dict[str, object]:
    return {"id": message_id, "role": role, "content": content}


def test_project_memory_desktop_rpc_uses_group_storage_and_creates_missing_local_group(tmp_path: Path):
    store = HostStore(tmp_path / "host.sqlite")
    project = tmp_path / "project"
    project.mkdir()
    try:
        initial = store._desktop_rpc("project.memory.get", {"path": str(project)})
        assert initial["memory"] == {"content": "", "entries": [], "updatedAt": 0}

        saved = store._desktop_rpc("project.memory.set", {
            "path": str(project),
            "entries": [{"id": "entry-1", "title": "Keep", "content": "the project context"}],
        })

        assert saved["memory"]["content"] == "## Keep\n\nthe project context"
        assert store._desktop_rpc("project.memory.get", {"path": str(project)}) == saved
        assert store.project_group_context(str(project))["groupId"]
    finally:
        store.close()


def test_background_task_admission_is_bounded_per_session(tmp_path: Path):
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(tmp_path), "background limit")
    try:
        for _ in range(10):
            store.start_background_task(session["id"], "sleep 30", "bash")
        with pytest.raises(ValueError, match="maximum background tasks for this session"):
            store.start_background_task(session["id"], "sleep 30", "bash")
    finally:
        store.close()


def test_deleting_session_stops_its_running_background_tasks(tmp_path: Path):
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(tmp_path), "background cleanup")
    started = store.start_background_task(session["id"], "sleep 30", "bash")
    process = store._background_tasks[started["backgroundTaskId"]]["process"]
    try:
        store.delete_session(session["id"], "permanent")
        assert process.wait(timeout=3) is not None
    finally:
        store.close()


def test_truncate_from_rewrites_python_transcript_and_archives_discarded_branch(tmp_path: Path):
    store = HostStore(tmp_path / "host.sqlite")
    try:
        session = store.create_session(str(tmp_path), "Transcript")
        store._rewrite_session_messages(
            session["id"],
            [
                _message("u1", "user", "first"),
                _message("a1", "assistant", "answer"),
                _message("u2", "user", "regenerate"),
                _message("a2", "assistant", "old answer"),
            ],
        )

        result = store._desktop_rpc("session.truncateFrom", {
            "sessionId": session["id"],
            "fromMessageId": "u2",
        })

        assert result["ok"] is True
        assert result["keptCount"] == 2
        assert result["discardedCount"] == 2
        assert [message["id"] for message in store._session_messages(session["id"])] == ["u1", "a1"]
        assert result["revision"]["rootUserId"] == "u2"
        assert result["revision"]["revisionCount"] == 2
        assert result["revision"]["activeRevision"] == 2
        revisions = store._desktop_rpc("session.listRevisions", {
            "sessionId": session["id"],
            "rootUserId": "u2",
        })["revisions"]
        assert [(row["revision_index"], row["is_active"]) for row in revisions] == [(1, 0)]
    finally:
        store.close()


def test_truncate_from_refreshes_the_stamped_revision_without_minting_a_variant(tmp_path: Path):
    store = HostStore(tmp_path / "host.sqlite")
    try:
        session = store.create_session(str(tmp_path), "Transcript")
        original = [
            {**_message("u1", "user", "first"), "activeRevision": 1},
            _message("a1", "assistant", "stale"),
        ]
        store._rewrite_session_messages(session["id"], original)
        store._desktop_rpc("session.saveRevision", {
            "sessionId": session["id"],
            "rootUserId": "u1",
            "messages": original,
            "makeActive": True,
        })
        store._rewrite_session_messages(session["id"], [
            *original,
            _message("a2", "assistant", "grown"),
        ])

        result = store._desktop_rpc("session.truncateFrom", {
            "sessionId": session["id"],
            "fromMessageId": "u1",
        })

        assert result["revision"]["revisionCount"] == 2
        revisions = store._desktop_rpc("session.listRevisions", {
            "sessionId": session["id"],
            "rootUserId": "u1",
        })["revisions"]
        assert [(row["revision_index"], row["message_count"]) for row in revisions] == [(1, 3)]
    finally:
        store.close()


def test_visualization_read_enforces_the_directory_and_byte_limit(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("PI_DESKTOP_DATA_DIR", str(tmp_path))
    store = HostStore(tmp_path / "python-host" / "host.sqlite")
    session = tmp_path / "visualizations" / "fixture"
    session.mkdir(parents=True)
    path = session / "chart.html"

    def read():
        return store._desktop_rpc("visualizations.readFragment", {
            "sessionId": "fixture", "fileName": "chart.html",
        })

    try:
        limit = 2 * 1024 * 1024
        path.write_bytes(b" " * limit)
        assert read()["ok"] is True
        path.write_bytes(b" " * (limit + 1))
        assert read() == {"ok": False, "code": "too-large"}
        path.unlink()
        path.mkdir()
        assert read() == {"ok": False, "code": "not-found"}
        path.rmdir()
        os.mkfifo(path)
        assert read() == {"ok": False, "code": "not-found"}
        path.unlink()
        fixture = tmp_path / "fixture.html"
        fixture.write_text("fixture")
        path.symlink_to(fixture)
        assert read() == {"ok": False, "code": "not-found"}
        path.unlink()
        session.rmdir()
        session.symlink_to(tmp_path, target_is_directory=True)
        assert store._desktop_rpc("visualizations.readFragment", {
            "sessionId": "fixture", "fileName": "fixture.html",
        }) == {"ok": False, "code": "not-found"}
        session.unlink()
        session.parent.rmdir()
        outside = tmp_path / "outside"
        (outside / "fixture").mkdir(parents=True)
        (outside / "fixture" / "chart.html").write_text("fixture")
        session.parent.symlink_to(outside, target_is_directory=True)
        assert read() == {"ok": False, "code": "not-found"}
        with pytest.raises(ValueError, match="invalid visualization read parameters"):
            store._desktop_rpc("visualizations.readFragment", {
                "sessionId": "fixture", "fileName": "chart..html",
            })
    finally:
        store.close()
