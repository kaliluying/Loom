from __future__ import annotations

import json
from pathlib import Path
import pytest

from pi_host.store import HostStore


def test_mcp_server_crud_and_validation(store: HostStore):
    # 1. Stdio server validation
    with pytest.raises(ValueError, match="id must be a non-empty string"):
        store.set_mcp_server({"id": "", "label": "test", "transport": "stdio", "command": "node"})

    with pytest.raises(ValueError, match="label must be a non-empty string"):
        store.set_mcp_server({"id": "srv1", "label": "", "transport": "stdio", "command": "node"})

    with pytest.raises(ValueError, match="stdio transport requires non-empty command"):
        store.set_mcp_server({"id": "srv1", "label": "test", "transport": "stdio", "command": ""})

    # Valid stdio server
    srv = store.set_mcp_server({
        "id": "srv1",
        "label": "Test Stdio",
        "transport": "stdio",
        "command": "node",
        "args": ["server.mjs"],
        "env": {"DEBUG": "1"},
        "enabled": True,
        "description": "A test server",
    })
    assert srv["id"] == "srv1"
    assert srv["label"] == "Test Stdio"
    assert srv["command"] == "node"
    assert srv["args"] == ["server.mjs"]
    assert srv["env"] == {"DEBUG": "1"}
    assert srv["enabled"] is True

    # 2. HTTP server validation
    with pytest.raises(ValueError, match="http transport requires non-empty url"):
        store.set_mcp_server({"id": "srv2", "label": "HTTP Srv", "transport": "http", "url": ""})

    with pytest.raises(ValueError, match="disallowed URL scheme: ftp"):
        store.set_mcp_server({"id": "srv2", "label": "HTTP Srv", "transport": "http", "url": "ftp://example.com/mcp"})

    with pytest.raises(ValueError, match="credentials in URL not allowed"):
        store.set_mcp_server({"id": "srv2", "label": "HTTP Srv", "transport": "http", "url": "http://user:pass@example.com/mcp"})

    with pytest.raises(PermissionError, match="access to cloud metadata host is disallowed"):
        store.set_mcp_server({"id": "srv2", "label": "HTTP Srv", "transport": "http", "url": "http://169.254.169.254/latest/meta-data"})

    # Valid HTTP server
    srv2 = store.set_mcp_server({
        "id": "srv2",
        "label": "Test HTTP",
        "transport": "http",
        "url": "https://api.example.com/mcp",
        "headers": {"X-Custom": "val"},
        "enabled": False,
    })
    assert srv2["id"] == "srv2"
    assert srv2["url"] == "https://api.example.com/mcp"
    assert srv2["enabled"] is False

    # 3. List servers
    listed_enabled = store.list_mcp_servers(include_disabled=False)
    assert len(listed_enabled) == 1
    assert listed_enabled[0]["id"] == "srv1"

    listed_all = store.list_mcp_servers(include_disabled=True)
    assert len(listed_all) == 2

    project = store.set_mcp_server({
        "id": "proj",
        "label": "Project",
        "transport": "stdio",
        "command": "node",
        "level": "project",
        "project_path": "/work/app",
    })
    assert project["level"] == "project"
    listed = store.list_mcp_servers("/work/app/src")
    assert {item["id"] for item in listed} == {"srv1", "proj"}
    assert store.list_mcp_servers("/other") == [listed_enabled[0]]

    # 4. Delete server
    assert store.delete_mcp_server("srv1") is True
    assert store.get_mcp_server("srv1") is None
    assert store.delete_mcp_server("srv1") is False


