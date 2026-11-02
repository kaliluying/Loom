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


@pytest.mark.parametrize(
    ("status", "expected_event", "has_notification"),
    [
        ("completed", "turn.completed", True),
        ("error", "turn.failed", True),
        ("aborted", "turn.cancelled", False),
        ("cancelled", "turn.cancelled", False),
    ],
)
def test_compat_turn_end_closes_empty_turn_idempotently_without_transcript(
    tmp_path: Path, status: str, expected_event: str, has_notification: bool
) -> None:
    store, session = make_store(tmp_path)
    try:
        turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
        result = store.end_turn_compat(
            turn["id"],
            status=status,
            error_code="PROVIDER_FAILED" if status == "error" else None,
            usage={"operationId": "compat-1", "inputTokens": 2, "outputTokens": 1, "totalTokens": 3},
        )
        assert result["ok"] is True
        assert store.get_turn(turn["id"])["status"] == ("aborted" if status in {"aborted", "cancelled"} else status)
        assert store.transcript(session["id"]) == []
        assert store.end_turn_compat(turn["id"], status=status)["ok"] is False
        assert [event["type"] for event in store.events_after(session["id"], 0)] == [
            "session.created", "turn.started", expected_event,
        ]
        assert store.list_notifications()["unreadCount"] == int(has_notification)
        assert ("notification" in result) is has_notification
    finally:
        store.close()


def test_compat_turn_end_can_promote_its_own_inflight_checkpoint(tmp_path: Path) -> None:
    store, session = make_store(tmp_path)
    try:
        turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
        checkpoint = {
            "id": "compat-assistant",
            "role": "assistant",
            "content": "partial plan result",
            "status": "streaming",
        }
        assert store.save_inflight_message(session["id"], turn["id"], checkpoint)
        result = store.end_turn_compat(turn["id"], recover_inflight=True)
        assert result["recovered"] == {**checkpoint, "status": "complete"}
        assert [json.loads(row["message_json"]) for row in store.transcript(session["id"])] == [result["recovered"]]
    finally:
        store.close()


def test_commit_turn_result_updates_usage_checkpoint_written_during_turn(tmp_path: Path) -> None:
    store, session = make_store(tmp_path)
    try:
        turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
        assert store.record_usage(session["id"], turn["id"], {
            "operationId": "provider-request-1",
            "inputTokens": 3,
            "outputTokens": 2,
            "totalTokens": 5,
        })

        final_proposal = proposal(turn)
        final_proposal["usage"] = {
            "operationId": "provider-request-1",
            "inputTokens": 3,
            "outputTokens": 2,
            "totalTokens": 5,
        }
        result = store.commit_turn_result(final_proposal)

        assert result["status"] == "completed"
        assert store.get_turn(turn["id"])["status"] == "completed"
        assert json.loads(store.get_turn(turn["id"])["usage_json"])["totalTokens"] == 5
    finally:
        store.close()


def test_python_owned_provider_secret_queue_and_notifications_are_durable(tmp_path: Path) -> None:
    store, session = make_store(tmp_path)
    try:
        first = store.create_provider(id="first", name="First", secret_value="secret")
        second = store.create_provider(id="second", name="Second")
        assert store.has_secret("secret:provider:first:api_key")
        assert store.get_secret("secret:provider:first:api_key") == "secret"
        assert store.reorder_providers(id="second", target_id="first", placement="before")
        assert [item["id"] for item in store.list_providers()] == ["second", "first"]

        queued = store.queue_push({
            "sessionId": session["id"], "principal": "user", "idempotencyKey": "q1",
            "content": "follow up", "permissionMode": "ask",
        })
        assert store.queue_push({
            "sessionId": session["id"], "principal": "user", "idempotencyKey": "q1",
            "content": "follow up", "permissionMode": "ask",
        })["id"] == queued["id"]
        assert store.queue_list(session["id"])[0]["content"] == "follow up"
        assert store.queue_remove(queued["id"])

        turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
        store.commit_turn_result(proposal(turn, status="completed"))
        inbox = store.list_notifications()
        assert inbox["unreadCount"] == 1
        notification_id = inbox["notifications"][0]["id"]
        assert store.mark_notification_read(notification_id)
        assert store.list_notifications(unread_only=True)["notifications"] == []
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


