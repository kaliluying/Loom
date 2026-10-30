import asyncio
import multiprocessing
import threading
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import grpc
import pytest

from agent_host.v1 import host_pb2 as pb
from agent_host.v1 import host_pb2_grpc
from pi_host.artifacts import ArtifactStore, MAX_ARTIFACT_CHUNK_BYTES
from pi_host.server import HostControlServicer, serve

TOKEN = "2" * 64
AUTH = (("x-pi-host-token", TOKEN),)


def cancellation_host(root, operation, entered, observed, stopped):
    request_done = threading.Event()
    method = "read" if operation == "read" else "put"
    rpc = "ReadArtifact" if operation == "read" else "ExecuteTool"
    artifact_operation = getattr(ArtifactStore, method)
    rpc_handler = getattr(HostControlServicer, rpc)

    async def observe_rpc(self, request, context):
        context.add_done_callback(lambda _: request_done.set())
        return await rpc_handler(self, request, context)

    def pause_operation(self, *args, cancelled, **kwargs):
        if entered.is_set():
            return artifact_operation(self, *args, cancelled=cancelled, **kwargs)
        checks = 0

        def observe_cancellation():
            nonlocal checks
            checks += 1
            if checks == (2 if operation == "read" else 3):
                # One chunk was processed; only real RPC completion releases it.
                entered.set()
                assert request_done.wait(5), "RPC cancellation never reached Host"
            result = cancelled()
            if result:
                observed.set()
            return result

        try:
            return artifact_operation(self, *args, cancelled=observe_cancellation, **kwargs)
        except InterruptedError:
            stopped.set()
            raise

    with patch.object(HostControlServicer, rpc, observe_rpc), patch.object(
        ArtifactStore, method, pause_operation
    ):
        asyncio.run(serve(str(root / "host.sock"), str(root / "host.sqlite"), TOKEN))


@pytest.mark.parametrize("operation", ["read", "write"])
def test_active_artifact_rpc_cancellation_stops_host_io(operation):
    async def run(root, entered, observed, stopped):
        data = b"x" * (MAX_ARTIFACT_CHUNK_BYTES * 3)
        (root / "large.txt").write_bytes(data)
        async with grpc.aio.insecure_channel(f"unix://{root / 'host.sock'}") as channel:
            await asyncio.wait_for(channel.channel_ready(), 5)
            client = host_pb2_grpc.HostControlStub(channel)
            session = await client.CreateSession(
                pb.CreateSessionRequest(project_root=str(root)), metadata=AUTH, timeout=5
            )
            await client.GrantCapability(pb.GrantCapabilityRequest(
                session_id=session.id, project_root=str(root),
                capability="read", capability_class="workspace.read",
            ), metadata=AUTH, timeout=5)
            execute = pb.ExecuteToolRequest(
                session_id=session.id, tool_name="Read", tool_call_id="large",
                args_json='{"path":"large.txt"}', idempotency_key="large",
            )
            if operation == "read":
                result = await client.ExecuteTool(execute, metadata=AUTH, timeout=5)
                request = pb.ReadArtifactRequest(
                    session_id=session.id, artifact_id=result.artifact.id,
                    offset=0, length=MAX_ARTIFACT_CHUNK_BYTES,
                )
                call = client.ReadArtifact(request, metadata=AUTH, timeout=10)
            else:
                call = client.ExecuteTool(execute, metadata=AUTH, timeout=10)
            try:
                assert await asyncio.to_thread(entered.wait, 5), "Host I/O never started"
                assert not observed.is_set()
                assert not stopped.is_set()
                assert call.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await call
                assert await asyncio.to_thread(stopped.wait, 5), "Host I/O did not stop"
                assert observed.is_set(), "Host did not observe the real gRPC cancellation"
            finally:
                call.cancel()
            if operation == "write":
                snapshot = await client.GetSnapshot(
                    pb.GetSnapshotRequest(session_id=session.id), metadata=AUTH, timeout=5
                )
                assert not any(event.type == "tool.succeeded" for event in snapshot.events)
                assert not list((root / "host.sqlite.artifacts").iterdir())
                result = await client.ExecuteTool(execute, metadata=AUTH, timeout=5)
                replay = await client.ExecuteTool(execute, metadata=AUTH, timeout=5)
                assert replay == result
                request = pb.ReadArtifactRequest(
                    session_id=session.id, artifact_id=result.artifact.id,
                    offset=0, length=MAX_ARTIFACT_CHUNK_BYTES,
                )
            restored = await client.ReadArtifact(request, metadata=AUTH, timeout=5)
            assert restored.artifact == result.artifact
            assert restored.data == data[:MAX_ARTIFACT_CHUNK_BYTES]
            assert (root / "host.sqlite.artifacts" / result.artifact.id).read_bytes() == data
            print(f"artifact-active-{operation}-cancellation: PASS (chunk processed, RPC cancelled, Host observed and stopped, retry)")

    context = multiprocessing.get_context("spawn")
    entered, observed, stopped = (context.Event() for _ in range(3))
    with TemporaryDirectory(prefix="pi-artifact-cancel-") as directory:
        root = Path(directory)
        process = context.Process(
            target=cancellation_host, args=(root, operation, entered, observed, stopped)
        )
        process.start()
        try:
            asyncio.run(run(root, entered, observed, stopped))
        finally:
            process.terminate()
            process.join(5)
            if process.is_alive():
                process.kill()
                process.join(5)
            assert not process.is_alive(), "Host process was not reaped"