def test_mcp_tool_admission_and_capability_check(store: HostStore, tmp_path: Path):
    project = tmp_path / "project"
    project.mkdir()
    session = store.create_session(str(project), "MCP Session")
    session_id = session["id"]

    # Register an MCP server
    store.set_mcp_server({
        "id": "echo-srv",
        "label": "Echo Server",
        "transport": "stdio",
        "command": "node",
        "args": ["echo.mjs"],
        "enabled": True,
    })

    # 1. No capability: admission denied
    with pytest.raises(PermissionError, match="capability mcp.call not granted"):
        store.admit_mcp_tool(session_id, "echo-srv", "echo", tool_call_id="call-1")

    denied_events = [e for e in store.events_after(session_id, 0) if e["type"] == "audit.mcp.denied"]
    assert len(denied_events) == 1
    d_payload = json.loads(denied_events[0]["payload_json"])
    assert d_payload["serverId"] == "echo-srv"
    assert d_payload["serverPrincipal"] == "mcp:echo-srv"
    assert d_payload["toolName"] == "echo"
    assert "mcp.call not granted" in d_payload["reason"]

    # 2. Grant mcp.call: admission succeeds
    store.grant_capability(session_id, str(project), "mcp.call", "mcp.call")
    admit = store.admit_mcp_tool(
        session_id, "echo-srv", "echo",
        arguments_json=json.dumps({"msg": "hello"}),
        idempotency_key="idem-call-1",
        tool_call_id="call-1",
    )
    assert admit["admitted"] is True
    assert admit["serverPrincipal"] == "mcp:echo-srv"
    assert admit["toolName"] == "echo"

    # Idempotent retry returns identical admission
    admit_retry = store.admit_mcp_tool(
        session_id, "echo-srv", "echo",
        arguments_json=json.dumps({"msg": "hello"}),
        idempotency_key="idem-call-1",
        tool_call_id="call-1",
    )
    assert admit_retry["admissionId"] == admit["admissionId"]
    assert admit_retry["eventRevision"] == admit["eventRevision"]

    allowed_events = [e for e in store.events_after(session_id, 0) if e["type"] == "audit.mcp.call"]
    assert len(allowed_events) == 1
    a_payload = json.loads(allowed_events[0]["payload_json"])
    assert a_payload["serverId"] == "echo-srv"
    assert a_payload["serverPrincipal"] == "mcp:echo-srv"
    assert a_payload["toolName"] == "echo"

    # 3. Disable server: admission denied
    store.set_mcp_server({
        "id": "echo-srv",
        "label": "Echo Server",
        "transport": "stdio",
        "command": "node",
        "enabled": False,
    })
    with pytest.raises(PermissionError, match="disabled"):
        store.admit_mcp_tool(session_id, "echo-srv", "echo", tool_call_id="call-2")


def test_mcp_principal_capability_ceilings(store: HostStore, tmp_path: Path):
    project = tmp_path / "project"
    project.mkdir()
    session = store.create_session(str(project), "Ceiling Session")
    session_id = session["id"]

    # Store a user credential and an mcp credential
    store.set_credential(id="user-token", credential_type="user", purpose="github", secret_value="secret-user-token")
    store.set_credential(id="mcp-token", credential_type="mcp", purpose="custom-api", secret_value="secret-mcp-token")

    # 1. MCP principal cannot resolve user credential
    mcp_principal = "mcp:test-server"
    with pytest.raises(PermissionError, match="unauthorized principal for user credential"):
        store.resolve_credential(
            session_id=session_id,
            credential_id="user-token",
            principal=mcp_principal,
        )

    # 2. MCP principal can resolve mcp credential if capability credentials.mcp is granted
    with pytest.raises(PermissionError, match="capability credentials.mcp not granted"):
        store.resolve_credential(
            session_id=session_id,
            credential_id="mcp-token",
            principal=mcp_principal,
        )

    store.grant_capability(session_id, str(project), "credentials.mcp", "credentials.mcp")
    res = store.resolve_credential(
        session_id=session_id,
        credential_id="mcp-token",
        principal=mcp_principal,
    )
    assert res["secret_value"] == "secret-mcp-token"

    turn = store.begin_turn(session_id, runtime_generation=1, owner="agent-runtime", idempotency_key="mcp-network-turn")
    lease = {
        "turn_id": turn["id"],
        "runtime_generation": 1,
        "owner": turn["owner"],
        "lease_token": turn["lease_token"],
    }

    # 3. MCP principal cannot perform browser actions
    with pytest.raises(PermissionError, match="unauthorized principal"):
        store.admit_browser_action(
            session_id, "navigate", url="http://127.0.0.1:8080", principal=mcp_principal
        )

    # 4. MCP principal can perform network requests with network.outbound
    with pytest.raises(PermissionError, match="capability network.outbound not granted"):
        store.execute_network_request(session_id, "http://127.0.0.1:8080/test", principal=mcp_principal, **lease)

    store.grant_capability(session_id, str(project), "network.outbound", "network.outbound")
    # Will fail on connection refused because nothing is running at 127.0.0.1:8080, but capability check passes!
    with pytest.raises(Exception) as exc_info:
        store.execute_network_request(session_id, "http://127.0.0.1:8080/test", principal=mcp_principal, **lease)
    assert "capability network.outbound not granted" not in str(exc_info.value)
    assert "unauthorized principal" not in str(exc_info.value)
