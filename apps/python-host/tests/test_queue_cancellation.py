from __future__ import annotations

from pathlib import Path

import pytest

from pi_host.store import HostStore, MAX_QUEUED_TURNS_PER_SESSION


def make_store(tmp_path: Path, clock: list[int] | None = None) -> tuple[HostStore, dict]:
    project = tmp_path / "project"
    project.mkdir()
    store = HostStore(tmp_path / "host.sqlite", now_ms=(lambda: clock[0]) if clock else None)
    session = dict(store.create_session(str(project), "queue"))
    return store, session


def cancellation_proposal(turn: dict[str, object]) -> dict[str, object]:
    return {
        "turnId": turn["id"],
        "sessionId": turn["session_id"],
        "taskId": turn.get("task_id") or "",
        "runtimeGeneration": turn["runtime_generation"],
        "owner": turn["owner"],
        "leaseToken": turn["lease_token"],
        "status": "cancelled",
        "messages": [
            {"id": "user-1", "role": "user", "content": "stop", "status": "complete"},
            {"id": "assistant-1", "role": "assistant", "content": "stopped", "status": "error"},
        ],
        "errorCode": "USER_CANCELLED",
    }


def test_fifo_queue_is_bounded_and_requires_explicit_dispatch(tmp_path: Path) -> None:
    store, session = make_store(tmp_path)
    try:
        first = store.enqueue_turn(
            session["id"], runtime_generation=1, owner="electron-main", task_id="one"
        )
        second = store.enqueue_turn(
            session["id"], runtime_generation=1, owner="electron-main", task_id="two"
        )
        assert (first["status"], first["queue_position"]) == ("queued", 1)
        assert (second["status"], second["queue_position"]) == ("queued", 2)

        started = store.start_next_turn(
            session["id"], runtime_generation=1, owner="electron-main"
        )
        assert started["id"] == first["id"]
        assert started["status"] == "running"
        with pytest.raises(RuntimeError, match="TURN_BUSY"):
            store.start_next_turn(session["id"], runtime_generation=1, owner="electron-main")
        with pytest.raises(RuntimeError, match="TURN_BUSY"):
            store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")

        store.commit_turn_result(cancellation_proposal({**started, "status": "running"}) | {"status": "completed"})
        next_turn = store.start_next_turn(
            session["id"], runtime_generation=1, owner="electron-main"
        )
        assert next_turn["id"] == second["id"]
        assert next_turn["status"] == "running"

        for index in range(MAX_QUEUED_TURNS_PER_SESSION):
            store.enqueue_turn(
                session["id"], runtime_generation=1, owner="electron-main", task_id=f"queued-{index}"
            )
        with pytest.raises(RuntimeError, match="TURN_QUEUE_FULL"):
            store.enqueue_turn(session["id"], runtime_generation=1, owner="electron-main")
    finally:
        store.close()


def test_queued_cancel_is_idempotent_and_never_dispatches(tmp_path: Path) -> None:
    store, session = make_store(tmp_path)
    try:
        queued = store.enqueue_turn(
            session["id"], runtime_generation=4, owner="electron-main", idempotency_key="enqueue-1"
        )
        assert store.enqueue_turn(
            session["id"], runtime_generation=4, owner="electron-main", idempotency_key="enqueue-1"
        ) == queued
        with pytest.raises(RuntimeError, match="IDEMPOTENCY_CONFLICT"):
            store.enqueue_turn(
                session["id"], runtime_generation=4, owner="electron-main",
                task_id="changed", idempotency_key="enqueue-1",
            )

        canceled = store.cancel_turn(
            queued["id"], session["id"], runtime_generation=4, owner="electron-main",
            idempotency_key="cancel-1",
        )
        assert canceled["status"] == "cancelled"
        assert not canceled["cancellationRequested"]
        assert store.cancel_turn(
            queued["id"], session["id"], runtime_generation=4, owner="electron-main",
            idempotency_key="cancel-1",
        ) == canceled
        assert not store.start_next_turn(
            session["id"], runtime_generation=4, owner="electron-main", idempotency_key="start-1"
        )["found"]
        assert store.get_turn(queued["id"])["status"] == "cancelled"
        assert [event["type"] for event in store.events_after(session["id"], 0)] == [
            "session.created", "turn.queued", "turn.cancelled"
        ]
    finally:
        store.close()


