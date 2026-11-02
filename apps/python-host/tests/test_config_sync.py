import json
from datetime import datetime, timedelta, timezone

import pytest

from pi_host.config_sync import (
    _S3,
    _decrypt,
    _encrypt,
    _new_vault,
    _open_vault,
)
from pi_host.store import HostStore


def test_vault_round_trip_rejects_wrong_password_and_tampering():
    header, key = _new_vault("correct horse", "vault-1")
    assert _open_vault(header, "correct horse") == key
    with pytest.raises(ValueError, match="CONFIG_SYNC_CRYPTO"):
        _open_vault(header, "wrong horse")

    blob = bytearray(_encrypt(key, "test", "vault-1", b"payload"))
    blob[-1] ^= 1
    with pytest.raises(ValueError, match="CONFIG_SYNC_CRYPTO"):
        _decrypt(key, "test", "vault-1", bytes(blob))


def test_s3_endpoint_and_bucket_policy():
    with pytest.raises(ValueError, match="CONFIG_SYNC_INVALID"):
        _S3({"endpoint": "http://example.com", "region": "us-east-1", "bucket": "bucket"}, "secret", None)
    with pytest.raises(ValueError, match="CONFIG_SYNC_INVALID"):
        _S3({"endpoint": "https://127.0.0.1", "region": "us-east-1", "bucket": "bucket"}, "secret", None)
    with pytest.raises(ValueError, match="CONFIG_SYNC_INVALID"):
        _S3({"endpoint": "https://s3.example.com", "region": "us-east-1", "bucket": "Bad_Bucket"}, "secret", None)


def test_configure_capture_and_apply_use_portable_wire_names(tmp_path):
    source = HostStore(tmp_path / "source.sqlite")
    source.set_setting("app", {"theme": "light", "localOnly": True}, "app")
    source.create_provider(
        id="provider-1",
        name="Portable",
        vendor_key="custom",
        base_url="https://provider.example",
        models_json='[{"id":"model-1"}]',
        config_json='{"headers":{"x-test":"yes"}}',
    )
    sync = source.config_sync
    state = sync.configure({
        "endpoint": "https://s3.example.com",
        "region": "us-east-1",
        "bucket": "bucket-name",
        "accessKeyId": "access-key",
        "secretAccessKey": "secret",
        "backupPassword": "backup-password",
        "categories": {
            "application": True,
            "providers": True,
            "mcp": False,
            "skills": False,
            "subagents": False,
            "instructions": False,
            "plugins": False,
            "automation": False,
            "memory": False,
        },
    })
    assert state["configured"] is True
    snapshot = sync.capture(sync._config(), sync._key)
    entities = snapshot["manifest"]["entities"]
    provider = next(item for item in entities if item["domain"] == "providers")
    assert provider["payload"]["vendorKey"] == "custom"
    assert provider["payload"]["models"] == [{"id": "model-1"}]
    assert "vendor_key" not in provider["payload"]

    target = HostStore(tmp_path / "target.sqlite")
    target_sync = target.config_sync
    target_sync.configure({
        "endpoint": "https://s3.example.com",
        "region": "us-east-1",
        "bucket": "bucket-name",
        "accessKeyId": "access-key",
        "secretAccessKey": "secret",
        "backupPassword": "backup-password",
    })
    for entity in entities:
        target_sync._apply_entity(entity, snapshot["resources"], target_sync._config())
    assert target.get_setting("app") == {"theme": "light"}
    assert target.get_provider("provider-1")["models_json"] == '[{"id":"model-1"}]'
    assert json.loads(target.get_provider("provider-1")["config_json"]) == {"headers": {"x-test": "yes"}}
    source.close()
    target.close()


def test_config_sync_state_keeps_credentials_out_of_public_state(tmp_path):
    store = HostStore(tmp_path / "host.sqlite")
    state = store.config_sync.configure({
        "endpoint": "https://s3.example.com",
        "region": "us-east-1",
        "bucket": "bucket-name",
        "accessKeyId": "access-key",
        "secretAccessKey": "do-not-return",
        "backupPassword": "password",
    })
    serialized = json.dumps(state)
    assert "do-not-return" not in serialized
    assert "password" not in serialized
    store.close()


def test_automatic_sync_observes_local_debounce_before_running(tmp_path, monkeypatch):
    store = HostStore(tmp_path / "host.sqlite")
    sync = store.config_sync
    config = {
        "stateId": "state-1",
        "vaultId": "vault-1",
        "vaultHeader": {},
        "enabled": True,
        "automaticSync": True,
        "paused": False,
    }
    store.set_setting("configSyncS3", config, "config")
    sync._key = b"k" * 32
    snapshot = {"manifest": {"entities": []}, "resources": {}}
    monkeypatch.setattr(sync, "capture", lambda *_args: snapshot)
    calls = []
    monkeypatch.setattr(sync, "sync_now", lambda: calls.append(True) or sync.state())

    sync.sync_if_enabled()
    assert calls == []
    config = sync._config()
    config["localChangeSeenAt"] = (
        datetime.now(timezone.utc) - timedelta(seconds=31)
    ).isoformat()
    sync._save_config(config)
    sync.sync_if_enabled()
    assert calls == [True]
    store.close()
