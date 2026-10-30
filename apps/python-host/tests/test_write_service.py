import asyncio
import json
import os
import stat
import threading
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import grpc
import pytest

from agent_host.v1 import host_pb2 as pb
from pi_host.store import HostStore
from test_service import AUTH, running_host


async def admit(client, root):
    project = root / "project"
    project.mkdir()
    session = await client.CreateSession(pb.CreateSessionRequest(project_root=str(project)), metadata=AUTH)
    await client.GrantCapability(pb.GrantCapabilityRequest(
        session_id=session.id, project_root=str(project), capability="write",
        capability_class="workspace.write",
    ), metadata=AUTH)
    turn = await client.BeginTurn(pb.BeginTurnRequest(
        session_id=session.id, runtime_generation=1, owner="electron-main",
    ), metadata=AUTH)
    return pb.ExecuteToolRequest(
        session_id=session.id, turn_id=turn.turn_id, runtime_generation=1,
        owner=turn.owner, lease_token=turn.lease_token, principal="agent-runtime",
        tool_name="Write", tool_call_id="write", idempotency_key="write",
        args_json=json.dumps({"path": "result.txt", "content": "approved"}),
    )


def test_authenticated_write_response_loss_conflict_unknown_and_restart():
    async def run(root):
        async with running_host(root) as client:
            request = await admit(client, root)
            with pytest.raises(grpc.aio.AioRpcError) as unauthenticated:
                await client.ExecuteTool(request)
            assert unauthenticated.value.code() == grpc.StatusCode.UNAUTHENTICATED
            result = await client.ExecuteTool(request, metadata=AUTH)
            assert result.status == "succeeded"
            (root / "project" / "result.txt").write_text("user edit")
            assert await client.ExecuteTool(request, metadata=AUTH) == result
            changed = pb.ExecuteToolRequest()
            changed.CopyFrom(request)
            changed.args_json = '{"path":"result.txt","content":"changed"}'
            with pytest.raises(grpc.aio.AioRpcError) as conflict:
                await client.ExecuteTool(changed, metadata=AUTH)
            assert conflict.value.code() == grpc.StatusCode.ALREADY_EXISTS
            changed.tool_call_id = changed.idempotency_key = "uncertain"
            original = os.replace

            def fail_after(*args, **kwargs):
                original(*args, **kwargs)
                raise OSError("fixture lost acknowledgement")

            with patch("os.replace", fail_after):
                unknown = await client.ExecuteTool(changed, metadata=AUTH)
            assert unknown.status == "unknown_outcome"
            assert unknown.error_code == "TOOL_UNKNOWN_OUTCOME"
            assert "Unknown Outcome" in unknown.content[0].text
        async with running_host(root) as client:
            (root / "project" / "result.txt").write_text("later user edit")
            assert await client.ExecuteTool(changed, metadata=AUTH) == unknown
            assert (root / "project" / "result.txt").read_text() == "later user edit"
    with TemporaryDirectory(prefix="pi-write-grpc-") as directory:
        asyncio.run(run(Path(directory)))


@pytest.mark.parametrize("after_mutation", [False, True])
def test_active_write_rpc_cancel_keeps_the_mutation_outcome(after_mutation):
    async def run(root):
        entered, release, drained = (threading.Event() for _ in range(3))
        original_fsync = os.fsync
        original_execute = HostStore.execute_write

        def fsync(fd):
            original_fsync(fd)
            if stat.S_ISDIR(os.fstat(fd).st_mode) == after_mutation and not entered.is_set():
                entered.set()
                assert release.wait(5), "test did not release the active write"

        def execute(self, *args, **kwargs):
            try:
                return original_execute(self, *args, **kwargs)
            finally:
                drained.set()

        async with running_host(root) as client:
            request = await admit(client, root)
            with patch("os.fsync", fsync), patch.object(HostStore, "execute_write", execute):
                call = client.ExecuteTool(request, metadata=AUTH, timeout=10)
                assert await asyncio.to_thread(entered.wait, 5)
                assert call.cancel()
                release.set()
                with pytest.raises(asyncio.CancelledError):
                    await call
                assert await asyncio.to_thread(drained.wait, 5)
            result = await client.ExecuteTool(request, metadata=AUTH)
            assert result.status == ("succeeded" if after_mutation else "cancelled")
            assert (root / "project" / "result.txt").exists() == after_mutation
    with TemporaryDirectory(prefix="pi-write-cancel-") as directory:
        asyncio.run(run(Path(directory)))
