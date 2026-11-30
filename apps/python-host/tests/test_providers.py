import hashlib
import json
import sqlite3
import pytest
from pi_host.store import HostStore
from pi_host.secrets import secret_ref_for_provider_oauth


@pytest.fixture
def store(tmp_path):
    db = tmp_path / "test.db"
    return HostStore(db)


def test_create_and_get_provider(store):
    created = store.create_provider(
        id="test-p1",
        name="Test Provider",
        vendor_key="openai",
        base_url="https://api.example.com/v1",
        api_style="openai-chat",
        auth_kind="api_key_and_base_url",
        secret_value="sk-secret-12345",
    )
    assert created["id"] == "test-p1"
    assert created["name"] == "Test Provider"
    assert created["has_secret"] is True
    assert created["enabled"] is True

    fetched = store.get_provider("test-p1")
    assert fetched is not None
    assert fetched["id"] == "test-p1"
    assert fetched["has_secret"] is True


def test_create_provider_auth_none_clears_secret(store):
    p = store.create_provider(
        id="local-p1",
        name="Local Provider",
        auth_kind="none",
        secret_value="not-needed",
    )
    assert p["auth_kind"] == "none"
    assert p["has_secret"] is False
    assert p["secret_ref"] is None


def test_model_discovery_persists_and_refreshes_the_cached_list(store):
    provider_id = "model-cache"
    store.create_provider(id=provider_id, name="Model cache", models_json='[{"id":"First"}]')

    def discovered():
        return {
            model["modelId"]: model["discoveryState"]
            for model in store.list_provider_models(provider_id) if model["source"] == "discovered"
        }

    count, _ = store.cache_provider_models(provider_id, [{"id": "first"}, {"id": "temporary"}], True)
    assert count == 2
    assert discovered() == {"first": "published", "temporary": "published"}

    store.cache_provider_models(provider_id, [{"id": "second"}], False)
    assert discovered() == {"first": "published", "temporary": "published", "second": "published"}

    store.cache_provider_models(provider_id, [{"id": "second"}], True)
    assert discovered() == {"first": "unlisted", "second": "published"}

    store.update_provider(id=provider_id, models_json='[]')
    assert discovered() == {"second": "published"}


@pytest.mark.parametrize("change", [{"base_url": "https://other.example.test"}, {"api_style": "responses"}])
def test_provider_endpoint_change_clears_discovery_but_keeps_bindings(store, change):
    provider_id = "endpoint-change"
    store.create_provider(id=provider_id, name="Model cache", models_json='[{"id":"first"}]')
    store.cache_provider_models(provider_id, [{"id": "first"}], True)
    store.cache_provider_models(provider_id, [{"id": "second"}], True)
    store.update_provider(id=provider_id, name="New name")
    assert any(model["discoveryState"] == "unlisted" for model in store.list_provider_models(provider_id))

    store.update_provider(id=provider_id, **change)
    assert [(model["modelId"], model["source"], model["discoveryState"])
            for model in store.list_provider_models(provider_id)] == [("first", "user", None)]


def test_complete_discovery_marks_a_missing_legacy_default_unlisted(store):
    store.create_provider(id="legacy", name="Legacy", default_model_id="First")
    store.cache_provider_models("legacy", [{"id": "first"}], True)
    _, models = store.cache_provider_models("legacy", [{"id": "second"}], True)
    assert {model["modelId"]: model["discoveryState"] for model in models} == {
        "first": "unlisted", "second": "published",
    }


def test_create_provider_duplicate_and_validation(store):
    store.create_provider(id="p-dup", name="Original")
    with pytest.raises(ValueError, match="already exists"):
        store.create_provider(id="p-dup", name="Duplicate")
    with pytest.raises(ValueError, match="name must not be empty"):
        store.create_provider(name="   ")


