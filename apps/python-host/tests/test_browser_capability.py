from __future__ import annotations

import json
from pathlib import Path
import pytest

from pi_host.store import HostStore


def test_browser_capabilities_independent(store: HostStore, tmp_path: Path):
    project = tmp_path / "project"
    project.mkdir()
    session = store.create_session(str(project), "Browser Session")
    session_id = session["id"]

    # 1. No grants: navigate denied
    with pytest.raises(PermissionError, match="capability browser.open not granted"):
        store.admit_browser_action(session_id, "navigate", url="http://127.0.0.1:8080/index.html")

    # 2. Grant workspace.read: browser still denied
    store.grant_capability(session_id, str(project), "read", "workspace.read")
    with pytest.raises(PermissionError, match="capability browser.open not granted"):
        store.admit_browser_action(session_id, "navigate", url="http://127.0.0.1:8080/index.html")

    # 3. Grant network.outbound: browser still denied
    store.grant_capability(session_id, str(project), "network.outbound", "network.outbound")
    with pytest.raises(PermissionError, match="capability browser.open not granted"):
        store.admit_browser_action(session_id, "navigate", url="http://127.0.0.1:8080/index.html")

    # 4. Grant browser.open: navigate admitted, but inspect still denied
    store.grant_capability(session_id, str(project), "browser.open", "browser.open")
    admit_nav = store.admit_browser_action(session_id, "navigate", url="http://127.0.0.1:8080/index.html")
    assert admit_nav["admitted"] is True
    assert admit_nav["action"] == "navigate"
    assert admit_nav["requiredCapability"] == "browser.open"
    with pytest.raises(PermissionError, match="TURN_LEASE"):
        store.admit_browser_action(session_id, "navigate", url="http://127.0.0.1:8080/index.html", principal="agent-runtime")

    with pytest.raises(PermissionError, match="capability browser.inspect not granted"):
        store.admit_browser_action(session_id, "snapshot")

    # 5. Grant browser.inspect: snapshot and screenshot admitted
    store.grant_capability(session_id, str(project), "browser.inspect", "browser.inspect")
    admit_snap = store.admit_browser_action(session_id, "snapshot")
    assert admit_snap["admitted"] is True
    assert admit_snap["action"] == "snapshot"

    admit_shot = store.admit_browser_action(session_id, "screenshot")
    assert admit_shot["admitted"] is True


def test_browser_url_and_file_boundaries(store: HostStore, tmp_path: Path):
    project = tmp_path / "project"
    project.mkdir()
    (project / "local.html").write_text("<h1>Local Page</h1>", encoding="utf-8")
    (project / ".env").write_text("fixture-secret", encoding="utf-8")
    outside_file = tmp_path / "secret.txt"
    outside_file.write_text("secret outside", encoding="utf-8")

    session = store.create_session(str(project), "Browser Bounds")
    session_id = session["id"]
    store.grant_capability(session_id, str(project), "browser.open", "browser.open")

    # Cloud metadata is forbidden
    with pytest.raises(PermissionError, match="access to cloud metadata host is disallowed"):
        store.admit_browser_action(session_id, "navigate", url="http://169.254.169.254/latest/meta-data")

    # Disallowed URL schemes
    with pytest.raises(ValueError, match="disallowed URL scheme: javascript"):
        store.admit_browser_action(session_id, "navigate", url="javascript:alert(1)")

    # File path outside project workspace is forbidden
    with pytest.raises(PermissionError, match="file target is outside project workspace"):
        store.admit_browser_action(session_id, "navigate", path=str(outside_file))

    with pytest.raises(PermissionError, match="file target is outside project workspace"):
        store.admit_browser_action(session_id, "navigate", path="../secret.txt")

    # File scheme outside project workspace is forbidden
    with pytest.raises(PermissionError, match="file target is outside project workspace"):
        store.admit_browser_action(session_id, "navigate", url=f"file://{outside_file}")

    # Local file inside project workspace is allowed
    admit_local = store.admit_browser_action(session_id, "navigate", path="local.html")
    with pytest.raises(ValueError, match="exactly one"):
        store.admit_browser_action(session_id, "navigate", url="http://127.0.0.1:8080/index.html", path=".env")
    assert admit_local["admitted"] is True
    assert admit_local["target"] == (project / "local.html").resolve().as_uri()

    with pytest.raises(PermissionError, match="sensitive file targets"):
        store.admit_browser_action(session_id, "navigate", path=".env")
    with pytest.raises(PermissionError, match="sensitive file targets"):
        store.admit_browser_action(session_id, "navigate", url=f"file://{project / '.env'}")


def test_browser_audit_and_idempotency(store: HostStore, tmp_path: Path):
    project = tmp_path / "project"
    project.mkdir()
    session = store.create_session(str(project), "Browser Audit")
    session_id = session["id"]

    # Denied action records audit.browser.denied
    with pytest.raises(PermissionError):
        store.admit_browser_action(session_id, "navigate", url="http://127.0.0.1:9090/test", tool_call_id="call-deny-1")

    denied_events = [e for e in store.events_after(session_id, 0) if e["type"] == "audit.browser.denied"]
    assert len(denied_events) >= 1
    denied_payload = json.loads(denied_events[-1]["payload_json"])
    assert denied_payload["action"] == "navigate"
    assert denied_payload["toolCallId"] == "call-deny-1"
    assert "capability browser.open not granted" in denied_payload["reason"]

    # Allowed action records audit.browser.action
    store.grant_capability(session_id, str(project), "browser.open", "browser.open")
    admit1 = store.admit_browser_action(
        session_id, "navigate", url="http://127.0.0.1:9090/test",
        idempotency_key="idem-browser-1", tool_call_id="call-allow-1"
    )
    assert admit1["admitted"] is True

    # Idempotent retry returns identical result
    admit2 = store.admit_browser_action(
        session_id, "navigate", url="http://127.0.0.1:9090/test",
        idempotency_key="idem-browser-1", tool_call_id="call-allow-1"
    )
    assert admit2["admissionId"] == admit1["admissionId"]
    assert admit2["eventRevision"] == admit1["eventRevision"]

    allowed_events = [e for e in store.events_after(session_id, 0) if e["type"] == "audit.browser.action"]
    assert len(allowed_events) == 1
    allowed_payload = json.loads(allowed_events[-1]["payload_json"])
    assert allowed_payload["action"] == "navigate"
    assert allowed_payload["admissionId"] == admit1["admissionId"]


def test_browser_record_artifact(store: HostStore, tmp_path: Path):
    project = tmp_path / "project"
    project.mkdir()
    session = store.create_session(str(project), "Browser Artifact")
    session_id = session["id"]

    shot_data = b"\x89PNG\r\n\x1a\nfake-screenshot-data"
    artifact = store.record_artifact(session_id, "call-shot-1", shot_data, "image/png")
    assert artifact["sessionId"] == session_id
    assert artifact["size"] == len(shot_data)
    assert artifact["mediaType"] == "image/png"
    assert "artifact_" in artifact["id"]

    # Read back artifact
    chunk = store.read_artifact(session_id, artifact["id"], 0, len(shot_data))
    assert chunk["data"] == shot_data
    assert chunk["eof"] is True
