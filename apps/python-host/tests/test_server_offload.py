"""Blocking store work must not run on the Host event loop."""

import asyncio
import threading

from agent_host.v1 import host_pb2 as pb
from pi_host.server import HostControlServicer

TOKEN = "2" * 64


class FakeContext:
    def invocation_metadata(self):
        return (("x-pi-host-token", TOKEN),)

    async def abort(self, code, detail):
        raise AssertionError(f"unexpected abort: {code} {detail}")


def test_session_search_runs_off_the_event_loop():
    seen: list[threading.Thread] = []

    class Store:
        def search_sessions(self, query, **kwargs):
            seen.append(threading.current_thread())
            return {"hits": [], "nextOffset": None}

    async def scenario():
        servicer = HostControlServicer(Store(), TOKEN)
        return await servicer.SearchSessions(pb.SearchSessionsRequest(query="needle"), FakeContext())

    response = asyncio.run(scenario())
    assert list(response.hits) == []
    assert seen and seen[0] is not threading.main_thread()


def test_session_delete_runs_off_the_event_loop():
    seen: list[threading.Thread] = []

    class Store:
        def delete_session(self, session_id, mode, idempotency_key):
            seen.append(threading.current_thread())
            return {"ok": True, "sessionId": session_id, "mode": mode}

    async def scenario():
        servicer = HostControlServicer(Store(), TOKEN)
        return await servicer.DeleteSession(pb.DeleteSessionRequest(session_id="s1"), FakeContext())

    response = asyncio.run(scenario())
    assert response.ok is True
    assert seen and seen[0] is not threading.main_thread()