def test_active_cancel_wins_over_late_success_and_commits_cancelled_result(tmp_path: Path) -> None:
    store, session = make_store(tmp_path)
    try:
        turn = store.begin_turn(
            session["id"], runtime_generation=5, owner="electron-main", idempotency_key="begin-1"
        )
        requested = store.cancel_turn(
            turn["id"], session["id"], runtime_generation=5, owner="electron-main",
            lease_token=turn["lease_token"], idempotency_key="cancel-1",
        )
        assert requested["status"] == "cancellation_requested"
        assert requested["cancellationRequested"]
        assert store.cancel_turn(
            turn["id"], session["id"], runtime_generation=5, owner="electron-main",
            lease_token=turn["lease_token"], idempotency_key="cancel-1",
        ) == requested

        with pytest.raises(PermissionError, match="TURN_CANCELLED"):
            store.commit_turn_result({
                **cancellation_proposal(turn),
                "status": "completed",
                "messages": [
                    {"id": "user-1", "role": "user", "content": "late", "status": "complete"},
                    {"id": "assistant-1", "role": "assistant", "content": "late", "status": "complete"},
                ],
            })
        result = store.commit_turn_result(cancellation_proposal(turn))
        assert result["status"] == "cancelled"
        assert store.commit_turn_result(cancellation_proposal(turn)) == result
        assert store.cancel_turn(
            turn["id"], session["id"], runtime_generation=5, owner="electron-main",
            idempotency_key="cancel-after-terminal",
        )["status"] == "cancelled"
        assert [event["type"] for event in store.events_after(session["id"], 0)] == [
            "session.created", "turn.started", "turn.cancel_requested", "turn.cancelled"
        ]
    finally:
        store.close()


def test_cancelled_result_cannot_bypass_expired_running_lease(tmp_path: Path) -> None:
    clock = [100]
    store, session = make_store(tmp_path, clock)
    store._lease_duration_ms = 10
    try:
        turn = store.begin_turn(session["id"], runtime_generation=7, owner="electron-main")
        clock[0] = 111
        with pytest.raises(PermissionError, match="LEASE_EXPIRED"):
            store.commit_turn_result(cancellation_proposal(turn))
        assert store.get_turn(turn["id"])["status"] == "interrupted"
    finally:
        store.close()


def test_requested_cancellation_can_commit_after_lease_expiry(tmp_path: Path) -> None:
    clock = [100]
    store, session = make_store(tmp_path, clock)
    store._lease_duration_ms = 10
    try:
        turn = store.begin_turn(session["id"], runtime_generation=8, owner="electron-main")
        store.cancel_turn(
            turn["id"], session["id"], runtime_generation=8, owner="electron-main",
            lease_token=turn["lease_token"], idempotency_key="cancel-expired",
        )
        clock[0] = 111
        result = store.commit_turn_result(cancellation_proposal(turn))
        assert result["status"] == "cancelled"
    finally:
        store.close()


def test_cancel_idempotency_key_is_bound_to_active_lease(tmp_path: Path) -> None:
    store, session = make_store(tmp_path)
    try:
        turn = store.begin_turn(session["id"], runtime_generation=9, owner="electron-main")
        store.cancel_turn(
            turn["id"], session["id"], runtime_generation=9, owner="electron-main",
            lease_token=turn["lease_token"], idempotency_key="cancel-lease",
        )
        with pytest.raises(RuntimeError, match="IDEMPOTENCY_CONFLICT"):
            store.cancel_turn(
                turn["id"], session["id"], runtime_generation=9, owner="electron-main",
                lease_token="stale-lease", idempotency_key="cancel-lease",
            )
    finally:
        store.close()


def test_restart_keeps_queue_dormant_and_fences_active_cancellation(tmp_path: Path) -> None:
    clock = [100]
    store, session = make_store(tmp_path, clock)
    active = store.begin_turn(session["id"], runtime_generation=6, owner="electron-main")
    queued = store.enqueue_turn(session["id"], runtime_generation=6, owner="electron-main")
    store.close()

    restarted = HostStore(tmp_path / "host.sqlite", now_ms=lambda: clock[0])
    try:
        assert restarted.get_turn(active["id"])["status"] == "interrupted"
        assert restarted.get_turn(queued["id"])["status"] == "queued"
        assert restarted.start_next_turn(
            session["id"], runtime_generation=6, owner="electron-main"
        )["id"] == queued["id"]
    finally:
        restarted.close()
