from __future__ import annotations

import asyncio
import sqlite3
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from tempfile import TemporaryDirectory

import grpc
import pytest

from agent_host.v1 import host_pb2 as pb
from agent_host.v1 import host_pb2_grpc
from pi_host.server import serve
from pi_host.store import HostStore

TOKEN = "1" * 64
AUTH = (("x-pi-host-token", TOKEN),)


@asynccontextmanager
async def running_host(root: Path):
    socket = str(root / "host.sock")
    task = asyncio.create_task(serve(socket, str(root / "host.sqlite"), TOKEN))
    channel = grpc.aio.insecure_channel(f"unix://{socket}")
    try:
        await asyncio.wait_for(channel.channel_ready(), 3)
        yield host_pb2_grpc.HostControlStub(channel)
    finally:
        await channel.close()
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task


def test_scheduled_task_crud_and_validation():
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        store = HostStore(root / "host.sqlite")

        # Prompt required
        with pytest.raises(ValueError, match="prompt required"):
            store.create_scheduled_task({"prompt": ""})

        # Create manual task
        task = store.create_scheduled_task({
            "title": "My Task",
            "prompt": "Echo hello",
            "cadence": "manual",
        })
        assert task["id"] is not None
        assert task["title"] == "My Task"
        assert task["prompt"] == "Echo hello"
        assert task["cadence"] == "manual"
        assert task["enabled"] is True
        assert task["schedule"] is None
        assert task["next_run_at"] is None

        # Interval task requires intervalMinutes
        with pytest.raises(ValueError, match="interval schedule requires intervalMinutes"):
            store.create_scheduled_task({
                "prompt": "Interval test",
                "cadence": "interval",
                "schedule": {"hour": 10, "minute": 0, "weekday": 0},
            })

        # Interval task with valid interval
        interval_task = store.create_scheduled_task({
            "prompt": "Interval test",
            "cadence": "interval",
            "schedule": {"hour": 10, "minute": 0, "weekday": 0, "intervalMinutes": 15},
        }, now_ms=1000)
        assert interval_task["cadence"] == "interval"
        assert interval_task["next_run_at"] is not None

        # Hourly task
        hourly_task = store.create_scheduled_task({
            "prompt": "Hourly test",
            "cadence": "hourly",
            "schedule": {"hour": 0, "minute": 0, "weekday": 0},
        }, now_ms=1000)
        assert hourly_task["cadence"] == "hourly"

        # Daily task
        daily_task = store.create_scheduled_task({
            "prompt": "Daily test",
            "cadence": "daily",
            "schedule": {"hour": 14, "minute": 30, "weekday": 0},
        }, now_ms=1700000000000)
        assert daily_task["cadence"] == "daily"
        assert daily_task["next_run_at"] is not None

        # List tasks
        all_tasks = store.list_scheduled_tasks()
        assert len(all_tasks) == 4

        # Update task
        updated = store.update_scheduled_task({
            "id": task["id"],
            "title": "Renamed Task",
            "enabled": False,
        })
        assert updated is not None
        assert updated["title"] == "Renamed Task"
        assert updated["enabled"] is False

        # Delete task
        assert store.delete_scheduled_task(task["id"]) is True
        assert store.get_scheduled_task(task["id"]) is None


def test_update_rejects_corrupt_scheduled_config_without_writing():
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        store = HostStore(root / "host.sqlite", now_ms=lambda: 1900000000000)
        task = store.create_scheduled_task({"prompt": "Keep me", "cadence": "manual"})
        with sqlite3.connect(root / "host.sqlite") as connection:
            connection.execute(
                "UPDATE scheduled_tasks SET config_json = ? WHERE id = ?",
                ("not-json", task["id"]),
            )
        with pytest.raises(ValueError, match="corrupt"):
            store.update_scheduled_task({"id": task["id"], "title": "Renamed"})
        with sqlite3.connect(root / "host.sqlite") as connection:
            connection.row_factory = sqlite3.Row
            row = connection.execute(
                "SELECT title, config_json FROM scheduled_tasks WHERE id = ?",
                (task["id"],),
            ).fetchone()
        assert row["title"] != "Renamed"
        assert row["config_json"] == "not-json"


def test_reschedule_leaves_corrupt_scheduled_config_untouched():
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        store = HostStore(root / "host.sqlite", now_ms=lambda: 1900000000000)
        task = store.create_scheduled_task({
            "prompt": "Keep me",
            "cadence": "hourly",
            "schedule": {"hour": 0, "minute": 0, "weekday": 0},
        })
        with sqlite3.connect(root / "host.sqlite") as connection:
            connection.execute(
                "UPDATE scheduled_tasks SET config_json = ? WHERE id = ?",
                ("not-json", task["id"]),
            )
        store.reschedule_task(task["id"], 1900000000000)
        with sqlite3.connect(root / "host.sqlite") as connection:
            connection.row_factory = sqlite3.Row
            row = connection.execute(
                "SELECT config_json FROM scheduled_tasks WHERE id = ?",
                (task["id"],),
            ).fetchone()
        assert row["config_json"] == "not-json"


