import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory

import grpc
import pytest

from agent_host.v1 import host_pb2 as pb
from test_service import AUTH, running_host


def test_edit_rpc_roundtrip_and_error_mapping():
    async def run(root: Path):
        project = root / "project"
        project.mkdir()
        (project / "fixture.txt").write_text("one\ntwo\nthree\n", encoding="utf-8")
        async with running_host(root) as client:
            session = await client.CreateSession(pb.CreateSessionRequest(project_root=str(project)), metadata=AUTH)
            await client.GrantCapability(pb.GrantCapabilityRequest(
                session_id=session.id, project_root=str(project), capability="read", capability_class="workspace.read",
            ), metadata=AUTH)
            read = await client.ExecuteTool(pb.ExecuteToolRequest(
                session_id=session.id, tool_name="Read", tool_call_id="read", idempotency_key="read",
                args_json=json.dumps({"path": "fixture.txt"}), principal="electron-main",
            ), metadata=AUTH)
            tag = next(item.json for item in read.content if item.kind == "json")
            tag = json.loads(tag)["tag"]
            turn = await client.BeginTurn(pb.BeginTurnRequest(
                session_id=session.id, runtime_generation=1, owner="electron-main",
            ), metadata=AUTH)
            request = pb.ExecuteToolRequest(
                session_id=session.id, turn_id=turn.turn_id, runtime_generation=1,
                owner=turn.owner, lease_token=turn.lease_token, principal="agent-runtime",
                tool_name="Edit", tool_call_id="edit", idempotency_key="edit",
                args_json=json.dumps({"path": "fixture.txt", "tag": tag, "ops": "PUT 2.=2:\n+TWO\n"}),
            )
            with pytest.raises(grpc.aio.AioRpcError) as denied:
                await client.ExecuteTool(request, metadata=AUTH)
            assert denied.value.code() == grpc.StatusCode.PERMISSION_DENIED
            await client.GrantCapability(pb.GrantCapabilityRequest(
                session_id=session.id, project_root=str(project), capability="edit", capability_class="workspace.edit",
            ), metadata=AUTH)
            result = await client.ExecuteTool(request, metadata=AUTH)
            assert result.status == "succeeded"
            details = json.loads(next(item.json for item in result.content if item.kind == "json"))
            assert details["tag"]
            assert (project / "fixture.txt").read_text() == "one\nTWO\nthree\n"
            changed = pb.ExecuteToolRequest()
            changed.CopyFrom(request)
            changed.args_json = json.dumps({"path": "fixture.txt", "tag": tag, "ops": "PUT 1.=1:\n+ONE\n"})
            with pytest.raises(grpc.aio.AioRpcError) as conflict:
                await client.ExecuteTool(changed, metadata=AUTH)
            assert conflict.value.code() == grpc.StatusCode.ALREADY_EXISTS

    with TemporaryDirectory(prefix="pi-edit-grpc-") as directory:
        asyncio.run(run(Path(directory)))
