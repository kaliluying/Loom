import json
import sqlite3
import pytest
from pathlib import Path
from pi_host.store import HostStore
from pi_host.secrets import SecretStore, secret_ref_for_credential
from pi_host.upgrade import upgrade_rust_database, PYTHON_SCHEMA_VERSION


def create_mock_rust_v27_extension_db(root: Path) -> tuple[Path, SecretStore]:
    db_path = root / "loom.sqlite"
    secrets = SecretStore(root)

    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        PRAGMA user_version = 27;

        CREATE TABLE projects (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            path TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            created_at TEXT NOT NULL,
            last_opened_at TEXT NOT NULL,
            pinned INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            project_id INTEGER REFERENCES projects(id),
            title TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT,
            mode TEXT NOT NULL DEFAULT 'agent',
            permission_mode TEXT NOT NULL DEFAULT 'inherit'
        );

        CREATE TABLE turns (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES sessions(id),
            status TEXT NOT NULL,
            started_at TEXT NOT NULL,
            ended_at TEXT,
            error_code TEXT,
            usage_json TEXT
        );

        CREATE TABLE messages (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES sessions(id),
            turn_id TEXT,
            role TEXT NOT NULL,
            text TEXT,
            tool_name TEXT,
            is_error INTEGER NOT NULL DEFAULT 0,
            seq INTEGER NOT NULL,
            created_at TEXT NOT NULL
        );

        CREATE TABLE kv (
            ns TEXT NOT NULL,
            key TEXT NOT NULL,
            value_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (ns, key)
        );

        CREATE TABLE secrets_meta (
            secret_ref TEXT PRIMARY KEY,
            owner_kind TEXT NOT NULL DEFAULT 'provider',
            owner_id TEXT,
            kind TEXT NOT NULL DEFAULT 'api_key',
            backend TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );
        """
    )

    proj_path = str(root / "project")
    conn.execute(
        "INSERT INTO projects VALUES (1, ?, 'Extension Project', '2026-10-20T10:00:00Z', '2026-10-25T12:00:00Z', 1)",
        (proj_path,),
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('sess_ext_1', 1, 'Ext Session', '2026-10-20T10:05:00Z', '2026-10-25T12:30:00Z', NULL, 'agent', 'inherit')"
    )
    conn.execute(
        "INSERT INTO turns VALUES ('turn_ext_1', 'sess_ext_1', 'completed', '2026-10-20T10:06:00Z', '2026-10-20T10:07:00Z', NULL, NULL)"
    )

    # Insert credentials into secrets_meta
    ref_mcp = secret_ref_for_credential("mcp", "srv_custom", "default")
    ref_user = secret_ref_for_credential("user", "user_token", "default")

    conn.execute(
        "INSERT INTO secrets_meta VALUES (?, 'mcp', 'srv_custom', 'api_key', 'keychain', 1700000000)",
        (ref_mcp,),
    )
    conn.execute(
        "INSERT INTO secrets_meta VALUES (?, 'user', 'user_token', 'token', 'keychain', 1700000000)",
        (ref_user,),
    )

    conn.commit()
    conn.close()

    # Store secrets
    secrets.set(ref_mcp, "mcp-secret-val-123")
    secrets.set(ref_user, "user-secret-val-456")

    # Write MCP server config files
    servers_dir = root / ".agents" / "servers"
    servers_dir.mkdir(parents=True, exist_ok=True)

    # 1. Valid stdio server
    (servers_dir / "srv_stdio.json").write_text(
        json.dumps({
            "id": "srv_stdio",
            "label": "Stdio Server",
            "transport": "stdio",
            "command": "node",
            "args": ["server.js"],
            "env": {"DEBUG": "1"},
        }),
        encoding="utf-8",
    )

    # 2. Valid http server
    (servers_dir / "srv_http.json").write_text(
        json.dumps({
            "id": "srv_http",
            "label": "HTTP Server",
            "transport": "http",
            "url": "http://127.0.0.1:9090/mcp",
            "headers": {"X-Custom": "header"},
        }),
        encoding="utf-8",
    )

    # 3. Disabled server
    (servers_dir / "srv_disabled.json").write_text(
        json.dumps({
            "id": "srv_disabled",
            "label": "Disabled Server",
            "transport": "stdio",
            "command": "python",
        }),
        encoding="utf-8",
    )

    # 4. Corrupted server JSON (must not crash migration)
    (servers_dir / "corrupted_server.json").write_text(
        "{ this is invalid json and corrupted content",
        encoding="utf-8",
    )

    # Capability state: disable srv_disabled
    cap_dir = root / "agent-capabilities"
    cap_dir.mkdir(parents=True, exist_ok=True)
    (cap_dir / "mcp.json").write_text(
        json.dumps({
            "values": {
                json.dumps({"kind": "mcp", "level": "global", "id": "srv_stdio"}): True,
                json.dumps({"kind": "mcp", "level": "global", "id": "srv_disabled"}): False,
            }
        }),
        encoding="utf-8",
    )

    # Plugin registry with contributed MCP server
    plugins_dir = root / "plugins"
    plugins_dir.mkdir(parents=True, exist_ok=True)
    (plugins_dir / "registry.json").write_text(
        json.dumps([
            {
                "id": "fixture.plugin",
                "name": "Fixture Plugin",
                "version": "1.0.0",
                "enabled": True,
                "contributes": {
                    "mcpServers": [
                        {
                            "id": "plugin_mcp",
                            "label": "Contributed MCP",
                            "transport": "stdio",
                            "command": "cat",
                        }
                    ]
                },
            }
        ]),
        encoding="utf-8",
    )

    return db_path, secrets


def test_upgrade_extensions_and_mcp_servers(tmp_path: Path):
    db_path, secrets = create_mock_rust_v27_extension_db(tmp_path)
    summary = upgrade_rust_database(db_path)

    assert summary["sourceVersion"] == 27
    assert summary["status"] == "complete"
    assert summary["mcpServers"]["count"] >= 4
    assert summary["credentials"]["count"] == 2

    conn = sqlite3.connect(db_path)
    assert conn.execute("PRAGMA user_version").fetchone()[0] == PYTHON_SCHEMA_VERSION

    # Unrelated tables dropped
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()}
    assert "secrets_meta" not in tables
    assert "mcp_servers" in tables
    assert "credentials" in tables
    conn.close()

    # Open with HostStore
    store = HostStore(db_path)

    # 1. MCP servers verified
    servers = store.list_mcp_servers(include_disabled=True)
    server_ids = {s["id"] for s in servers}
    assert "srv_stdio" in server_ids
    assert "srv_http" in server_ids
    assert "srv_disabled" in server_ids
    assert "plugin_mcp" in server_ids
    assert "corrupted_server" not in server_ids

    stdio_srv = store.get_mcp_server("srv_stdio")
    assert stdio_srv["label"] == "Stdio Server"
    assert stdio_srv["enabled"] is True
    assert stdio_srv["args"] == ["server.js"]
    assert stdio_srv["env"] == {"DEBUG": "1"}

    disabled_srv = store.get_mcp_server("srv_disabled")
    assert disabled_srv["enabled"] is False

    http_srv = store.get_mcp_server("srv_http")
    assert http_srv["transport"] == "http"
    assert http_srv["url"] == "http://127.0.0.1:9090/mcp"
    assert http_srv["headers"] == {"X-Custom": "header"}

    plugin_srv = store.get_mcp_server("plugin_mcp")
    assert plugin_srv["label"] == "Contributed MCP"
    assert plugin_srv["enabled"] is True

    # 2. Credentials verified
    creds = store.list_credentials()
    assert len(creds) == 2
    cred_types = {c["id"]: c["credential_type"] for c in creds}
    assert cred_types["srv_custom"] == "mcp"
    assert cred_types["user_token"] == "user"

    mcp_cred = store.get_credential("srv_custom")
    assert mcp_cred["has_secret"] is True
    assert secrets.get(mcp_cred["secret_ref"]) == "mcp-secret-val-123"

    # 3. Principal boundaries & Tool admission
    admission = store.begin_turn("sess_ext_1", runtime_generation=1, owner="electron-main")

    # MCP tool admission: requires mcp.call capability
    # Unregistered/undeclared tool is rejected
    with pytest.raises(PermissionError):
        store.admit_mcp_tool(
            session_id="sess_ext_1",
            server_id="srv_stdio",
            tool_name="unregistered_tool",
            turn_id=admission["id"],
            runtime_generation=admission["runtime_generation"],
            owner=admission["owner"],
            lease_token=admission["lease_token"],
        )

    # Capability ceiling enforcement: MCP principal cannot access user credentials
    with pytest.raises(PermissionError):
        store.resolve_provider_secret(
            session_id="sess_ext_1",
            provider_id="any-provider",
            turn_id=admission["id"],
            runtime_generation=admission["runtime_generation"],
            owner=admission["owner"],
            lease_token=admission["lease_token"],
            principal="mcp:srv_stdio",
        )


def test_fault_injection_and_rollback_extensions(tmp_path: Path):
    for when in ("before", "after"):
        sub = tmp_path / f"fault_EXTENSIONS_{when}"
        sub.mkdir()
        db_path, _ = create_mock_rust_v27_extension_db(sub)

        def injector(s, w):
            if s == "EXTENSIONS" and w == when:
                raise RuntimeError(f"injected fault at EXTENSIONS {when}")

        with pytest.raises(RuntimeError, match="injected fault"):
            upgrade_rust_database(db_path, fault_injector=injector)

        # Assert database was restored to exact original Rust v27 state
        conn = sqlite3.connect(db_path)
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 27
        assert conn.execute("SELECT COUNT(*) FROM secrets_meta").fetchone()[0] == 2
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()}
        assert "secrets_meta" in tables
        assert "mcp_servers" not in tables
        assert "credentials" not in tables
        conn.close()