@pytest.mark.parametrize("is_error", [False, True])
def test_tool_transcript_survives_commit_retry_snapshot_and_restart(tmp_path: Path, is_error: bool) -> None:
    store, session = make_store(tmp_path)
    tool = {
        "id": "tool-1", "role": "tool", "toolCallId": "call-1", "toolName": "Read",
        "toolArgs": {"path": "README.md", "maxBytes": 16},
        "toolResult": {"content": "denied" if is_error else "hello", "truncated": False},
        "isError": is_error, "toolStatus": "error" if is_error else "success",
        "content": "denied" if is_error else "hello", "status": "complete",
    }
    turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
    result_proposal = proposal(turn)
    result_proposal["messages"].insert(1, tool)
    result = store.commit_turn_result(result_proposal)
    assert store.commit_turn_result(result_proposal) == result
    assert result["messages"][1] == tool
    store.close()
    reopened = HostStore(tmp_path / "host.sqlite")
    try:
        messages = [json.loads(row["message_json"]) for row in reopened.transcript(session["id"])]
        assert messages[1] == tool
        assert reopened.snapshot(session["id"], 0)["messages"] == messages
        assert json.loads(reopened.get_turn(turn["id"])["result_json"])["messages"][1] == tool
    finally:
        reopened.close()


@pytest.mark.parametrize("field", ["toolCallId", "toolName"])
def test_tool_transcript_requires_identity_and_rolls_back(tmp_path: Path, field: str) -> None:
    store, session = make_store(tmp_path)
    try:
        turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
        result = proposal(turn)
        tool = {"id": "tool-1", "role": "tool", "toolCallId": "call-1", "toolName": "Read"}
        del tool[field]
        result["messages"].insert(1, tool)
        with pytest.raises(ValueError, match=field):
            store.commit_turn_result(result)
        assert store.transcript(session["id"]) == []
        assert store.get_turn(turn["id"])["status"] == "running"
    finally:
        store.close()


def test_cancelled_inline_read_rolls_back_instead_of_recording_a_failed_read(tmp_path: Path) -> None:
    store, session = make_store(tmp_path)
    try:
        project = Path(str(session["project_root"]))
        (project / "README.md").write_text("fixture", encoding="utf-8")
        store.grant_capability(session["id"], str(project), "read", "workspace.read")
        turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
        checks = iter((False, True))

        with pytest.raises(InterruptedError):
            store.execute_read(
                session["id"], "read-cancelled", {"path": "README.md"}, "read-cancelled",
                turn_id=turn["id"], runtime_generation=turn["runtime_generation"],
                owner=turn["owner"], lease_token=turn["lease_token"],
                cancelled=lambda: next(checks),
            )

        assert not any(event["type"] == "audit.read" for event in store.events_after(session["id"], 0))
        assert store._connection.execute(
            "SELECT COUNT(*) FROM idempotency WHERE idempotency_key = 'read-cancelled'"
        ).fetchone()[0] == 0
    finally:
        store.close()


def test_transcript_and_snapshot_keep_turn_creation_order(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    store, session = make_store(tmp_path, now_ms=lambda: 1000)
    original_id = store._id
    turn_ids = iter(["turn_z", "turn_a"])
    monkeypatch.setattr(store, "_id", lambda prefix: next(turn_ids) if prefix == "turn" else original_id(prefix))
    expected = []
    try:
        for index in range(2):
            turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
            result = proposal(turn)
            for message in result["messages"]:
                message["id"] += f"-{index}"
            expected.extend(result["messages"])
            store.commit_turn_result(result)
        assert [json.loads(row["message_json"]) for row in store.transcript(session["id"])] == expected
        assert store.snapshot(session["id"], 0)["messages"] == expected
    finally:
        store.close()


def test_inflight_checkpoint_is_promoted_after_host_restart(tmp_path: Path) -> None:
    store, session = make_store(tmp_path)
    turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
    checkpoint = {
        "id": "assistant-stream",
        "role": "assistant",
        "content": "partial reply",
        "status": "streaming",
    }
    assert store.save_inflight_message(session["id"], turn["id"], checkpoint)
    store.close()

    reopened = HostStore(tmp_path / "host.sqlite")
    try:
        assert reopened.get_turn(turn["id"])["status"] == "interrupted"
        assert reopened.recover_inflight_messages() == 1
        messages = [json.loads(row["message_json"]) for row in reopened.transcript(session["id"])]
        assert messages == [{**checkpoint, "status": "aborted"}]
        assert reopened.recover_inflight_messages() == 0
    finally:
        reopened.close()


def test_final_message_only_clears_its_own_inflight_checkpoint(tmp_path: Path) -> None:
    store, session = make_store(tmp_path)
    try:
        old_turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
        old_message = {"id": "assistant-old", "role": "assistant", "content": "old", "status": "streaming"}
        store.save_inflight_message(session["id"], old_turn["id"], old_message)
        store.commit_turn_result({**proposal(old_turn), "messages": [
            {"id": "user-old", "role": "user", "content": "old", "status": "complete"},
            {**old_message, "status": "complete"},
        ]})
        new_turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
        new_message = {"id": "assistant-new", "role": "assistant", "content": "new", "status": "streaming"}
        store.save_inflight_message(session["id"], new_turn["id"], new_message)
        store.append_message(session["id"], {**old_message, "status": "complete"}, old_turn["id"])
        assert store.get_state_entry("session_inflight", session["id"])[0]
    finally:
        store.close()