def test_update_provider_and_secret_lifecycle(store):
    p = store.create_provider(
        id="up-p",
        name="Before",
        auth_kind="api_key_and_base_url",
        secret_value="sec-1",
    )
    assert p["has_secret"] is True

    # Update name and secret
    updated = store.update_provider(id="up-p", name="After", secret_value="sec-2")
    assert updated["name"] == "After"
    assert updated["has_secret"] is True

    # Switch to auth_kind: none clears secret
    switched = store.update_provider(id="up-p", auth_kind="none")
    assert switched["auth_kind"] == "none"
    assert switched["has_secret"] is False
    assert switched["secret_ref"] is None


def test_delete_provider_cascades_secret(store):
    store.create_provider(
        id="del-p",
        name="To Delete",
        secret_value="to-delete-sec",
    )
    assert store.get_provider("del-p")["has_secret"] is True
    assert store.delete_provider("del-p") is True
    assert store.get_provider("del-p") is None
    assert store.delete_provider("del-p") is False


def test_list_providers_disabled(store):
    store.create_provider(id="p-enabled", name="Enabled", enabled=True)
    store.create_provider(id="p-disabled", name="Disabled", enabled=False)

    active = store.list_providers(include_disabled=False)
    assert len(active) == 1
    assert active[0]["id"] == "p-enabled"

    all_p = store.list_providers(include_disabled=True)
    assert len(all_p) == 2


def test_resolve_provider_secret_principals_and_lease(store, tmp_path):
    proj = tmp_path / "proj"
    proj.mkdir()
    session = store.create_session(str(proj), "Session 1")
    store.create_provider(
        id="res-p",
        name="Resolve P",
        secret_value="super-secret-key-42",
    )

    # Untrusted principal denied
    with pytest.raises(PermissionError, match="unauthorized principal"):
        store.resolve_provider_secret(
            session_id=session["id"],
            provider_id="res-p",
            principal="untrusted-plugin",
        )

    # Active Turn lease enforcement
    turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
    # Invalid lease token
    with pytest.raises(PermissionError, match="TURN_LEASE"):
        store.resolve_provider_secret(
            session_id=session["id"],
            provider_id="res-p",
            turn_id=turn["id"],
            runtime_generation=1,
            owner="electron-main",
            lease_token="wrong-token",
            principal="electron-main",
        )

    # Valid resolution with active lease
    res = store.resolve_provider_secret(
        session_id=session["id"],
        provider_id="res-p",
        purpose="model.completion",
        turn_id=turn["id"],
        runtime_generation=1,
        owner="electron-main",
        lease_token=turn["lease_token"],
        principal="electron-main",
    )
    assert res["secret_value"] == "super-secret-key-42"
    assert res["auth_kind"] == "api_key_and_base_url"

    # Check audit events for secret redaction
    events = store.events_after(session["id"], 0)
    audit_events = [e for e in events if e["type"] == "audit.provider.secret"]
    assert len(audit_events) >= 2  # one denied, one allowed

    denied_payload = json.loads(audit_events[0]["payload_json"])
    assert denied_payload["decision"] == "denied"
    assert denied_payload["principal"] == "untrusted-plugin"
    assert denied_payload["secretLength"] == 0

    allowed_payload = json.loads(audit_events[-1]["payload_json"])
    assert allowed_payload["decision"] == "allowed"
    assert allowed_payload["secretLength"] == len("super-secret-key-42")
    assert allowed_payload["secretHash"] == hashlib.sha256(b"super-secret-key-42").hexdigest()
    # Ensure raw secret never appears anywhere in the event payload
    assert "super-secret-key-42" not in audit_events[-1]["payload_json"]


def test_resolve_missing_secret(store, tmp_path):
    proj = tmp_path / "proj2"
    proj.mkdir()
    session = store.create_session(str(proj), "Session 2")
    store.create_provider(
        id="missing-p",
        name="Missing Secret",
        auth_kind="api_key_and_base_url",
        secret_value="",
    )
    with pytest.raises(ValueError, match="PROVIDER_SECRET_MISSING"):
        store.resolve_provider_secret(
            session_id=session["id"],
            provider_id="missing-p",
            principal="agent-runtime",
        )


