from __future__ import annotations

import hashlib
import http.server
import json
import socket
import threading
import pytest

from pi_host.network_policy import resolve_public_addresses
from pi_host.store import HostStore


class FixtureHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def do_GET(self):
        self.server.received.append(self.path)
        self.server.request_seen.set()
        auth = self.headers.get("Authorization", "")
        if self.path == "/auth-echo":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("X-Echo-Secret", auth or self.headers.get("X-Api-Key", ""))
            self.end_headers()
            self.wfile.write(json.dumps({
                "auth": auth, "api_key": self.headers.get("X-Api-Key", ""),
                "token": self.headers.get("X-Session-Token", ""),
            }).encode("utf-8"))
        elif self.path == "/redirect-same":
            self.send_response(302)
            self.send_header("Location", "/auth-echo")
            self.end_headers()
        elif self.path == "/redirect-disallowed":
            self.send_response(302)
            self.send_header("Location", "http://disallowed.test/endpoint")
            self.end_headers()
        elif self.path == "/redirect-other-origin":
            # Redirect to another port on 127.0.0.1
            target_port = self.server.other_port
            self.send_response(302)
            self.send_header("Location", f"http://127.0.0.1:{target_port}/auth-echo")
            self.end_headers()
        elif self.path == "/redirect-userinfo":
            self.send_response(302)
            self.send_header("Location", f"http://user:synthetic-secret@127.0.0.1:{self.server.other_port}/auth-echo")
            self.end_headers()
        elif self.path == "/slow":
            import time
            time.sleep(1.0)
            self.send_response(200)
            self.end_headers()
        else:
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.end_headers()
            self.wfile.write(b"ok")

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        if self.path == "/redirect-other-origin-post":
            target_port = self.server.other_port
            self.send_response(307)
            self.send_header("Location", f"http://127.0.0.1:{target_port}/post-echo")
            self.end_headers()
            return
        self.server.post_bodies.append(body)
        self.send_response(200)
        self.end_headers()


@pytest.fixture
def http_fixtures():
    # Start two fixture servers
    server1 = http.server.HTTPServer(("127.0.0.1", 0), FixtureHandler)
    server2 = http.server.HTTPServer(("127.0.0.1", 0), FixtureHandler)
    server1.other_port = server2.server_port
    server2.other_port = server1.server_port
    server1.post_bodies = []
    server2.post_bodies = []
    for server in (server1, server2):
        server.received = []
        server.request_seen = threading.Event()

    thread1 = threading.Thread(target=server1.serve_forever, daemon=True)
    thread2 = threading.Thread(target=server2.serve_forever, daemon=True)
    thread1.start()
    thread2.start()

    yield server1.server_port, server2.server_port, server2

    server1.shutdown()
    server2.shutdown()


@pytest.fixture
def store(tmp_path):
    db_file = tmp_path / "host.sqlite"
    return HostStore(db_file)


def test_dns_answers_reject_private_mixed_and_oversized_results(monkeypatch):
    monkeypatch.setattr(socket, "getaddrinfo", lambda *_args, **_kwargs: [
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", 80)),
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.1", 80)),
    ])
    with pytest.raises(PermissionError, match="resolved destination is not public"):
        resolve_public_addresses("mixed.example", 80, loopback_allowed=False)

    monkeypatch.setattr(socket, "getaddrinfo", lambda *_args, **_kwargs: [
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", (f"8.8.8.{index}", 80))
        for index in range(1, 18)
    ])
    with pytest.raises(OSError, match="too many addresses"):
        resolve_public_addresses("large.example", 80, loopback_allowed=False)

    monkeypatch.setattr(socket, "getaddrinfo", lambda *_args, **_kwargs: [
        (socket.AF_UNSPEC, socket.SOCK_STREAM, 6, "", (123, 80)),
    ])
    with pytest.raises(OSError, match="non-IP address"):
        resolve_public_addresses("invalid.example", 80, loopback_allowed=False)


