import os
import sqlite3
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
        store.append_compaction(session["id"], {
            "id": "discarded-tail", "summary": "tail summary",
            "throughMessageId": "a2", "tokensBefore": 10,
        })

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
        assert store._connection.execute(
            "SELECT COUNT(*) FROM session_compactions WHERE session_id = ?", (session["id"],)
        ).fetchone()[0] == 0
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


def test_revision_activation_refreshes_live_branch_before_switching(tmp_path: Path):
    store = HostStore(tmp_path / "host.sqlite")
    try:
        session = store.create_session(str(tmp_path), "Revision refresh")
        session_id = session["id"]
        revision_one = [
            {"id": "u1", "role": "user", "content": "question",
             "revisionRootId": "u1", "revisionCount": 2, "activeRevision": 1},
            _message("a1", "assistant", "first answer"),
        ]
        revision_two = [
            {**revision_one[0], "activeRevision": 2},
            _message("a2", "assistant", "second answer"),
        ]
        live_branch = [
            *revision_two,
            _message("u2", "user", "later prompt"),
            _message("a3", "assistant", "later answer"),
        ]
        store._desktop_rpc("session.saveRevision", {
            "sessionId": session_id, "rootUserId": "u1", "messages": revision_one,
        })
        store._desktop_rpc("session.saveRevision", {
            "sessionId": session_id, "rootUserId": "u1",
            "messages": revision_two, "makeActive": True,
        })
        store._rewrite_session_messages(session_id, live_branch)

        store._desktop_rpc("session.activateRevision", {
            "sessionId": session_id, "rootUserId": "u1", "revisionIndex": 1,
        })
        rows = store._desktop_rpc("session.listRevisions", {
            "sessionId": session_id, "rootUserId": "u1",
        })["revisions"]
        assert [(row["revision_index"], row["message_count"]) for row in rows] == [(1, 2), (2, 4)]

        store._desktop_rpc("session.activateRevision", {
            "sessionId": session_id, "rootUserId": "u1", "revisionIndex": 2,
        })
        assert store._session_messages(session_id) == live_branch
    finally:
        store.close()


def test_truncate_from_rolls_back_every_mutation_on_invalidation_failure(tmp_path: Path):
    store = HostStore(tmp_path / "host.sqlite")
    try:
        session = store.create_session(str(tmp_path), "Atomic truncate")
        session_id = session["id"]
        original = [
            {**_message("u1", "user", "question"), "activeRevision": 1},
            _message("a1", "assistant", "answer"),
            _message("u2", "user", "discard me"),
            _message("a2", "assistant", "discarded answer"),
        ]
        store._rewrite_session_messages(session_id, original)
        store._desktop_rpc("session.saveRevision", {
            "sessionId": session_id, "rootUserId": "u1",
            "messages": original, "makeActive": True,
        })
        store.append_compaction(session_id, {
            "id": "atomic-prefix", "summary": "prefix",
            "throughMessageId": "a2", "tokensBefore": 10,
        })
        turn = store.begin_turn(session_id, runtime_generation=1, owner="electron-main")
        store.begin_task(
            turn["id"], session_id, "atomic-task", "tool-call", 1,
            "electron-main", turn["lease_token"],
        )
        assert store.save_inflight_message(session_id, turn["id"], {
            "id": "streaming", "role": "assistant",
            "content": "partial response", "status": "streaming",
        })
        before_revision = store._connection.execute(
            "SELECT messages_json FROM message_revisions WHERE session_id = ? AND root_user_id = 'u1'",
            (session_id,),
        ).fetchone()[0]
        before_inflight = store.get_state_entry("session_inflight", session_id)
        before_events = store._connection.execute(
            "SELECT COUNT(*) FROM events WHERE session_id = ?", (session_id,)
        ).fetchone()[0]
        store._connection.execute(
            "CREATE TRIGGER reject_compaction_invalidation BEFORE DELETE ON session_compactions "
            "BEGIN SELECT RAISE(ABORT, 'fixture persistence failure'); END"
        )

        with pytest.raises(sqlite3.IntegrityError, match="fixture persistence failure"):
            store._desktop_rpc("session.truncateFrom", {
                "sessionId": session_id, "fromMessageId": "u1",
            })

        assert store._session_messages(session_id) == original
        assert store._connection.execute(
            "SELECT messages_json FROM message_revisions WHERE session_id = ? AND root_user_id = 'u1'",
            (session_id,),
        ).fetchone()[0] == before_revision
        assert store.get_turn(turn["id"])["status"] == "running"
        assert store.get_task(session_id, "atomic-task")["status"] == "running"
        assert store.get_state_entry("session_inflight", session_id) == before_inflight
        assert store._connection.execute(
            "SELECT COUNT(*) FROM session_compactions WHERE session_id = ?", (session_id,)
        ).fetchone()[0] == 1
        assert store._connection.execute(
            "SELECT COUNT(*) FROM events WHERE session_id = ?", (session_id,)
        ).fetchone()[0] == before_events
    finally:
        store.close()


