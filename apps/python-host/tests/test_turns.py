from __future__ import annotations

import json
from pathlib import Path

import pytest

from pi_host.store import HostStore


def make_store(tmp_path: Path, **kwargs: object) -> tuple[HostStore, dict[str, object]]:
    project = tmp_path / "project"
    project.mkdir()
    store = HostStore(tmp_path / "host.sqlite", **kwargs)
    session = dict(store.create_session(str(project), "turns"))
    return store, session


def proposal(turn: dict[str, object], *, status: str = "completed", text: str = "hello") -> dict[str, object]:
    return {
        "turnId": turn["id"],
        "sessionId": turn["session_id"],
        "runtimeGeneration": turn["runtime_generation"],
        "owner": turn["owner"],
        "leaseToken": turn["lease_token"],
        "status": status,
        "messages": [
            {"id": "user-1", "role": "user", "content": "say hello", "status": "complete"},
            {"id": "assistant-1", "role": "assistant", "content": text, "status": "complete"},
        ],
        "usage": {"inputTokens": 3, "outputTokens": 2, "totalTokens": 5},
        "notification": {"kind": "turn", "unread": True},
    }


def test_begin_and_commit_turn_atomically_persist_transcript_usage_notification_and_terminal(tmp_path: Path) -> None:
    store, session = make_store(tmp_path)
    try:
        turn = store.begin_turn(session["id"], runtime_generation=4, owner="electron-main")
        result = store.commit_turn_result(proposal(turn))

        assert result["status"] == "completed"
        assert result["turnId"] == turn["id"]
        assert store.get_turn(turn["id"])["status"] == "completed"
        messages = [json.loads(row["message_json"]) for row in store.transcript(session["id"])]
        assert [message["role"] for message in messages] == ["user", "assistant"]
        assert json.loads(store.get_turn(turn["id"])["usage_json"])["totalTokens"] == 5
        assert json.loads(store.get_turn(turn["id"])["notification_json"])["unread"] is True
        assert [event["type"] for event in store.events_after(session["id"], 0)] == [
            "session.created", "turn.started", "turn.completed"
        ]
    finally:
        store.close()


def test_turn_admission_rejects_competing_owner_and_wrong_generation(tmp_path: Path) -> None:
    store, session = make_store(tmp_path)
    try:
        turn = store.begin_turn(session["id"], runtime_generation=7, owner="owner-a")
        with pytest.raises(RuntimeError, match="TURN_BUSY"):
            store.begin_turn(session["id"], runtime_generation=7, owner="owner-b")
        with pytest.raises(PermissionError, match="RUNTIME_GENERATION"):
            store.commit_turn_result({**proposal(turn), "runtimeGeneration": 8})
        with pytest.raises(PermissionError, match="TURN_OWNER"):
            store.commit_turn_result({**proposal(turn), "owner": "owner-b"})
    finally:
        store.close()


def test_expired_lease_cannot_commit(tmp_path: Path) -> None:
    clock = [1_000]
    store, session = make_store(tmp_path, now_ms=lambda: clock[0], lease_duration_ms=10)
    try:
        turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
        clock[0] = 1_011
        with pytest.raises(PermissionError, match="LEASE_EXPIRED"):
            store.commit_turn_result(proposal(turn))
        assert store.get_turn(turn["id"])["status"] == "interrupted"
        assert store.get_turn(turn["id"])["error_code"] == "lease_expired"
        assert [event["type"] for event in store.events_after(session["id"], 0)] == [
            "session.created", "turn.started", "turn.interrupted"
        ]
    finally:
        store.close()


def test_same_proposal_retry_is_idempotent_but_changed_payload_conflicts(tmp_path: Path) -> None:
    store, session = make_store(tmp_path)
    try:
        turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
        first = store.commit_turn_result(proposal(turn))
        assert store.commit_turn_result(proposal(turn)) == first
        with pytest.raises(RuntimeError, match="IDEMPOTENCY_CONFLICT"):
            store.commit_turn_result(proposal(turn, text="changed"))
        assert len(store.transcript(session["id"])) == 2
        assert [event["type"] for event in store.events_after(session["id"], 0)] == [
            "session.created", "turn.started", "turn.completed"
        ]
    finally:
        store.close()


def test_commit_failure_rolls_back_all_result_rows_and_can_retry(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    store, session = make_store(tmp_path)
    try:
        turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
        original_append = store._append_event

        def fail_terminal(event_type: str, session_id: str, payload: dict[str, object]) -> int:
            if event_type == "turn.completed":
                raise OSError("injected event failure")
            return original_append(event_type, session_id, payload)

        monkeypatch.setattr(store, "_append_event", fail_terminal)
        with pytest.raises(OSError, match="injected event failure"):
            store.commit_turn_result(proposal(turn))
        assert store.get_turn(turn["id"])["status"] == "running"
        assert store.transcript(session["id"]) == []
        assert [event["type"] for event in store.events_after(session["id"], 0)] == [
            "session.created", "turn.started"
        ]

        monkeypatch.setattr(store, "_append_event", original_append)
        assert store.commit_turn_result(proposal(turn))["status"] == "completed"
    finally:
        store.close()
