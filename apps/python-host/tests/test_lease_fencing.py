from __future__ import annotations

import json
from pathlib import Path

import pytest

from pi_host.store import HostStore


def make_store(tmp_path: Path, clock: list[int], *, lease_duration_ms: int = 10):
    project = tmp_path / "project"
    project.mkdir()
    (project / "read.txt").write_text("durable", encoding="utf-8")
    store = HostStore(
        tmp_path / "host.sqlite",
        now_ms=lambda: clock[0],
        lease_duration_ms=lease_duration_ms,
    )
    session = dict(store.create_session(str(project), "lease"))
    store.grant_capability(session["id"], str(project), "read", "workspace.read")
    return store, session, project


def proposal(turn: dict[str, object], text: str = "accepted") -> dict[str, object]:
    return {
        "turnId": turn["id"],
        "sessionId": turn["session_id"],
        "taskId": turn.get("task_id") or "",
        "runtimeGeneration": turn["runtime_generation"],
        "owner": turn["owner"],
        "leaseToken": turn["lease_token"],
        "status": "completed",
        "messages": [
            {"id": "user-1", "role": "user", "content": "hi", "status": "complete"},
            {"id": "assistant-1", "role": "assistant", "content": text, "status": "complete"},
        ],
        "usage": {"totalTokens": 2},
        "notification": {"kind": "turn", "unread": True},
    }


def test_renewal_is_scoped_to_turn_task_generation_and_rotates_token(tmp_path: Path) -> None:
    clock = [1_000]
    store, session, _ = make_store(tmp_path, clock, lease_duration_ms=10)
    try:
        turn = store.begin_turn(
            session["id"], runtime_generation=4, owner="electron-main", task_id="task-1"
        )
        old_token = turn["lease_token"]
        clock[0] = 1_005
        renewed = store.renew_turn_lease(
            turn["id"], session["id"], "task-1", 4, "electron-main", old_token
        )
        assert renewed["lease_token"] != old_token
        assert renewed["lease_expires_at_ms"] == 1_015

        with pytest.raises(PermissionError, match="TURN_LEASE"):
            store.renew_turn_lease(
                turn["id"], session["id"], "task-1", 4, "electron-main", old_token
            )
        with pytest.raises(PermissionError, match="TURN_TASK"):
            store.renew_turn_lease(
                turn["id"], session["id"], "other-task", 4, "electron-main", renewed["lease_token"]
            )
        with pytest.raises(PermissionError, match="RUNTIME_GENERATION"):
            store.renew_turn_lease(
                turn["id"], session["id"], "task-1", 5, "electron-main", renewed["lease_token"]
            )
    finally:
        store.close()


def test_expiry_fences_late_toolcall_and_result_and_reports_interrupted(tmp_path: Path) -> None:
    clock = [2_000]
    store, session, project = make_store(tmp_path, clock, lease_duration_ms=10)
    try:
        turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
        clock[0] = 2_011
        with pytest.raises(PermissionError, match="LEASE_EXPIRED"):
            store.execute_read(
                session["id"],
                "late-tool",
                {"path": "read.txt"},
                "late-tool-key",
                turn_id=turn["id"],
                runtime_generation=turn["runtime_generation"],
                owner=turn["owner"],
                lease_token=turn["lease_token"],
            )
        assert store.get_turn(turn["id"])["status"] == "interrupted"
        with pytest.raises(PermissionError, match="TURN_INTERRUPTED"):
            store.commit_turn_result(proposal(turn))

        snapshot = store.snapshot(session["id"], 0)
        assert snapshot["turns"][0]["status"] == "interrupted"
        interrupted = [json.loads(event["payload_json"]) for event in snapshot["events"]]
        assert any(payload.get("reason") == "lease_expired" for payload in interrupted)
        assert any(event["type"] == "turn.interrupted" and event["terminal"] for event in snapshot["events"])
        assert project.exists()
    finally:
        store.close()


def test_reconnect_requires_durable_owner_and_cannot_adopt_after_restart(tmp_path: Path) -> None:
    clock = [3_000]
    store, session, _ = make_store(tmp_path, clock, lease_duration_ms=10)
    turn = store.begin_turn(session["id"], runtime_generation=8, owner="electron-main")
    try:
        reconnected = store.reconnect_turn(
            turn["id"], session["id"], "", 8, "electron-main", turn["lease_token"]
        )
        assert reconnected["lease_token"] != turn["lease_token"]
        with pytest.raises(PermissionError, match="TURN_LEASE"):
            store.reconnect_turn(
                turn["id"], session["id"], "", 8, "electron-main", turn["lease_token"]
            )
    finally:
        store.close()

    restarted = HostStore(tmp_path / "host.sqlite", now_ms=lambda: clock[0], lease_duration_ms=10)
    try:
        assert restarted.get_turn(turn["id"])["status"] == "interrupted"
        with pytest.raises(PermissionError, match="TURN_INTERRUPTED"):
            restarted.reconnect_turn(
                turn["id"], session["id"], "", 8, "electron-main", reconnected["lease_token"]
            )
        replacement = restarted.begin_turn(session["id"], runtime_generation=9, owner="electron-main")
        with pytest.raises(PermissionError, match="TURN_INTERRUPTED"):
            restarted.commit_turn_result(proposal(turn, text="stale"))
        result = restarted.commit_turn_result(proposal(replacement, text="fresh"))
        assert result["status"] == "completed"
        assert [event["type"] for event in restarted.events_after(session["id"], 0)] == [
            "session.created",
            "capability.granted",
            "turn.started",
            "turn.reconnected",
            "turn.interrupted",
            "turn.started",
            "turn.completed",
        ]
    finally:
        restarted.close()