def test_delete_and_retract_invalidate_only_compactions_with_changed_prefixes(tmp_path: Path):
    cases = [
        ("session.deleteMessage", "messageId", "a2"),
        ("session.retractPendingPrompt", "userMessageId", "u2"),
    ]
    for method, id_field, message_id in cases:
        store = HostStore(tmp_path / f"{method}.sqlite")
        try:
            session = store.create_session(str(tmp_path), method)
            session_id = session["id"]
            original = [
                _message("u1", "user", "first"),
                _message("a1", "assistant", "answer"),
                _message("u2", "user", "second"),
                _message("a2", "assistant", "tail"),
            ]
            store._rewrite_session_messages(session_id, original)
            for compaction_id, anchor in (("early", "a1"), ("late", "a2")):
                store.append_compaction(session_id, {
                    "id": compaction_id, "summary": compaction_id,
                    "throughMessageId": anchor, "tokensBefore": 10,
                })

            store._desktop_rpc(method, {
                "sessionId": session_id, id_field: message_id,
            })

            summaries = [row[0] for row in store._connection.execute(
                "SELECT summary FROM session_compactions WHERE session_id = ? ORDER BY sequence",
                (session_id,),
            )]
            assert summaries == ["early"]
        finally:
            store.close()


def test_history_rewrite_keeps_turn_ownership_and_truncate_failure_rolls_back(tmp_path: Path):
    store = HostStore(tmp_path / "host.sqlite")
    try:
        session = store.create_session(str(tmp_path), "Transcript")
        turns = []
        original = [
            [_message("u1", "user", "first"), _message("a1", "assistant", "answer")],
            [_message("u2", "user", "second"), _message("a2", "assistant", "old answer")],
            [_message("u3", "user", "third"), _message("a3", "assistant", "last answer")],
        ]
        for messages in original:
            turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
            turns.append(turn["id"])
            for message in messages:
                store.append_message(session["id"], message, turn["id"])
            store.end_turn_compat(turn["id"])

        replacement = [*original[0], original[1][0], _message("a2-new", "assistant", "new answer"), *original[2]]
        store._rewrite_session_messages(session["id"], replacement)
        assert [(row["message_id"], row["turn_id"]) for row in store.transcript(session["id"])] == [
            ("u1", turns[0]), ("a1", turns[0]), ("u2", turns[1]),
            ("a2-new", turns[1]), ("u3", turns[2]), ("a3", turns[2]),
        ]

        active = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
        child = store.begin_task(active["id"], session["id"], "child", "tool-call", 1,
                                 "electron-main", active["lease_token"])
        streaming = {"id": "partial", "role": "assistant", "content": "partial", "status": "streaming"}
        store.save_inflight_message(session["id"], active["id"], streaming)
        store.append_compaction(session["id"], {
            "id": "truncate-compaction", "summary": "tail", "throughMessageId": "a3", "tokensBefore": 10,
        })
        before_events = [event["type"] for event in store.events_after(session["id"], 0)]
        store._connection.execute(
            """CREATE TRIGGER reject_history_compaction_delete
               BEFORE DELETE ON session_compactions
               BEGIN SELECT RAISE(ABORT, 'fixture persistence failure'); END"""
        )

        with pytest.raises(sqlite3.IntegrityError, match="fixture persistence failure"):
            store._desktop_rpc("session.truncateFrom", {"sessionId": session["id"], "fromMessageId": "u2"})

        assert [message["id"] for message in store._session_messages(session["id"])] == [
            message["id"] for message in replacement
        ]
        assert store.get_turn(active["id"])["status"] == "running"
        assert store.get_task(session["id"], child["id"])["status"] == "running"
        assert store._connection.execute(
            "SELECT 1 FROM kv WHERE ns = 'session_inflight' AND key = ?", (session["id"],)
        ).fetchone() is not None
        assert store._connection.execute(
            "SELECT COUNT(*) FROM message_revisions WHERE session_id = ?", (session["id"],)
        ).fetchone()[0] == 0
        assert store._connection.execute(
            "SELECT COUNT(*) FROM session_compactions WHERE session_id = ?", (session["id"],)
        ).fetchone()[0] == 1
        assert [event["type"] for event in store.events_after(session["id"], 0)] == before_events
    finally:
        store.close()


def test_visualization_read_enforces_the_directory_and_byte_limit(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("LOOM_DATA_DIR", str(tmp_path))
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
