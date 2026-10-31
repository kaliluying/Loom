from pathlib import Path
import pytest
from pi_host.store import HostStore, SCHEMA_VERSION


def test_compaction_persistence_validation_and_sequence(tmp_path: Path) -> None:
    db_path = tmp_path / "host.sqlite"
    store = HostStore(db_path)
    session = store.create_session(str(tmp_path), "Test Compaction Session")
    session_id = session["id"]

    # Invalid validations
    with pytest.raises(ValueError, match="invalid compaction record"):
        store.append_compaction(session_id, {"id": "", "summary": "sum", "throughMessageId": "m1", "tokensBefore": 100})
    with pytest.raises(ValueError, match="invalid compaction record"):
        store.append_compaction(session_id, {"id": "c1", "summary": "", "throughMessageId": "m1", "tokensBefore": 100})
    with pytest.raises(ValueError, match="invalid compaction record"):
        store.append_compaction(session_id, {"id": "c1", "summary": "sum", "throughMessageId": "", "tokensBefore": 100})
    with pytest.raises(ValueError, match="invalid compaction record"):
        store.append_compaction(session_id, {"id": "c1", "summary": "sum", "throughMessageId": "m1", "tokensBefore": -5})
    with pytest.raises(KeyError):
        store.append_compaction("nonexistent-session", {"id": "c1", "summary": "sum", "throughMessageId": "m1", "tokensBefore": 100})

    # Append valid compaction 1
    c1 = store.append_compaction(session_id, {
        "id": "cp-1",
        "summary": "Compaction checkpoint 1",
        "firstKeptMessageId": "msg-1",
        "throughMessageId": "msg-2",
        "tokensBefore": 4500,
        "usage": {"inputTokens": 3000, "outputTokens": 1500},
        "retainedTail": [{"role": "user", "content": "Keep this"}],
        "details": {"generation": 1, "retainedTailShape": "recent_window"},
        "providerId": "mock-provider",
        "modelId": "mock-model",
        "createdAt": "2026-10-31T10:00:00.000Z",
    })
    assert c1["id"] == "cp-1"
    assert c1["tokensBefore"] == 4500
    assert c1["firstKeptMessageId"] == "msg-1"
    assert c1["throughMessageId"] == "msg-2"
    assert c1["retainedTail"] == [{"role": "user", "content": "Keep this"}]

    # Append compaction 2
    c2 = store.append_compaction(session_id, {
        "id": "cp-2",
        "summary": "Compaction checkpoint 2",
        "throughMessageId": "msg-4",
        "tokensBefore": 9000,
        "details": {"generation": 2},
    })
    assert c2["id"] == "cp-2"

    compactions = store.list_compactions(session_id)
    assert len(compactions) == 2
    assert compactions[0]["id"] == "cp-1"
    assert compactions[1]["id"] == "cp-2"

    # get_session_detail returns both compactions and compaction (the newest)
    detail = store.get_session_detail(session_id)
    assert len(detail["compactions"]) == 2
    assert detail["compaction"]["id"] == "cp-2"

    # snapshot returns both compactions and compaction
    snap = store.snapshot(session_id, 0)
    assert len(snap["compactions"]) == 2
    assert snap["compaction"]["id"] == "cp-2"


def test_continuation_and_model_context_recovery_across_restart(tmp_path: Path) -> None:
    db_path = tmp_path / "host.sqlite"
    store = HostStore(db_path)
    session = store.create_session(str(tmp_path), "Continuation Session")
    session_id = session["id"]

    # Turn 1
    turn1 = store.begin_turn(session_id, runtime_generation=1, owner="electron-main")
    turn1_result = store.commit_turn_result({
        "turnId": turn1["id"],
        "sessionId": session_id,
        "runtimeGeneration": 1,
        "owner": "electron-main",
        "leaseToken": turn1["lease_token"],
        "status": "completed",
        "messages": [
            {"id": "user-turn-1", "role": "user", "content": "Turn 1 Prompt", "status": "complete"},
            {"id": "asst-turn-1", "role": "assistant", "content": "Turn 1 Answer", "status": "complete"},
        ],
        "usage": {"inputTokens": 100, "outputTokens": 50},
    })
    assert turn1_result["status"] == "completed"

    # Append compaction checkpoint summarizing turn 1
    store.append_compaction(session_id, {
        "id": "cp-turn-1",
        "summary": "Summary of turn 1",
        "throughMessageId": "asst-turn-1",
        "tokensBefore": 150,
        "retainedTail": [{"id": "asst-turn-1", "role": "assistant", "content": "Turn 1 Answer"}],
        "details": {"generation": 1},
    })

    # Simulate restart by closing store and opening fresh
    store.close()
    reopened = HostStore(db_path)

    # Reopened session detail preserves full visible transcript and compaction checkpoint
    detail_after_restart = reopened.get_session_detail(session_id)
    assert [m["id"] for m in detail_after_restart["messages"]] == ["user-turn-1", "asst-turn-1"]
    assert detail_after_restart["compaction"]["id"] == "cp-turn-1"
    assert detail_after_restart["compaction"]["throughMessageId"] == "asst-turn-1"

    # Turn 2: Continue conversation
    turn2 = reopened.begin_turn(session_id, runtime_generation=1, owner="electron-main")
    turn2_result = reopened.commit_turn_result({
        "turnId": turn2["id"],
        "sessionId": session_id,
        "runtimeGeneration": 1,
        "owner": "electron-main",
        "leaseToken": turn2["lease_token"],
        "status": "completed",
        "messages": [
            {"id": "user-turn-2", "role": "user", "content": "Turn 2 Continuation", "status": "complete"},
            {"id": "asst-turn-2", "role": "assistant", "content": "Turn 2 Answer", "status": "complete"},
        ],
        "usage": {"inputTokens": 80, "outputTokens": 40},
    })
    assert turn2_result["status"] == "completed"

    # Verify full transcript is in exact creation order without duplicate user or tool messages
    final_detail = reopened.get_session_detail(session_id)
    msg_ids = [m["id"] for m in final_detail["messages"]]
    assert msg_ids == ["user-turn-1", "asst-turn-1", "user-turn-2", "asst-turn-2"]
    assert len(msg_ids) == len(set(msg_ids)), "No duplicate messages in transcript"
    assert final_detail["compaction"]["id"] == "cp-turn-1"


def test_permanent_deletion_cleans_up_compactions(tmp_path: Path) -> None:
    db_path = tmp_path / "host.sqlite"
    store = HostStore(db_path)
    session = store.create_session(str(tmp_path), "Delete Compaction Session")
    session_id = session["id"]

    store.append_compaction(session_id, {
        "id": "cp-del-1",
        "summary": "To delete",
        "throughMessageId": "m1",
        "tokensBefore": 100,
    })
    assert len(store.list_compactions(session_id)) == 1

    # Soft delete keeps compactions in DB
    store.delete_session(session_id, mode="trash")
    rows = store._connection.execute(
        "SELECT COUNT(*) FROM session_compactions WHERE session_id = ?", (session_id,)
    ).fetchone()[0]
    assert rows == 1

    # Permanent delete removes compactions from DB
    store.delete_session(session_id, mode="permanent")
    rows = store._connection.execute(
        "SELECT COUNT(*) FROM session_compactions WHERE session_id = ?", (session_id,)
    ).fetchone()[0]
    assert rows == 0