def test_legacy_scheduled_tasks_import_is_idempotent():
    with TemporaryDirectory() as tmp:
        store = HostStore(Path(tmp) / "host.sqlite", now_ms=lambda: 1900000000000)
        legacy = {
            "id": "legacy-task",
            "title": "Legacy task",
            "prompt": "Review the project",
            "cadence": "weekly",
            "enabled": False,
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-02T00:00:00Z",
            "lastRunAt": "2026-01-03T00:00:00Z",
            "configJson": {
                "schedule": {"hour": 9, "minute": 30, "weekday": 1},
                "permissionMode": "auto",
                "sessionMode": "reuse",
            },
        }

        assert store._desktop_rpc("scheduled.import", {"tasks": [legacy]}) == {"imported": 1}
        assert store._desktop_rpc("scheduled.import", {"tasks": [legacy]}) == {"imported": 0}
        task = store.get_scheduled_task("legacy-task")
        assert task is not None
        assert task["enabled"] is False
        assert task["schedule"] == {"hour": 9, "minute": 30, "weekday": 1, "weekdays": None}
        assert task["permission_mode"] == "auto"
        assert task["session_mode"] == "reuse"
        assert task["created_at"] == "2026-01-01T00:00:00Z"
        assert task["last_run_at"] == "2026-01-03T00:00:00Z"


def test_contract_mode_rejected():
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        store = HostStore(root / "host.sqlite")
        task = store.create_scheduled_task({
            "prompt": "Plan task",
            "cadence": "manual",
            "mode": "plan",
        })
        with pytest.raises(ValueError, match="PLAN_REQUIRES_INTERACTIVE_SESSION"):
            store.run_scheduled_task(task["id"])


def test_run_lifecycle_and_non_repetition():
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        store = HostStore(root / "host.sqlite")
        task = store.create_scheduled_task({
            "prompt": "Run me",
            "cadence": "manual",
            "permissionMode": "auto",
        })
        task_id = task["id"]

        # First run
        run = store.run_scheduled_task(task_id, automatic=False)
        session_id = run["session_id"]
        run_id = run["run_id"]
        assert session_id is not None
        assert run_id is not None
        assert store.is_scheduled_task_running(task_id) is True

        # Concurrent run is rejected
        with pytest.raises(ValueError, match="SCHEDULE_ALREADY_RUNNING"):
            store.run_scheduled_task(task_id, automatic=False)

        # Deleting running task is rejected
        with pytest.raises(ValueError, match="cannot delete a running task"):
            store.delete_scheduled_task(task_id)

        # Check session has scheduled_run marked
        session = store.get_session(session_id)
        assert session["scheduled_run"] == 1
        assert session["permission_mode"] == "auto"

        # Finish run
        assert store.finish_scheduled_task_run(run_id, status="completed") is True
        assert store.is_scheduled_task_running(task_id) is False

        # Second finish on finished run is no-op
        assert store.finish_scheduled_task_run(run_id, status="completed") is False

        # Runs list
        runs = store.list_scheduled_task_runs(task_id=task_id)
        assert len(runs) == 1
        assert runs[0]["status"] == "completed"
        assert runs[0]["session_id"] == session_id


def test_reusable_session_mode():
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        store = HostStore(root / "host.sqlite")
        task = store.create_scheduled_task({
            "prompt": "Reuse conversation",
            "cadence": "manual",
            "sessionMode": "reuse",
        })
        task_id = task["id"]

        # First run creates fresh session
        run1 = store.run_scheduled_task(task_id)
        sess1 = run1["session_id"]
        store.finish_scheduled_task_run(run1["run_id"], status="completed")

        # Second run reuses sess1
        run2 = store.run_scheduled_task(task_id)
        sess2 = run2["session_id"]
        assert sess2 == sess1
        store.finish_scheduled_task_run(run2["run_id"], status="completed")

        # If sess1 is soft deleted, third run creates a new session
        store.delete_session(sess1, mode="trash")
        run3 = store.run_scheduled_task(task_id)
        sess3 = run3["session_id"]
        assert sess3 != sess1
        store.finish_scheduled_task_run(run3["run_id"], status="completed")


