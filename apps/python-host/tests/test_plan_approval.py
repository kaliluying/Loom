import asyncio
import json
from contextlib import asynccontextmanager, suppress
from datetime import datetime
from pathlib import Path
from tempfile import TemporaryDirectory

import grpc
import pytest

from agent_host.v1 import host_pb2 as pb
from agent_host.v1 import host_pb2_grpc
from pi_host.server import serve
from pi_host.plans import _plan_filename, _title_slug
from pi_host.store import PLAN_APPROVAL_TIMEOUT_MS, HostStore

TOKEN = "1" * 64
AUTH = (("x-pi-host-token", TOKEN),)


@asynccontextmanager
async def running_host(root):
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


def test_title_slug_and_filename():
    now = datetime(2026, 10, 31, 14, 30)
    filename = _plan_filename("plan", "Build API / v2", now, 1)
    assert filename.startswith("build-api-v2-")
    assert filename.endswith(".md")
    assert filename == "build-api-v2-20261031-1430.md"

    assert _title_slug("中文 / ???", "plan") == "中文"
    assert _title_slug("中文 / ???", "goal") == "中文"
    assert _plan_filename("plan", "中文审批卡片", now, 1).startswith("中文审批卡片-")
    assert _plan_filename("plan", "test", now, 2) == "test-20261031-1430-2.md"


def test_enter_plan_mode_and_turn_staleness():
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        store = HostStore(root / "host.sqlite")
        session = store.create_session(str(root), "Test Session")
        assert session["mode"] == "agent"

        turn = store.begin_turn(session["id"], runtime_generation=1, owner="test-owner")

        # Stale turn fails
        with pytest.raises(ValueError, match="PLAN_APPROVAL_STALE"):
            store.enter_plan_mode(session["id"], "non-existent-turn", "call-1")

        # Enter plan mode succeeds
        result = store.enter_plan_mode(session["id"], turn["id"], "call-1", "plan")
        assert result["ok"] is True
        assert result["state"] == "plan"

        updated = store.get_session(session["id"])
        assert updated["mode"] == "plan"

        # Already active fails
        with pytest.raises(ValueError, match="PLAN_ALREADY_ACTIVE"):
            store.enter_plan_mode(session["id"], turn["id"], "call-2", "plan")


def test_submit_plan_artifact_creation_and_rejection():
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        store = HostStore(root / "host.sqlite")
        session = store.create_session(str(root), "Test Session")
        turn = store.begin_turn(session["id"], runtime_generation=1, owner="test-owner")
        store.enter_plan_mode(session["id"], turn["id"], "enter-call", "plan")

        markdown_content = "# Refactor Plan\n\n1. Step one\n2. Step two"
        proposal = store.submit_plan(
            session["id"],
            turn["id"],
            "submit-call",
            "plan",
            "Refactor Architecture",
            markdown_content,
            "Proceed with refactor?",
        )

        assert proposal["status"] == "pending"
        assert proposal["title"] == "Refactor Architecture"
        assert proposal["artifact"] is not None
        rel_path = proposal["artifact"]["relative_path"]
        assert rel_path.startswith(".pi/plan/")
        disk_file = root / rel_path
        assert disk_file.is_file()
        assert disk_file.read_text(encoding="utf-8") == markdown_content

        # Double submission is rejected
        with pytest.raises(ValueError, match="PLAN_ALREADY_PENDING"):
            store.submit_plan(
                session["id"],
                turn["id"],
                "submit-call-2",
                "plan",
                "Second Plan",
                "Markdown",
                "Proceed?",
            )

        # Resolve plan: Reject
        resolution = store.resolve_plan(
            proposal["id"],
            session["id"],
            turn["id"],
            "submit-call",
            "reject",
        )
        assert resolution["ok"] is True
        assert resolution["proposal"]["status"] == "rejected"
        assert resolution["execution"] is None

        # Idempotent rejection
        idempotent = store.resolve_plan(
            proposal["id"],
            session["id"],
            turn["id"],
            "submit-call",
            "reject",
        )
        assert idempotent["proposal"]["status"] == "rejected"

        # Conflict on approving a rejected proposal
        with pytest.raises(ValueError, match="PLAN_APPROVAL_CONFLICT"):
            store.resolve_plan(
                proposal["id"],
                session["id"],
                turn["id"],
                "submit-call",
                "approve",
                target_permission_mode="auto",
            )