def test_credential_crud_and_storage(store, tmp_path):
    cred = store.set_credential(
        id="cred-user-1",
        credential_type="user",
        purpose="api",
        secret_value="super-secret-user-token",
        description="GitHub User Token",
    )
    assert cred["id"] == "cred-user-1"
    assert cred["credential_type"] == "user"
    assert cred["purpose"] == "api"
    assert cred["has_secret"] is True
    assert "secret_value" not in cred

    # Get
    got = store.get_credential("cred-user-1")
    assert got is not None
    assert got["id"] == "cred-user-1"
    assert got["has_secret"] is True

    # List
    listed = store.list_credentials("user")
    assert any(c["id"] == "cred-user-1" for c in listed)

    # Delete
    assert store.delete_credential("cred-user-1") is True
    assert store.get_credential("cred-user-1") is None
    assert store.delete_credential("cred-user-1") is False


def test_resolve_credential_capabilities_and_principals(store, tmp_path):
    project_root = tmp_path / "project"
    project_root.mkdir()
    session = store.create_session(str(project_root), "Net Session")
    session_id = session["id"]

    store.set_credential(
        id="cred-user-1",
        credential_type="user",
        purpose="api",
        secret_value="token-12345",
    )

    # Unauthorized principal
    with pytest.raises(PermissionError, match="unauthorized principal"):
        store.resolve_credential(
            session_id=session_id,
            credential_id="cred-user-1",
            principal="untrusted-plugin",
        )

    # Missing capability credentials.user
    with pytest.raises(PermissionError, match="capability credentials.user not granted"):
        store.resolve_credential(
            session_id=session_id,
            credential_id="cred-user-1",
            principal="electron-main",
        )

    # Grant credentials.user
    store.grant_capability(session_id, str(project_root), "credentials.user", "credentials.user")
    res = store.resolve_credential(
        session_id=session_id,
        credential_id="cred-user-1",
        principal="electron-main",
    )
    assert res["secret_value"] == "token-12345"
    assert res["credential_type"] == "user"

    # Verify audit event redaction
    events = store.events_after(session_id, 0)
    cred_events = [e for e in events if e["type"] == "audit.credential.resolved"]
    assert len(cred_events) >= 2
    allowed_event = [e for e in cred_events if json.loads(e["payload_json"])["decision"] == "allowed"][0]
    assert json.loads(allowed_event["payload_json"])["secretLength"] == len("token-12345")
    assert json.loads(allowed_event["payload_json"])["secretHash"] == hashlib.sha256(b"token-12345").hexdigest()
    assert "token-12345" not in json.dumps(dict(allowed_event))


