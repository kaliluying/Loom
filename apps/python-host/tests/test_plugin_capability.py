from __future__ import annotations

import asyncio
import json
from pathlib import Path
import pytest

from pi_host.store import HostStore
from pi_host.server import HostControlServicer
from agent_host.v1 import host_pb2


class DummyContext:
    def __init__(self):
        self.code = None
        self.details = None
        self._callbacks = []

    def invocation_metadata(self):
        return (("x-pi-host-token", "a" * 64),)

    async def abort(self, code, details):
        self.code = code
        self.details = details
        raise Exception(f"{code}: {details}")

    def add_done_callback(self, cb):
        self._callbacks.append(cb)


def test_admit_plugin_tool_and_capability_ceiling(tmp_path: Path):
    db_path = tmp_path / "host.sqlite"
    store = HostStore(db_path)
    project_root = str(tmp_path / "proj")
    Path(project_root).mkdir()
    session = store.create_session(project_root, "Plugin Test Session")
    session_id = session["id"]

    # 1. Admit tool without capability -> denied
    with pytest.raises(PermissionError, match="capability plugin.call not granted"):
        store.admit_plugin_tool(session_id, "my-plugin", "fetch_data", "{}")

    denied = [e for e in store.events_after(session_id, 0) if e["type"] == "audit.plugin.denied"]
    assert len(denied) == 1
    d_payload = json.loads(denied[0]["payload_json"])
    assert d_payload["pluginPrincipal"] == "plugin:my-plugin"
    assert d_payload["decision"] == "denied"

    # 2. Grant plugin.call capability -> admitted
    store.grant_capability(session_id, project_root, "plugin.call", "plugin.call", "grant-1")
    res = store.admit_plugin_tool(session_id, "my-plugin", "fetch_data", "{}", idempotency_key="idem-p1")
    assert res["admitted"] is True
    assert res["pluginPrincipal"] == "plugin:my-plugin"
    assert res["pluginId"] == "my-plugin"
    assert res["toolName"] == "fetch_data"

    # 3. Idempotent replay
    res_repeat = store.admit_plugin_tool(session_id, "my-plugin", "fetch_data", "{}", idempotency_key="idem-p1")
    assert res_repeat["admissionId"] == res["admissionId"]

    allowed = [e for e in store.events_after(session_id, 0) if e["type"] == "audit.plugin.call"]
    assert len(allowed) == 1
    a_payload = json.loads(allowed[0]["payload_json"])
    assert a_payload["pluginPrincipal"] == "plugin:my-plugin"

    # 4. Credential ceiling: plugin principal cannot resolve user credential
    store.set_credential(id="user-cred", credential_type="user", secret_value="user-secret")
    with pytest.raises(PermissionError, match="unauthorized principal for user credential"):
        store.resolve_credential(session_id=session_id, credential_id="user-cred", principal="plugin:my-plugin")

    # 5. Credential ceiling: plugin principal can resolve plugin credential with credentials.plugin grant
    store.set_credential(id="plugin-cred", credential_type="plugin", secret_value="plugin-secret")
    store.grant_capability(session_id, project_root, "credentials.plugin", "credentials.plugin", "grant-cred")
    resolved = store.resolve_credential(session_id=session_id, credential_id="plugin-cred", principal="plugin:my-plugin")
    assert resolved["secret_value"] == "plugin-secret"

    # 6. Browser ceiling: plugin principal cannot admit browser actions
    with pytest.raises(PermissionError, match="unauthorized principal"):
        store.admit_browser_action(session_id, "navigate", principal="plugin:my-plugin")

    # 7. Network ceiling: plugin principal cannot invoke network requests directly
    with pytest.raises(PermissionError, match="unauthorized principal"):
        store.execute_network_request(session_id, "https://api.example.com", principal="plugin:my-plugin")

    # 8. Artifact ceiling: plugin principal cannot read artifacts directly
    with pytest.raises(PermissionError, match="not authorized|unauthorized principal"):
        store.read_artifact(session_id, "art_123", 0, 100, principal="plugin:my-plugin")

    # 9. Panel principal cannot impersonate trusted callers or resolve user credentials
    with pytest.raises(PermissionError, match="unauthorized principal"):
        store.resolve_credential(session_id=session_id, credential_id="user-cred", principal="panel:my-plugin")

    store.close()


def test_servicer_admit_plugin_tool(tmp_path: Path):
    async def _run():
        db_path = tmp_path / "host.sqlite"
        store = HostStore(db_path)
        servicer = HostControlServicer(store, auth_token="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        project_root = str(tmp_path / "proj")
        Path(project_root).mkdir()
        session = store.create_session(project_root, "Servicer Session")
        session_id = session["id"]

        # Grant capability
        store.grant_capability(session_id, project_root, "plugin.call", "plugin.call", "grant-p2")

        ctx = DummyContext()
        req = host_pb2.AdmitPluginToolRequest(
            session_id=session_id,
            plugin_id="fixture-plugin",
            tool_name="summarize",
            arguments_json=json.dumps({"text": "hello"}),
            principal="electron-main",
            tool_call_id="call-p-1",
        )
        res = await servicer.AdmitPluginTool(req, ctx)
        assert res.admitted is True
        assert res.plugin_id == "fixture-plugin"
        assert res.tool_name == "summarize"
        assert res.plugin_principal == "plugin:fixture-plugin"
        store.close()
    asyncio.run(_run())
