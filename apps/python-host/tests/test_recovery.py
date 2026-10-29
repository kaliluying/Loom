from pi_host.store import HostStore
from pathlib import Path
from tempfile import TemporaryDirectory

import asyncio
import grpc
import pytest

from agent_host.v1 import host_pb2 as pb
from agent_host.v1 import host_pb2_grpc
from test_service import AUTH, running_host


def test_snapshot_pages_pin_revision_and_keep_filtered_decisions(tmp_path):
    store = HostStore(tmp_path / "host.sqlite")
    try:
        session = store.create_session(str(tmp_path), "recovery")
        (tmp_path / "read.txt").write_text("durable")
        store.grant_capability(session["id"], str(tmp_path), "read", "workspace.read")
        for index in range(260):
            store.execute_read(session["id"], f"call-{index}", {"path": "read.txt"}, f"key-{index}")
            store.create_session(str(tmp_path), "unrelated")

        first = store.snapshot(session["id"], 0)
        assert len(first["events"]) == 256
        assert first["has_more"]
        assert first["next_revision"] == first["events"][-1]["revision"]
        watermark = first["event_revision"]
        late = store.execute_read(session["id"], "late", {"path": "read.txt"}, "late")
        pages = [first]
        cursor = first["next_revision"]
        while cursor < watermark:
            page = store.snapshot(session["id"], cursor, watermark)
            pages.append(page)
            cursor = page["next_revision"]
        assert not pages[-1]["has_more"]
        assert pages[-1]["event_revision"] == watermark
        assert pages[-1]["next_revision"] == watermark
        events = [event for page in pages for event in page["events"]]
        assert len(events) == 522
        assert len({event["event_id"] for event in events}) == 522
        assert events[1]["type"] == "capability.granted"
        assert events[-1]["type"] == "tool.succeeded"
        assert events[-1]["revision"] < watermark
        late_events = store.events_after(session["id"], watermark)
        assert [event["revision"] for event in late_events] == [
            late["eventRevision"] - 1,
            late["eventRevision"],
        ]
        assert late_events[-1]["type"] == "tool.succeeded"
    finally:
        store.close()