def test_due_and_automatic_execution():
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        store = HostStore(root / "host.sqlite")
        now = 1000000
        task = store.create_scheduled_task({
            "prompt": "Due task",
            "cadence": "interval",
            "schedule": {"hour": 0, "minute": 0, "weekday": 0, "intervalMinutes": 10},
        }, now_ms=now)
        task_id = task["id"]

        # Not due yet (nextRun is now + 10 mins = 1600000)
        assert store.get_due_scheduled_tasks(now_ms=now) == []

        # Automatic run when not due fails
        with pytest.raises(ValueError, match="SCHEDULE_NOT_DUE"):
            store.run_scheduled_task(task_id, automatic=True, now_ms=now)

        # When due (now_ms = 1600000)
        due_time = 1600000
        assert store.get_due_scheduled_tasks(now_ms=due_time) == [task_id]

        # Automatic run succeeds and reschedules
        run = store.run_scheduled_task(task_id, automatic=True, now_ms=due_time)
        assert run["run_id"] is not None
        store.finish_scheduled_task_run(run["run_id"])

        # Missed by >90 seconds: automatically rescheduled, not returned as due
        missed_time = due_time + 10 * 60 * 1000 + 100_000
        due_after_miss = store.get_due_scheduled_tasks(now_ms=missed_time)
        assert task_id not in due_after_miss


def test_startup_interruption_recovery():
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        db_path = root / "recovery.db"
        store = HostStore(db_path)

        task = store.create_scheduled_task({
            "prompt": "Orphaned run task",
            "cadence": "hourly",
            "schedule": {"hour": 0, "minute": 0, "weekday": 0},
        }, now_ms=1000)
        task_id = task["id"]

        # Start a run that is never finished
        run = store.run_scheduled_task(task_id, now_ms=1000)
        run_id = run["run_id"]
        assert store.is_scheduled_task_running(task_id) is True
        store.close()

        # Re-open database (simulating restart)
        store2 = HostStore(db_path)
        assert store2.is_scheduled_task_running(task_id) is False
        runs = store2.list_scheduled_task_runs(task_id=task_id)
        assert len(runs) == 1
        assert runs[0]["status"] == "aborted"
        assert runs[0]["error_code"] == "INTERRUPTED"

        # Task was rescheduled from restart time
        t2 = store2.get_scheduled_task(task_id)
        assert t2 is not None
        assert t2["next_run_at"] is not None
        store2.close()


def test_grpc_scheduled_task_lifecycle():
    async def run():
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            async with running_host(root) as client:
                # 1. Create
                create_req = pb.CreateScheduledTaskRequest(
                    title="gRPC Task",
                    prompt="Run via gRPC",
                    cadence="interval",
                    schedule=pb.ScheduleProto(
                        hour=0,
                        minute=0,
                        weekday=0,
                        interval_minutes=15,
                    ),
                    permission_mode="auto",
                )
                create_res = await client.CreateScheduledTask(create_req, metadata=AUTH)
                task_id = create_res.task.id
                assert task_id != ""
                assert create_res.task.title == "gRPC Task"
                assert create_res.task.permission_mode == "auto"

                # 2. List
                list_res = await client.ListScheduledTasks(pb.ListScheduledTasksRequest(), metadata=AUTH)
                assert len(list_res.tasks) == 1
                assert list_res.tasks[0].id == task_id

                # 3. Update
                update_req = pb.UpdateScheduledTaskRequest(
                    id=task_id,
                    title="Updated gRPC Task",
                )
                update_res = await client.UpdateScheduledTask(update_req, metadata=AUTH)
                assert update_res.task.title == "Updated gRPC Task"

                # 4. Run
                run_res = await client.RunScheduledTask(
                    pb.RunScheduledTaskRequest(id=task_id, automatic=False),
                    metadata=AUTH,
                )
                session_id = run_res.session_id
                run_id = run_res.run_id
                assert session_id != ""
                assert run_id != ""

                # 5. Finish Run
                finish_res = await client.FinishScheduledTaskRun(
                    pb.FinishScheduledTaskRunRequest(run_id=run_id, status="completed"),
                    metadata=AUTH,
                )
                assert finish_res.ok is True

                # 6. List Runs
                runs_res = await client.ListScheduledTaskRuns(
                    pb.ListScheduledTaskRunsRequest(task_id=task_id),
                    metadata=AUTH,
                )
                assert len(runs_res.runs) == 1
                assert runs_res.runs[0].status == "completed"

                # 7. Delete
                del_res = await client.DeleteScheduledTask(
                    pb.DeleteScheduledTaskRequest(id=task_id),
                    metadata=AUTH,
                )
                assert del_res.ok is True

    asyncio.run(run())