def test_execute_network_request_allow_deny_redirect_timeout_cancel(store, tmp_path, http_fixtures):
    port1, port2, server2 = http_fixtures
    project_root = tmp_path / "project"
    project_root.mkdir()
    session = store.create_session(str(project_root), "Net Session")
    session_id = session["id"]

    store.set_credential(
        id="cred-1",
        credential_type="user",
        purpose="api",
        secret_value="secret-bear-token",
    )

    url_echo = f"http://127.0.0.1:{port1}/auth-echo"

    # 1. Deny: Missing network.outbound
    with pytest.raises(PermissionError, match="capability network.outbound not granted"):
        store.execute_network_request(session_id, url_echo)

    # 2. Deny: File grant only (workspace.read) cannot authorize network
    store.grant_capability(session_id, str(project_root), "read", "workspace.read")
    with pytest.raises(PermissionError, match="capability network.outbound not granted"):
        store.execute_network_request(session_id, url_echo)

    # 3. Grant network.outbound
    grant_net = store.grant_capability(session_id, str(project_root), "network.outbound", "network.outbound")

    # Allowed request without credential
    res = store.execute_network_request(session_id, url_echo, allowed_destinations=["127.0.0.1"])
    assert res["status"] == 200
    data = json.loads(res["body"])
    assert data["auth"] == ""

    # 4. Deny: Request with credential but without credentials.user capability
    with pytest.raises(PermissionError, match="capability credentials.user not granted"):
        store.execute_network_request(
            session_id,
            url_echo,
            credential_id="cred-1",
            allowed_destinations=["127.0.0.1"],
        )

    # 5. Grant credentials.user -> Allowed with bearer token
    store.grant_capability(session_id, str(project_root), "credentials.user", "credentials.user")
    res_auth = store.execute_network_request(
        session_id,
        url_echo,
        credential_id="cred-1",
        allowed_destinations=["127.0.0.1"],
    )
    assert res_auth["status"] == 200
    data_auth = json.loads(res_auth["body"])
    assert data_auth["auth"] == "Bearer [redacted]"
    assert res_auth["headers"]["X-Echo-Secret"] == "[redacted]"
    custom_secret = store.execute_network_request(
        session_id, url_echo, headers={"X-Api-Key": "synthetic-api-key"},
        allowed_destinations=["127.0.0.1"],
    )
    assert json.loads(custom_secret["body"])["api_key"] == "[redacted]"
    assert custom_secret["headers"]["X-Echo-Secret"] == "[redacted]"
    before_idempotent = len(server2.received)
    idempotent_args = {
        "headers": {"X-Api-Key": "synthetic-first-key"},
        "allowed_destinations": ["127.0.0.1"],
        "idempotency_key": "network-header-conflict",
    }
    idempotent_url = f"http://127.0.0.1:{port2}/auth-echo"
    first = store.execute_network_request(session_id, idempotent_url, **idempotent_args)
    assert store.execute_network_request(session_id, idempotent_url, **idempotent_args) == first
    with pytest.raises(RuntimeError, match="IDEMPOTENCY_CONFLICT"):
        store.execute_network_request(session_id, idempotent_url, **{
            **idempotent_args, "headers": {"X-Api-Key": "synthetic-second-key"},
        })
    assert len(server2.received) == before_idempotent + 1

    # 6. Deny: Destination not in allowed_destinations
    with pytest.raises(PermissionError, match="not allowed by network policy"):
        store.execute_network_request(
            session_id,
            url_echo,
            allowed_destinations=["api.github.com"],
        )

    # 7. Deny: Cloud metadata host
    with pytest.raises(PermissionError, match="cloud metadata"):
        store.execute_network_request(
            session_id,
            "http://169.254.169.254/latest/meta-data",
            allowed_destinations=["169.254.169.254"],
        )

    # 8. Redirect policy error: refuses 3xx
    url_redirect = f"http://127.0.0.1:{port1}/redirect-same"
    with pytest.raises(ValueError, match="REDIRECT_DISALLOWED"):
        store.execute_network_request(
            session_id,
            url_redirect,
            redirect_policy="error",
            allowed_destinations=["127.0.0.1"],
        )

    # 9. Redirect policy manual: returns 302
    res_manual = store.execute_network_request(
        session_id,
        url_redirect,
        redirect_policy="manual",
        allowed_destinations=["127.0.0.1"],
    )
    assert res_manual["status"] == 302

    # 10. Redirect policy follow: follows to 200
    res_follow = store.execute_network_request(
        session_id,
        url_redirect,
        redirect_policy="follow",
        allowed_destinations=["127.0.0.1"],
    )
    assert res_follow["status"] == 200
    assert res_follow["redirect_count"] == 1

    # 11. Redirect to disallowed destination: refused
    url_disallowed = f"http://127.0.0.1:{port1}/redirect-disallowed"
    with pytest.raises(PermissionError, match="redirect to unauthorized destination"):
        store.execute_network_request(
            session_id,
            url_disallowed,
            redirect_policy="follow",
            allowed_destinations=["127.0.0.1"],
        )

    # 12. Cross-origin redirect strips credential
    url_cross = f"http://127.0.0.1:{port1}/redirect-other-origin"
    res_cross = store.execute_network_request(
        session_id,
        url_cross,
        credential_id="cred-1",
        headers={"X-Api-Key": "synthetic-api-key", "X-Session-Token": "synthetic-session-token"},
        redirect_policy="follow",
        allowed_destinations=["127.0.0.1"],
    )
    assert res_cross["status"] == 200
    cross_data = json.loads(res_cross["body"])
    # Credential must be stripped because origin changed (port1 -> port2)!
    assert cross_data["auth"] == ""
    assert cross_data["api_key"] == ""
    assert cross_data["token"] == ""
    before_userinfo = len(server2.received)
    with pytest.raises(ValueError, match="URL credentials are disallowed"):
        store.execute_network_request(
            session_id, f"http://127.0.0.1:{port1}/redirect-userinfo",
            allowed_destinations=["127.0.0.1"], idempotency_key="network-userinfo",
        )
    assert len(server2.received) == before_userinfo
    assert store._connection.execute(
        "SELECT COUNT(*) FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
        ("", "network-userinfo"),
    ).fetchone()[0] == 0

    with pytest.raises(PermissionError, match="cross-origin redirect with request body"):
        store.execute_network_request(
            session_id,
            f"http://127.0.0.1:{port1}/redirect-other-origin-post",
            method="POST",
            body="private-request-body",
            redirect_policy="follow",
            allowed_destinations=["127.0.0.1"],
        )
    assert server2.post_bodies == []

    # 13. Revoke capability immediately denies subsequent request
    store.revoke_capability(session_id, str(project_root), grant_net["id"])
    with pytest.raises(PermissionError, match="capability network.outbound not granted"):
        store.execute_network_request(session_id, url_echo, allowed_destinations=["127.0.0.1"])

    # Re-grant network for timeout and cancellation tests
    store.grant_capability(session_id, str(project_root), "network.outbound", "network.outbound")

    # 14. Timeout
    url_slow = f"http://127.0.0.1:{port1}/slow"
    before_timeout = len(store.events_after(session_id, 0))
    with pytest.raises(TimeoutError, match="timed out"):
        store.execute_network_request(
            session_id,
            url_slow,
            timeout_ms=100,
            allowed_destinations=["127.0.0.1"],
            idempotency_key="network-timeout",
        )
    timeout_audits = [json.loads(event["payload_json"])
                      for event in store.events_after(session_id, 0)[before_timeout:]
                      if event["type"] == "audit.network.request"]
    assert len(timeout_audits) == 1
    assert timeout_audits[0]["decision"] == "timed_out"
    assert timeout_audits[0]["outcome"] == "unknown"
    assert store._connection.execute(
        "SELECT COUNT(*) FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
        ("", "network-timeout"),
    ).fetchone()[0] == 0

    # 15. Cancellation
    with pytest.raises(InterruptedError, match="cancelled"):
        store.execute_network_request(
            session_id,
            url_echo,
            allowed_destinations=["127.0.0.1"],
            cancelled=lambda: True,
        )

    server2.request_seen.clear()
    before_cancel = len(store.events_after(session_id, 0))
    with pytest.raises(InterruptedError, match="cancelled"):
        store.execute_network_request(
            session_id, f"http://127.0.0.1:{port2}/auth-echo",
            allowed_destinations=["127.0.0.1"], cancelled=server2.request_seen.is_set,
            idempotency_key="network-cancel-after-dispatch",
        )
    cancel_audits = [json.loads(event["payload_json"])
                     for event in store.events_after(session_id, 0)[before_cancel:]
                     if event["type"] == "audit.network.request"]
    assert len(cancel_audits) == 1
    assert cancel_audits[0]["decision"] == "cancelled"
    assert cancel_audits[0]["outcome"] == "unknown"
    assert store._connection.execute(
        "SELECT COUNT(*) FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
        ("", "network-cancel-after-dispatch"),
    ).fetchone()[0] == 0

    # Verify audit event redaction
    events = store.events_after(session_id, 0)
    net_events = [e for e in events if e["type"] == "audit.network.request"]
    assert len(net_events) > 0
    dumped = json.dumps([dict(e) for e in net_events])
    assert "secret-bear-token" not in dumped


def test_restart_preserves_credentials_and_redaction(tmp_path, http_fixtures):
    port1, _, _ = http_fixtures
    db_file = tmp_path / "host.sqlite"
    project_root = tmp_path / "project"
    project_root.mkdir()

    s1 = HostStore(db_file)
    session = s1.create_session(str(project_root), "Restart Net Session")
    session_id = session["id"]

    s1.set_credential(
        id="cred-persist",
        credential_type="user",
        purpose="api",
        secret_value="persistent-secret-999",
    )
    s1.grant_capability(session_id, str(project_root), "network.outbound", "network.outbound")
    s1.grant_capability(session_id, str(project_root), "credentials.user", "credentials.user")

    # Close and reopen
    s2 = HostStore(db_file)
    res = s2.execute_network_request(
        session_id,
        f"http://127.0.0.1:{port1}/auth-echo",
        credential_id="cred-persist",
        allowed_destinations=["127.0.0.1"],
    )
    assert res["status"] == 200
    assert json.loads(res["body"])["auth"] == "Bearer [redacted]"

    # Check snapshots and events for secrets
    snap = s2.snapshot(session_id, 0)
    assert "persistent-secret-999" not in str(snap)
