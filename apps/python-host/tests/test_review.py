from pathlib import Path

from pi_host.store import HostStore


def admitted_write(tmp_path: Path, content: str, *, existing: str | None = "before\n"):
    project = tmp_path / "project"
    project.mkdir()
    if existing is not None:
        (project / "file.txt").write_text(existing)
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(project), "review")
    session_id = session["id"]
    store.grant_capability(session_id, str(project), "write", "workspace.write")
    turn = store.begin_turn(session_id, runtime_generation=1, owner="electron-main")
    result = store.execute_write(
        session_id, "write", {"path": "file.txt", "content": content}, "write",
        turn_id=turn["id"], runtime_generation=1, owner="electron-main",
        lease_token=turn["lease_token"], principal="agent-runtime",
    )
    return store, project, session_id, result


def test_write_records_review_snapshot_and_rolls_back_idempotently(tmp_path: Path):
    store, project, session_id, result = admitted_write(tmp_path, "after\n")
    try:
        review = result["review"]
        assert review["status"] == "modified"
        assert review["reversible"] is True
        assert review["additions"] == 1
        assert review["deletions"] == 1
        rolled_back = store._desktop_rpc("review.rollback", {
            "sessionId": session_id, "snapshotId": review["snapshotId"],
        })
        assert rolled_back["status"] == "rolledBack"
        assert (project / "file.txt").read_text() == "before\n"
        assert store._desktop_rpc("review.rollback", {
            "sessionId": session_id, "snapshotId": review["snapshotId"],
        })["status"] == "alreadyRolledBack"
    finally:
        store.close()


def test_review_rollback_rejects_a_later_workspace_edit(tmp_path: Path):
    store, project, session_id, result = admitted_write(tmp_path, "after\n")
    try:
        review = result["review"]
        (project / "file.txt").write_text("user change\n")
        outcome = store._desktop_rpc("review.rollback", {
            "sessionId": session_id, "snapshotId": review["snapshotId"],
        })
        assert outcome["status"] == "conflict"
        assert (project / "file.txt").read_text() == "user change\n"
    finally:
        store.close()


def test_new_file_review_rollback_removes_the_file(tmp_path: Path):
    store, project, session_id, result = admitted_write(tmp_path, "new\n", existing=None)
    try:
        review = result["review"]
        assert review["status"] == "added"
        outcome = store._desktop_rpc("review.rollback", {
            "sessionId": session_id, "snapshotId": review["snapshotId"],
        })
        assert outcome["status"] == "rolledBack"
        assert not (project / "file.txt").exists()
    finally:
        store.close()


def test_review_rollback_invalidates_a_compaction_covering_the_changed_message(tmp_path: Path):
    store, project, session_id, result = admitted_write(tmp_path, "after\n")
    try:
        review = result["review"]
        store.append_compaction(session_id, {
            "id": "review-prefix",
            "summary": "before rollback",
            "throughMessageId": review["messageId"],
            "tokensBefore": 10,
        })

        outcome = store._desktop_rpc("review.rollback", {
            "sessionId": session_id, "snapshotId": review["snapshotId"],
        })

        assert outcome["status"] == "rolledBack"
        assert store._connection.execute(
            "SELECT COUNT(*) FROM session_compactions WHERE session_id = ?", (session_id,)
        ).fetchone()[0] == 0
        assert (project / "file.txt").read_text() == "before\n"
    finally:
        store.close()
