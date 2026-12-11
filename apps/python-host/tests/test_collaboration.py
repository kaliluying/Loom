import json

import pytest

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


def test_collaboration_spawn_preserves_model_and_thinking_and_surfaces_metadata(tmp_path):
    store = HostStore(tmp_path / "host.sqlite")
    provider = store.create_provider(
        id="anthropic-main",
        name="Anthropic",
        vendor_key="anthropic",
        models_json=json.dumps([
            {"id": "claude-sonnet-4-5", "name": "Claude Sonnet 4.5"},
        ]),
        default_model_id="claude-sonnet-4-5",
    )
    parent = store.create_session(
        str(tmp_path), "Parent Task", configuration={"permissionMode": "ask"}
    )

    spawned = store._desktop_rpc(
        "session.collaboration.spawn",
        {
            "sourceSessionId": parent["id"],
            "pluginId": "pi.session-orchestrator",
            "title": "Investigate auth bug",
            "content": "Inspect token refresh logic",
            "idempotencyKey": "spawn-1",
            "providerId": provider["id"],
            "modelId": "claude-sonnet-4-5",
            "thinkingLevel": "high",
        },
    )
    child_id = spawned["sessionId"]

    meta = store.get_state("session_meta", child_id)
    assert meta == {
        "providerId": "anthropic-main",
        "modelId": "claude-sonnet-4-5",
        "thinkingLevel": "high",
    }

    child_row = store.get_session(child_id)
    assert child_row["permission_mode"] == "ask"
    child_cfg = json.loads(child_row["configuration_json"])
    assert child_cfg["providerId"] == "anthropic-main"
    assert child_cfg["modelId"] == "claude-sonnet-4-5"
    assert child_cfg["thinkingLevel"] == "high"
    assert child_cfg["createdBySessionId"] == parent["id"]
    store._desktop_rpc(
        "session.configure",
        {"id": child_id, "mode": "agent"},
    )
    configured = store.get_session(child_id)
    assert json.loads(configured["configuration_json"])["createdBySessionId"] == parent["id"]
    assert store.get_state("session_collaboration_spawn", child_id) == {
        "providerId": provider["id"],
        "modelId": "claude-sonnet-4-5",
        "thinkingLevel": "high",
    }

    child_status = store._desktop_rpc("session.collaboration.status", {"sessionId": child_id})
    assert child_status["modelKey"] == "anthropic-main/claude-sonnet-4-5"
    assert child_status["providerName"] == "Anthropic"
    assert child_status["modelName"] == "Claude Sonnet 4.5"
    assert child_status["thinkingLevel"] == "high"
    assert child_status["createdBySession"] == {
        "sessionId": parent["id"],
        "title": "Parent Task",
        "available": True,
    }

    parent_status = store._desktop_rpc("session.collaboration.status", {"sessionId": parent["id"]})
    assert parent_status["createdSessions"] == [
        {"sessionId": child_id, "title": "Investigate auth bug", "available": True},
    ]

    listed = store._desktop_rpc("session.collaboration.list", {})["sessions"]
    by_id = {item["sessionId"]: item for item in listed}
    assert by_id[child_id]["modelKey"] == "anthropic-main/claude-sonnet-4-5"
    assert by_id[child_id]["providerName"] == "Anthropic"
    assert by_id[child_id]["modelName"] == "Claude Sonnet 4.5"
    assert by_id[child_id]["thinkingLevel"] == "high"
    assert by_id[child_id]["createdBySession"] == {
        "sessionId": parent["id"],
        "title": "Parent Task",
        "available": True,
    }
    assert by_id[parent["id"]]["createdSessions"] == [
        {"sessionId": child_id, "title": "Investigate auth bug", "available": True},
    ]

    store._desktop_rpc(
        "session.configure",
        {"id": child_id, "providerId": provider["id"], "modelId": "claude-sonnet-4-5", "thinkingLevel": "low"},
    )
    original_retry = store._desktop_rpc(
        "session.collaboration.spawn",
        {
            "sourceSessionId": parent["id"], "pluginId": "pi.session-orchestrator",
            "content": "Inspect token refresh logic", "idempotencyKey": "spawn-1",
            "providerId": provider["id"], "modelId": "claude-sonnet-4-5", "thinkingLevel": "high",
        },
    )
    assert original_retry["sessionId"] == child_id
    with pytest.raises(RuntimeError, match="IDEMPOTENCY_CONFLICT"):
        store._desktop_rpc(
            "session.collaboration.spawn",
            {
                "sourceSessionId": parent["id"], "pluginId": "pi.session-orchestrator",
                "content": "Inspect token refresh logic", "idempotencyKey": "spawn-1",
                "providerId": provider["id"], "modelId": "claude-sonnet-4-5", "thinkingLevel": "low",
            },
        )
