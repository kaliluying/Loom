from __future__ import annotations

import base64
import hashlib
import hmac
from pathlib import Path
import pytest

from pi_host.secrets import SecretStore, secret_ref_for_provider, secret_ref_for_provider_oauth


def test_secret_store_roundtrip_and_fresh_nonces(tmp_path: Path) -> None:
    store = SecretStore(tmp_path)
    ref = secret_ref_for_provider("openai")
    assert not store.has(ref)
    assert store.get(ref) is None

    store.set(ref, "sk-test-secret-12345")
    assert store.has(ref)
    assert store.get(ref) == "sk-test-secret-12345"

    # Second write with same value should use a different nonce
    blob1 = store._path_for(ref).read_text()
    store.set(ref, "sk-test-secret-12345")
    blob2 = store._path_for(ref).read_text()
    assert blob1 != blob2
    assert store.get(ref) == "sk-test-secret-12345"

    # Delete
    store.delete(ref)
    assert not store.has(ref)
    assert store.get(ref) is None


def test_secret_store_tampering_fails_authentication(tmp_path: Path) -> None:
    store = SecretStore(tmp_path)
    ref = secret_ref_for_provider("anthropic")
    store.set(ref, "sk-ant-test")

    path = store._path_for(ref)
    blob = bytearray(base64.b64decode(path.read_text().strip()))
    blob[-1] ^= 0x01  # flip bit in ciphertext
    path.write_text(base64.b64encode(blob).decode("ascii"))

    with pytest.raises(ValueError, match="secret authentication failed"):
        store.get(ref)


def test_secret_store_reads_rust_aes_gcm_blob(tmp_path: Path) -> None:
    key = bytes(range(32))
    secrets_dir = tmp_path / "secrets"
    secrets_dir.mkdir()
    (secrets_dir / ".machine-key").write_bytes(key)
    ref = secret_ref_for_provider("openai")
    path = secrets_dir / "98c9443fcbc5c60d4da31a04e6cf07028f6144cbfbdb0fd7b86f2e19b463280d.bin"
    path.write_text("CwoJCAcGBQQDAgEAU5Z0dF8QGeiN27cNAqFSeAYGwMXktbI1htFNv2eSmf0=")

    store = SecretStore(tmp_path)

    assert store.get(ref) == "sk-fixture-value"


def test_secret_store_reads_legacy_python_blob(tmp_path: Path) -> None:
    store = SecretStore(tmp_path)
    ref = secret_ref_for_provider("legacy")
    nonce = bytes(range(16))
    plaintext = b"legacy-value"
    keystream = store._keystream(nonce, len(plaintext))
    ciphertext = bytes(a ^ b for a, b in zip(plaintext, keystream))
    tag = hmac.new(store._key, b"auth:" + nonce + ciphertext, hashlib.sha256).digest()
    store._path_for(ref).write_text(base64.b64encode(nonce + tag + ciphertext).decode("ascii"))

    assert store.get(ref) == "legacy-value"


def test_secret_refs_distinct(tmp_path: Path) -> None:
    store = SecretStore(tmp_path)
    api_ref = secret_ref_for_provider("provider-1")
    oauth_ref = secret_ref_for_provider_oauth("provider-1")
    assert api_ref != oauth_ref

    store.set(api_ref, "api-key-val")
    store.set(oauth_ref, "oauth-val")
    assert store.get(api_ref) == "api-key-val"
    assert store.get(oauth_ref) == "oauth-val"

    store.delete(api_ref)
    assert store.get(api_ref) is None
    assert store.get(oauth_ref) == "oauth-val"