def test_resolve_plan_approve_and_single_execution():
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        store = HostStore(root / "host.sqlite")
        session = store.create_session(str(root), "Test Session")
        turn = store.begin_turn(session["id"], runtime_generation=1, owner="test-owner")
        store.enter_plan_mode(session["id"], turn["id"], "enter-call", "plan")

        markdown = "# Approved Plan"
        proposal = store.submit_plan(
            session["id"],
            turn["id"],
            "submit-call",
            "plan",
            "Approved Plan",
            markdown,
            "Ready?",
        )

        # Approve
        res = store.resolve_plan(
            proposal["id"],
            session["id"],
            turn["id"],
            "submit-call",
            "approve",
            target_permission_mode="auto",
        )
        assert res["ok"] is True
        assert res["proposal"]["status"] == "approved"
        assert res["execution"] is not None
        assert res["execution"]["state"] == "queued"
        execution_id = res["execution"]["id"]

        # Session mode reverted to agent with permission_mode auto
        updated_session = store.get_session(session["id"])
        assert updated_session["mode"] == "agent"
        assert updated_session["permission_mode"] == "auto"

        # Queued executions list
        queued = store.list_queued_plan_executions(session["id"])
        assert len(queued) == 1
        assert queued[0]["id"] == execution_id

        # Claim execution (CAS queued -> running)
        claimed = store.claim_plan_execution(execution_id)
        assert claimed["execution"]["state"] == "running"

        # Stale claim fails
        with pytest.raises(ValueError, match="PLAN_EXECUTION_STALE"):
            store.claim_plan_execution(execution_id)

        # Finish execution (CAS running -> completed)
        finished = store.finish_plan_execution(execution_id, "completed")
        assert finished["execution"]["state"] == "completed"

        # Second finish with same status is idempotent
        assert store.finish_plan_execution(execution_id, "completed")["execution"]["state"] == "completed"

        # Finish with conflict fails
        with pytest.raises(ValueError, match="PLAN_EXECUTION_CONFLICT"):
            store.finish_plan_execution(execution_id, "interrupted")


def test_startup_interruption_recovery():
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        db_file = root / "host.sqlite"
        store1 = HostStore(db_file)
        session = store1.create_session(str(root), "Test Session")
        turn = store1.begin_turn(session["id"], runtime_generation=1, owner="owner")
        store1.enter_plan_mode(session["id"], turn["id"], "enter-call", "plan")
        p1 = store1.submit_plan(
            session["id"], turn["id"], "sub-1", "plan", "Plan 1", "# Plan", "Q?"
        )
        store1.close()

        # Open new store instance simulating host restart
        store2 = HostStore(db_file)
        pending = store2.get_pending_plans(session["id"])
        assert len(pending) == 0

        row = store2._connection.execute(
            "SELECT * FROM plan_approvals WHERE request_id = ?", (p1["id"],)
        ).fetchone()
        assert row["status"] == "interrupted"
        assert row["error_code"] == "PLAN_APPROVAL_INTERRUPTED"


