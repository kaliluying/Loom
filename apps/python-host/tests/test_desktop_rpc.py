from pathlib import Path

from pi_host.store import HostStore


def _message(message_id: str, role: str, content: str) -> dict[str, object]:
    return {"id": message_id, "role": role, "content": content}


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
