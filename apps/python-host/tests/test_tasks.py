from pathlib import Path
import sqlite3

import pytest

from pi_host.store import HostStore
from test_lease_fencing import proposal


def setup_task(tmp_path: Path, clock: list[int]):
    project = tmp_path / "project"
    project.mkdir()
    (project / "read.txt").write_text("child read", encoding="utf-8")
    store = HostStore(tmp_path / "host.sqlite", now_ms=lambda: clock[0], lease_duration_ms=100)
    session = store.create_session(str(project), "parent")
    store.grant_capability(session["id"], str(project), "read", "workspace.read")
    turn = store.begin_turn(session["id"], runtime_generation=2, owner="main")
    task = store.begin_task(turn["id"], session["id"], "child", "task-call", 2, "main", turn["lease_token"])
    return store, session, turn, task


def lease(task):
    return (task["turn_id"], task["session_id"], task["id"], task["runtime_generation"],
            task["owner"], task["lease_token"])


def read(store, task, key="read"):
    return store.execute_read(
        task["session_id"], key, {"path": "read.txt"}, key,
        turn_id=task["turn_id"], task_id=task["id"],
        runtime_generation=task["runtime_generation"],
        owner=task["owner"], lease_token=task["lease_token"],
    )


def test_task_read_scope_lease_limit_and_parent_authority(tmp_path):
    clock = [1000]
    store, session, turn, task = setup_task(tmp_path, clock)
    try:
        assert len(store.list_sessions()) == 1
        assert read(store, task)["content"][0]["text"] == "child read"
        with pytest.raises(OverflowError, match="TASK_LIMIT"):
            store.begin_task(turn["id"], session["id"], "second", "second", 2, "main", turn["lease_token"])
        assert store.begin_task(turn["id"], session["id"], "child", "task-call", 2, "main", turn["lease_token"]) == task
        with pytest.raises(PermissionError):
            store.commit_turn_result(proposal({**turn, "lease_token": task["lease_token"]}))
        with pytest.raises(PermissionError, match="TASKS_ACTIVE"):
            store.commit_turn_result(proposal(turn))
        other = store.create_session(str(tmp_path), "other scope")
        with pytest.raises(KeyError):
            read(store, {**task, "session_id": other["id"]}, "foreign")
        with pytest.raises(PermissionError, match="TASK_LEASE"):
            read(store, {**task, "owner": "main"}, "owner")
        renewed = store.renew_task_lease(*lease(task))
        assert renewed["lease_token"] != task["lease_token"]
        with pytest.raises(PermissionError, match="TASK_LEASE"):
            read(store, task, "stale")
        completed = store.commit_task_result(*lease(renewed), "completed", "child read")
        assert store.commit_task_result(*lease(renewed), "completed", "child read") == completed
        assert store.commit_turn_result(proposal(turn))["status"] == "completed"
        snapshot = store.snapshot(session["id"], 0)
        assert snapshot["tasks"][0]["report"] == "child read"
        assert any(row["type"] == "task.completed" and row["terminal"] for row in snapshot["events"])
    finally:
        store.close()


@pytest.mark.parametrize("status", ["completed", "error"])
def test_task_terminal_results_and_restart(tmp_path, status):
    clock = [1000]
    store, session, turn, task = setup_task(tmp_path, clock)
    result = store.commit_task_result(*lease(task), status, "report", "FIXTURE" if status == "error" else "")
    store.close()
    store = HostStore(tmp_path / "host.sqlite", now_ms=lambda: clock[0])
    try:
        assert store.get_task(session["id"], task["id"])["status"] == status
        assert store.commit_task_result(*lease(task), status, "report", result["error_code"]) == result
        assert store.get_turn(turn["id"])["status"] == "interrupted"
    finally:
        store.close()


def test_parent_cancellation_fences_child_then_requires_cleanup(tmp_path):
    store, session, turn, task = setup_task(tmp_path, [1000])
    try:
        store.cancel_turn(turn["id"], session["id"], runtime_generation=2, owner="main", lease_token=turn["lease_token"])
        assert store.get_task(session["id"], "child")["status"] == "cancellation_requested"
        with pytest.raises(PermissionError):
            read(store, task, "late-read")
        with pytest.raises(PermissionError):
            read(store, task)
        with pytest.raises(PermissionError):
            store.commit_task_result(*lease(task), "completed", "late")
        store.commit_task_result(*lease(task), "cancelled", "", "PARENT_CANCELLED")
        assert store.commit_turn_result({**proposal(turn), "status": "cancelled"})["status"] == "cancelled"
    finally:
        store.close()


@pytest.mark.parametrize("fence", ["restart", "expiry", "generation"])
def test_stale_task_cannot_read_or_publish_after_fence(tmp_path, fence):
    clock = [1000]
    store, session, turn, task = setup_task(tmp_path, clock)
    if fence == "restart":
        store.close()

        store = HostStore(tmp_path / "host.sqlite", now_ms=lambda: clock[0])
    elif fence == "generation":
        store.begin_turn(session["id"], runtime_generation=3, owner="main")
    else:
        clock[0] += 101
    try:
        with pytest.raises(PermissionError):
            read(store, task, "stale")
        with pytest.raises(PermissionError):
            store.commit_task_result(*lease(task), "completed", "stale")
        assert store.get_task(session["id"], "child")["status"] == "interrupted"
    finally:
        store.close()

def test_version_five_upgrade_preserves_session_transcript_and_admits_task(tmp_path):
    project = tmp_path / "project"
    project.mkdir()
    database = tmp_path / "host.sqlite"
    store = HostStore(database)
    session = store.create_session(str(project), "existing session")
    turn = store.begin_turn(session["id"], runtime_generation=1, owner="main")
    store.commit_turn_result(proposal(turn))
    original = store.snapshot(session["id"], 0)
    store.close()
    with sqlite3.connect(database) as connection:
        connection.execute("DROP TABLE tasks")
        connection.execute("PRAGMA user_version = 5")
    reopened = HostStore(database)
    try:
        upgraded = reopened.snapshot(session["id"], 0)
        assert upgraded["messages"] == original["messages"]
        assert upgraded["session"] == original["session"]
        assert upgraded["tasks"] == []
        admitted = reopened.begin_turn(session["id"], runtime_generation=2, owner="main")
        task = reopened.begin_task(admitted["id"], session["id"], "child", "task-call",
                                   2, "main", admitted["lease_token"])
        assert task["session_id"] == session["id"]
    finally:
        reopened.close()