def test_plan_mode_tool_write_and_edit_denied():
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        store = HostStore(root / "host.sqlite")
        session = store.create_session(str(root), "Test Session")
        turn = store.begin_turn(session["id"], runtime_generation=1, owner="test-owner")
        store.enter_plan_mode(session["id"], turn["id"], "enter-call", "plan")

        store.grant_capability(session["id"], str(root), "write", "workspace.write")
        store.grant_capability(session["id"], str(root), "edit", "workspace.edit")

        with pytest.raises(PermissionError, match="Write requires agent mode"):
            store.execute_write(
                session["id"],
                "call-write",
                {"path": "file.txt", "content": "hello"},
                "idem-write",
                turn_id=turn["id"],
                runtime_generation=turn["runtime_generation"],
                owner=turn["owner"],
                lease_token=turn["lease_token"],
                principal="agent-runtime",
            )

        with pytest.raises(PermissionError, match="Edit requires agent mode"):
            store.execute_edit(
                session["id"],
                "call-edit",
                {"path": "file.txt", "old_string": "a", "new_string": "b"},
                "idem-edit",
                turn_id=turn["id"],
                runtime_generation=turn["runtime_generation"],
                owner=turn["owner"],
                lease_token=turn["lease_token"],
                principal="agent-runtime",
            )


def test_grpc_plan_approval_lifecycle():
    async def run():
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            async with running_host(root) as client:
                sess_resp = await client.CreateSession(
                    pb.CreateSessionRequest(project_root=str(root), title="Session 1"),
                    metadata=AUTH,
                )
                session_id = sess_resp.id
                assert sess_resp.mode == "agent"
    
                turn_resp = await client.BeginTurn(
                    pb.BeginTurnRequest(session_id=session_id, runtime_generation=1, owner="electron-main"),
                    metadata=AUTH,
                )
                turn_id = turn_resp.turn_id
    
                # EnterPlan
                enter_resp = await client.EnterPlan(
                    pb.EnterPlanRequest(session_id=session_id, turn_id=turn_id, tool_call_id="call-enter", kind="plan"),
                    metadata=AUTH,
                )
                assert enter_resp.ok is True
                assert enter_resp.state == "plan"
    
                # SubmitPlan
                sub_resp = await client.SubmitPlan(
                    pb.SubmitPlanRequest(
                        session_id=session_id,
                        turn_id=turn_id,
                        tool_call_id="call-sub",
                        kind="plan",
                        title="My Plan",
                        markdown="# Markdown Steps",
                        question="Proceed?",
                    ),
                    metadata=AUTH,
                )
                assert sub_resp.status == "pending"
                proposal = sub_resp.proposal
                assert proposal.title == "My Plan"
                assert proposal.artifact.relative_path.startswith(".pi/plan/")
    
                # GetPendingPlans
                pending_resp = await client.GetPendingPlans(
                    pb.GetPendingPlansRequest(session_id=session_id),
                    metadata=AUTH,
                )
                assert len(pending_resp.plans) == 1
                assert pending_resp.state == "awaiting_approval"
    
                # ResolvePlan Approve
                res_resp = await client.ResolvePlan(
                    pb.ResolvePlanRequest(
                        proposal_id=proposal.id,
                        session_id=session_id,
                        turn_id=turn_id,
                        tool_call_id="call-sub",
                        action="approve",
                        target_permission_mode="auto",
                    ),
                    metadata=AUTH,
                )
                assert res_resp.ok is True
                assert res_resp.proposal.status == "approved"
                execution_id = res_resp.execution.id
    
                # ListQueuedPlanExecutions
                queued_resp = await client.ListQueuedPlanExecutions(
                    pb.ListQueuedPlanExecutionsRequest(session_id=session_id),
                    metadata=AUTH,
                )
                assert len(queued_resp.executions) == 1
                assert queued_resp.executions[0].id == execution_id
    
                # ClaimPlanExecution
                claim_resp = await client.ClaimPlanExecution(
                    pb.ClaimPlanExecutionRequest(execution_id=execution_id),
                    metadata=AUTH,
                )
                assert claim_resp.execution.state == "running"
    
                # FinishPlanExecution
                finish_resp = await client.FinishPlanExecution(
                    pb.FinishPlanExecutionRequest(execution_id=execution_id, status="completed"),
                    metadata=AUTH,
                )
                assert finish_resp.execution.state == "completed"
    asyncio.run(run())
