import json

from pi_host.store import HostStore


def test_collaboration_delivery_and_completion_are_durable(tmp_path):
    store = HostStore(tmp_path / "host.sqlite")
    parent = store.create_session(str(tmp_path), "Parent")
    child = store.create_session(str(tmp_path), "Child")

    sent = store._desktop_rpc(
        "session.collaboration.send",
        {
            "sourceSessionId": parent["id"],
            "sessionId": child["id"],
            "pluginId": "pi.session-orchestrator",
            "content": "Review the change",
            "kind": "task",
            "idempotencyKey": "delivery-1",
        },
    )["message"]
    assert sent["status"] == "queued"
    assert store._desktop_rpc(
        "session.collaboration.send",
        {
            "sourceSessionId": parent["id"],
            "sessionId": child["id"],
            "pluginId": "pi.session-orchestrator",
            "content": "Review the change",
            "kind": "task",
            "idempotencyKey": "delivery-1",
        },
    )["message"]["id"] == sent["id"]

    turn = store.begin_turn(child["id"], runtime_generation=1, owner="electron-main")
    store._desktop_rpc(
        "session.collaboration.bind",
        {"messageId": sent["id"], "turnId": turn["id"]},
    )
    result = store.commit_turn_result(
        {
            "turnId": turn["id"],
            "sessionId": child["id"],
            "runtimeGeneration": 1,
            "owner": "electron-main",
            "leaseToken": turn["lease_token"],
            "status": "completed",
            "messages": [
                {"id": "assistant-1", "role": "assistant", "content": "Done", "status": "complete"},
            ],
        }
    )
    assert result["status"] == "completed"
    settled = store._desktop_rpc("session.collaboration.result", {"sessionId": child["id"], "messageId": sent["id"]})
    assert settled["ready"] is True
    assert settled["message"]["result"] == "Done"

    pending = store._desktop_rpc("session.collaboration.pending", {})["messages"]
    assert len(pending) == 1
    assert json.loads(pending[0]["content"])["status"] == "completed"
    store._desktop_rpc("session.collaboration.settle", {"turnId": turn["id"]})
    assert len(store._desktop_rpc("session.collaboration.pending", {})["messages"]) == 1