def test_subscription_admission_and_cancellation_release_capacity():
    async def run(root):
        async with running_host(root) as client:
            sessions = [
                await client.CreateSession(pb.CreateSessionRequest(project_root=str(root)), metadata=AUTH)
                for _ in range(5)
            ]
            streams = []
            try:
                for session in sessions[:4]:
                    for _ in range(4):
                        stream = client.SubscribeEvents(
                            pb.SubscribeEventsRequest(session_id=session.id, after_revision=5),
                            metadata=AUTH,
                        )
                        await asyncio.wait_for(stream.initial_metadata(), 2)
                        streams.append(stream)
                    if session == sessions[0]:
                        refused = client.SubscribeEvents(
                            pb.SubscribeEventsRequest(session_id=session.id), metadata=AUTH,
                        )
                        assert await asyncio.wait_for(refused.code(), 2) == grpc.StatusCode.RESOURCE_EXHAUSTED
                refused = client.SubscribeEvents(
                    pb.SubscribeEventsRequest(session_id=sessions[4].id), metadata=AUTH,
                )
                assert await asyncio.wait_for(refused.code(), 2) == grpc.StatusCode.RESOURCE_EXHAUSTED
                streams[0].cancel()
                assert await streams[0].code() == grpc.StatusCode.CANCELLED
                replacement = client.SubscribeEvents(
                    pb.SubscribeEventsRequest(session_id=sessions[0].id, after_revision=5),
                    metadata=AUTH,
                )
                streams.append(replacement)
                metadata = await asyncio.wait_for(replacement.initial_metadata(), 2)
                assert metadata.get("subscription-admitted") == "1"
            finally:
                for stream in streams:
                    stream.cancel()
                    await stream.code()

    with TemporaryDirectory(prefix="ph-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_overflow_recovers_grants_and_terminal_events_after_restart():
    async def run(root):
        store = HostStore(root / "host.sqlite")
        session = store.create_session(str(root), "slow")
        other = store.create_session(str(root), "responsive")
        try:
            async with running_host(root) as client:
                slow = client.SubscribeEvents(
                    pb.SubscribeEventsRequest(session_id=session["id"], after_revision=2),
                    metadata=AUTH,
                )
                await asyncio.wait_for(slow.initial_metadata(), 2)
                # No awaits: the established consumer falls behind one committed burst.
                for _ in range(512):
                    store.grant_capability(session["id"], str(root), "read", "workspace.read")
                (root / "read.txt").write_text("recover me")
                result = store.execute_read(session["id"], "terminal", {"path": "read.txt"}, "terminal")
                assert await asyncio.wait_for(slow.code(), 2) == grpc.StatusCode.RESOURCE_EXHAUSTED
                assert "GetSnapshot" in await slow.details()
                healthy = client.SubscribeEvents(
                    pb.SubscribeEventsRequest(session_id=other["id"]), metadata=AUTH,
                )
                assert (await asyncio.wait_for(healthy.read(), 2)).type == "session.created"
                healthy.cancel()
                await healthy.code()
            async with running_host(root) as client:
                cursor = 2
                target = 0
                events = []
                while True:
                    page = await client.GetSnapshot(
                        pb.GetSnapshotRequest(
                            session_id=session["id"], last_seen_revision=cursor,
                            snapshot_revision=target,
                        ),
                        metadata=AUTH, timeout=2,
                    )
                    target = page.event_revision
                    cursor = page.next_revision
                    events.extend(page.events)
                    if not page.has_more:
                        break
                assert len(events) == 514
                assert len({event.event_id for event in events}) == 514
                assert sum(event.type == "capability.granted" for event in events) == 512
                assert events[-1].terminal
                assert events[-1].revision == result["eventRevision"]
                reconnected = client.SubscribeEvents(
                    pb.SubscribeEventsRequest(session_id=session["id"], after_revision=cursor),
                    metadata=AUTH,
                )
                await asyncio.wait_for(reconnected.initial_metadata(), 2)
                committed = store.grant_capability(session["id"], str(root), "read", "workspace.read")
                event = await asyncio.wait_for(reconnected.read(), 2)
                assert event.revision > cursor
                assert event.type == "capability.granted"
                assert committed["session_id"] == event.session_id
                reconnected.cancel()
                await reconnected.code()
        finally:
            store.close()

    with TemporaryDirectory(prefix="ph-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_oversized_event_metadata_is_rejected_before_commit(tmp_path):
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(tmp_path), "baseline")
    root = tmp_path
    # Valid filesystem names whose escaped JSON representation exceeds the budget.
    for _ in range(3):
        root = root / ("\x01" * 100)
        root.mkdir()
    try:
        with pytest.raises(ValueError, match="event payload"):
            store.create_session(str(root), "\U0001f600" * 256)
        assert store.snapshot(session["id"], 0)["event_revision"] == 1
        accepted = store.create_session(str(tmp_path), "\U0001f600" * 256)
        assert store.snapshot(accepted["id"], 0)["events"][0]["type"] == "session.created"
    finally:
        store.close()


def test_nonreading_transport_is_terminated_and_can_recover():
    async def run(root):
        store = HostStore(root / "host.sqlite")
        session = store.create_session(str(root), "blocked transport")
        store.grant_capability(session["id"], str(root), "read", "workspace.read")
        (root / "read.txt").write_text("bounded")
        try:
            for index in range(512):
                store.execute_read(
                    session["id"], "\U0001f600" * 250 + str(index),
                    {"path": "read.txt"}, str(index),
                )
        finally:
            store.close()
        async with running_host(root) as healthy:
            async with grpc.aio.insecure_channel(
                f"unix://{root / 'host.sock'}", options=(("grpc.http2.bdp_probe", 0),),
            ) as channel:
                client = host_pb2_grpc.HostControlStub(channel)
                stream = client.SubscribeEvents(
                    pb.SubscribeEventsRequest(session_id=session["id"], after_revision=2),
                    metadata=AUTH,
                )
                await asyncio.wait_for(stream.initial_metadata(), 2)
                # Never read: real HTTP/2 flow control must bound the server's write.
                status = asyncio.create_task(stream.code())
                await asyncio.wait({status}, timeout=2)

                async def drain():
                    with pytest.raises(grpc.aio.AioRpcError) as failure:
                        async for _ in stream:
                            pass
                    assert failure.value.code() == grpc.StatusCode.RESOURCE_EXHAUSTED

                # Trailers may sit behind unread HTTP/2 data until the client drains.
                await asyncio.wait_for(drain(), 2)
                assert await status == grpc.StatusCode.RESOURCE_EXHAUSTED
                assert "GetSnapshot" in await stream.details()
                snapshot = await healthy.GetSnapshot(
                    pb.GetSnapshotRequest(session_id=session["id"], last_seen_revision=2),
                    metadata=AUTH, timeout=2,
                )
                assert len(snapshot.events) == 256
                assert snapshot.has_more

    with TemporaryDirectory(prefix="ph-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))
