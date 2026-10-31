import json
import sqlite3
import pytest
from pathlib import Path
from pi_host.store import HostStore
from pi_host.secrets import SecretStore, secret_ref_for_provider
from pi_host.upgrade import upgrade_rust_database, PYTHON_SCHEMA_VERSION


def create_mock_rust_v27_provider_db(root: Path) -> tuple[Path, SecretStore]:
    db_path = root / "loom.sqlite"
    secrets_dir = root / "secrets"
    secrets_dir.mkdir(parents=True, exist_ok=True)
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

        CREATE TABLE providers (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            vendor_key TEXT NOT NULL DEFAULT 'custom',
            type TEXT NOT NULL DEFAULT 'openai_compatible',
            protocol TEXT NOT NULL DEFAULT 'openai_compatible',
            api_style TEXT,
            auth_kind TEXT NOT NULL DEFAULT 'api_key_and_base_url',
            base_url TEXT,
            enabled INTEGER NOT NULL DEFAULT 1,
            secret_ref TEXT,
            default_model_id TEXT,
            config_json TEXT NOT NULL DEFAULT '{}',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE models (
            provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
            model_id TEXT NOT NULL,
            display_name TEXT NOT NULL,
            source TEXT NOT NULL DEFAULT 'user',
            capabilities_json TEXT NOT NULL DEFAULT '[]',
            context_window INTEGER,
            max_output_tokens INTEGER,
            deprecated INTEGER NOT NULL DEFAULT 0,
            discovery_state TEXT,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (provider_id, model_id)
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

    # Insert projects & session
    proj_path = str(root / "project")
    conn.execute(
        "INSERT INTO projects VALUES (1, ?, 'Test Project', '2026-10-20T10:00:00Z', '2026-10-25T12:00:00Z', 1)",
        (proj_path,),
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('sess_1', 1, 'Provider Session', '2026-10-20T10:05:00Z', '2026-10-25T12:30:00Z', NULL, 'agent', 'inherit')"
    )
    conn.execute(
        "INSERT INTO turns VALUES ('turn_1', 'sess_1', 'completed', '2026-10-20T10:06:00Z', '2026-10-20T10:07:00Z', NULL, NULL)"
    )

    # Insert settings into kv
    app_settings = {
        "theme": "dark",
        "language": "zh",
        "defaultProviderId": "prov_valid",
        "defaultModelId": "model_1",
    }
    unrelated_settings = {"unrelated_key": "unrelated_value", "number": 42}
    conn.execute(
        "INSERT INTO kv (ns, key, value_json, updated_at) VALUES ('app', 'app', ?, 1700000000)",
        (json.dumps(app_settings),),
    )
    conn.execute(
        "INSERT INTO kv (ns, key, value_json, updated_at) VALUES ('plugin_custom', 'config', ?, 1700000000)",
        (json.dumps(unrelated_settings),),
    )

    # Insert providers
    ref_valid = secret_ref_for_provider("prov_valid")
    ref_incompat = secret_ref_for_provider("prov_incompat")
    ref_missing = secret_ref_for_provider("prov_missing")

    conn.execute(
        """
        INSERT INTO providers (id, name, vendor_key, api_style, auth_kind, base_url, enabled, secret_ref, default_model_id, config_json, created_at, updated_at)
        VALUES ('prov_valid', 'Valid Provider', 'custom', 'openai-chat', 'api_key', 'http://127.0.0.1:8000/v1', 1, ?, 'model_1', '{}', 1700000000, 1700000000)
        """,
        (ref_valid,),
    )
    conn.execute(
        """
        INSERT INTO providers (id, name, vendor_key, api_style, auth_kind, base_url, enabled, secret_ref, default_model_id, config_json, created_at, updated_at)
        VALUES ('prov_incompat', 'Incompatible Provider', 'custom', 'openai-chat', 'api_key', 'http://127.0.0.1:8001/v1', 1, ?, 'model_2', '{}', 1700000000, 1700000000)
        """,
        (ref_incompat,),
    )
    conn.execute(
        """
        INSERT INTO providers (id, name, vendor_key, api_style, auth_kind, base_url, enabled, secret_ref, default_model_id, config_json, created_at, updated_at)
        VALUES ('prov_missing', 'Missing Secret Provider', 'custom', 'openai-chat', 'api_key', 'http://127.0.0.1:8002/v1', 1, ?, 'model_3', '{}', 1700000000, 1700000000)
        """,
        (ref_missing,),
    )
    conn.execute(
        """
        INSERT INTO providers (id, name, vendor_key, api_style, auth_kind, base_url, enabled, secret_ref, default_model_id, config_json, created_at, updated_at)
        VALUES ('prov_none', 'No Auth Provider', 'custom', 'openai-chat', 'none', 'http://127.0.0.1:8003/v1', 1, NULL, 'model_4', '{}', 1700000000, 1700000000)
        """
    )

    # Insert models
    conn.execute(
        """
        INSERT INTO models (provider_id, model_id, display_name, capabilities_json, context_window, max_output_tokens, updated_at)
        VALUES ('prov_valid', 'model_1', 'Model One', '["chat", "streaming"]', 128000, 4096, 1700000000)
        """
    )
    conn.execute(
        """
        INSERT INTO models (provider_id, model_id, display_name, capabilities_json, context_window, max_output_tokens, updated_at)
        VALUES ('prov_valid', 'model_1_pro', 'Model One Pro', '["chat", "reasoning"]', 200000, 8192, 1700000000)
        """
    )

    conn.commit()
    conn.close()

    # Write secrets
    secrets.set(ref_valid, "sk-valid-test-key-42")

    # Incompatible secret file: write an un-decryptable raw blob
    incompat_path = secrets._path_for(ref_incompat)
    incompat_path.write_text("not-a-valid-base64-blob-or-wrong-hmac", encoding="ascii")

    return db_path, secrets


def test_upgrade_settings_and_providers(tmp_path: Path):
    db_path, secrets = create_mock_rust_v27_provider_db(tmp_path)
    summary = upgrade_rust_database(db_path)

    assert summary["sourceVersion"] == 27
    assert summary["providers"]["count"] == 4
    assert summary["settings"]["count"] >= 2
    assert summary["status"] == "complete"

    conn = sqlite3.connect(db_path)
    assert conn.execute("PRAGMA user_version").fetchone()[0] == PYTHON_SCHEMA_VERSION

    # Unrelated tables models and secrets_meta are dropped
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()}
    assert "models" not in tables
    assert "secrets_meta" not in tables
    assert "providers" in tables
    assert "kv" in tables
    conn.close()

    # Open with HostStore
    store = HostStore(db_path)

    # 1. Check settings
    app_cfg = store.get_setting("app")
    assert app_cfg is not None
    assert app_cfg["theme"] == "dark"
    assert app_cfg["language"] == "zh"
    assert app_cfg["defaultProviderId"] == "prov_valid"

    unrelated_cfg = store.get_setting("config", ns="plugin_custom")
    assert unrelated_cfg is not None
    assert unrelated_cfg["unrelated_key"] == "unrelated_value"
    assert unrelated_cfg["number"] == 42

    # 2. Check provider records and models_json
    prov_valid = store.get_provider("prov_valid")
    assert prov_valid is not None
    assert prov_valid["name"] == "Valid Provider"
    assert prov_valid["has_secret"] is True
    models = json.loads(prov_valid["models_json"])
    assert len(models) == 2
    assert models[0]["id"] == "model_1"
    assert models[0]["name"] == "Model One"
    assert models[0]["contextWindow"] == 128000
    assert models[1]["id"] == "model_1_pro"

    # Incompatible secret: has_secret is False (recoverable explicit state)
    prov_incompat = store.get_provider("prov_incompat")
    assert prov_incompat is not None
    assert prov_incompat["has_secret"] is False

    # Missing secret: has_secret is False
    prov_missing = store.get_provider("prov_missing")
    assert prov_missing is not None
    assert prov_missing["has_secret"] is False

    # None auth: has_secret is False
    prov_none = store.get_provider("prov_none")
    assert prov_none is not None
    assert prov_none["has_secret"] is False

    # 3. Secret resolution
    admission = store.begin_turn("sess_1", runtime_generation=1, owner="electron-main")

    # Valid secret resolves successfully
    resolved = store.resolve_provider_secret(
        session_id="sess_1",
        provider_id="prov_valid",
        turn_id=admission["id"],
        runtime_generation=admission["runtime_generation"],
        owner=admission["owner"],
        lease_token=admission["lease_token"],
        principal="electron-main",
    )
    assert resolved["secret_value"] == "sk-valid-test-key-42"

    # Incompatible secret raises PROVIDER_SECRET_MISSING without crashing
    with pytest.raises(ValueError, match="PROVIDER_SECRET_MISSING"):
        store.resolve_provider_secret(
            session_id="sess_1",
            provider_id="prov_incompat",
            turn_id=admission["id"],
            runtime_generation=admission["runtime_generation"],
            owner=admission["owner"],
            lease_token=admission["lease_token"],
            principal="electron-main",
        )

    # Missing secret raises PROVIDER_SECRET_MISSING
    with pytest.raises(ValueError, match="PROVIDER_SECRET_MISSING"):
        store.resolve_provider_secret(
            session_id="sess_1",
            provider_id="prov_missing",
            turn_id=admission["id"],
            runtime_generation=admission["runtime_generation"],
            owner=admission["owner"],
            lease_token=admission["lease_token"],
            principal="electron-main",
        )

    # Recoverable: set new secret for prov_incompat and prov_missing
    store.set_provider_secret("prov_missing", "sk-new-recovered-secret")
    prov_missing_recovered = store.get_provider("prov_missing")
    assert prov_missing_recovered["has_secret"] is True
    resolved_rec = store.resolve_provider_secret(
        session_id="sess_1",
        provider_id="prov_missing",
        turn_id=admission["id"],
        runtime_generation=admission["runtime_generation"],
        owner=admission["owner"],
        lease_token=admission["lease_token"],
        principal="electron-main",
    )
    assert resolved_rec["secret_value"] == "sk-new-recovered-secret"


def test_fault_injection_and_rollback_providers_settings(tmp_path: Path):
    stages = ["SETTINGS", "PROVIDERS"]

    for stage in stages:
        for when in ("before", "after"):
            sub = tmp_path / f"fault_{stage}_{when}"
            sub.mkdir()
            db_path, _ = create_mock_rust_v27_provider_db(sub)

            def injector(s, w):
                if s == stage and w == when:
                    raise RuntimeError(f"injected fault at {stage} {when}")

            with pytest.raises(RuntimeError, match="injected fault"):
                upgrade_rust_database(db_path, fault_injector=injector)

            # Assert database was restored to exact original Rust v27 state
            conn = sqlite3.connect(db_path)
            assert conn.execute("PRAGMA user_version").fetchone()[0] == 27
            assert conn.execute("SELECT COUNT(*) FROM providers").fetchone()[0] == 4
            assert conn.execute("SELECT COUNT(*) FROM kv").fetchone()[0] == 2
            assert conn.execute("SELECT COUNT(*) FROM models").fetchone()[0] == 2
            conn.close()