def test_restart_recovery(tmp_path):
    db = tmp_path / "restart.db"
    s1 = HostStore(db)
    s1.create_provider(
        id="restart-p",
        name="Restart Provider",
        secret_value="persistent-secret",
    )
    s1.close()

    # Re-open with new store instance
    s2 = HostStore(db)
    p = s2.get_provider("restart-p")
    assert p is not None
    assert p["has_secret"] is True
    resolved = s2.resolve_provider_secret(
        session_id="",
        provider_id="restart-p",
        principal="electron-main",
    )
    assert resolved["secret_value"] == "persistent-secret"
    s2.close()


@pytest.mark.parametrize("operation", ["rotate", "clear", "set-secret", "delete"])
def test_provider_write_failure_leaves_the_previous_credential(store, operation):
    row = store.create_provider(name="Before", secret_value="original-fixture")
    provider_id = row["id"]
    command = "DELETE" if operation == "delete" else "UPDATE"
    store._connection.execute(f"""
        CREATE TRIGGER reject_provider_write BEFORE {command} ON providers
        BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END
    """)

    with pytest.raises(sqlite3.IntegrityError, match="fixture write failure"):
        if operation == "rotate":
            store.update_provider(id=provider_id, name="After", secret_value="new-fixture")
        elif operation == "clear":
            store.update_provider(id=provider_id, auth_kind="none")
        elif operation == "set-secret":
            store.set_provider_secret(provider_id, "new-fixture")
        else:
            store.delete_provider(provider_id)

    assert store.get_provider(provider_id) == row
    assert store.resolve_provider_secret(provider_id=provider_id, session_id="")["secret_value"] == "original-fixture"


@pytest.mark.parametrize("replacement", ["replacement-fixture", ""])
def test_provider_credential_cleanup_recovers_after_restart(tmp_path, monkeypatch, replacement):
    database = tmp_path / "host.sqlite"
    original = HostStore(database)
    try:
        row = original.create_provider(name="Fixture", secret_value="original-fixture")
        monkeypatch.setattr(original, "_recover_provider_secrets", lambda: None)
        updated = original.set_provider_secret(row["id"], replacement)
        assert original.secrets.has(row["secret_ref"])
        if not replacement:
            with pytest.raises(ValueError, match="PROVIDER_SECRET_MISSING"):
                original.resolve_provider_secret(provider_id=row["id"], session_id="")
    finally:
        original.close()

    reopened = HostStore(database)
    try:
        assert not reopened.secrets.has(row["secret_ref"])
        assert reopened.get_provider(row["id"]) == updated
        if replacement:
            assert reopened.resolve_provider_secret(provider_id=row["id"], session_id="")["secret_value"] == replacement
    finally:
        reopened.close()


def test_recreated_provider_oauth_survives_cleanup_retry(tmp_path, monkeypatch):
    database = tmp_path / "host.sqlite"
    host = HostStore(database)
    try:
        row = host.create_provider(id="fixture", name="Fixture")
        ref = secret_ref_for_provider_oauth(row["id"])
        host.set_secret(ref, "retired-fixture")

        def fail_delete(*args, **kwargs):
            raise OSError("fixture cleanup failure")

        with monkeypatch.context() as patch:
            patch.setattr(host.secrets, "delete", fail_delete)
            assert host.delete_provider(row["id"])
            host.create_provider(id=row["id"], name="Re-created")
            assert host.get_secret(ref) is None
            assert not host.has_secret(ref)
            host.set_secret(ref, "replacement-fixture")
    finally:
        host.close()

    reopened = HostStore(database)
    try:
        assert reopened.get_secret(ref) == "replacement-fixture"
    finally:
        reopened.close()
