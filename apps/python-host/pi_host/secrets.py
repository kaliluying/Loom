from __future__ import annotations

import base64
import hashlib
import hmac
import os
from pathlib import Path
import secrets

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM


def secret_ref_for_provider(provider_id: str) -> str:
    return f"secret:provider:{provider_id}:api_key"


def secret_ref_for_provider_oauth(provider_id: str) -> str:
    return f"secret:provider:{provider_id}:oauth"


def secret_ref_for_credential(credential_type: str, credential_id: str, purpose: str = "") -> str:
    clean_purpose = purpose or "default"
    return f"secret:credential:{credential_type}:{credential_id}:{clean_purpose}"


class SecretStore:
    """Encrypted file-based secret store owned by the Python Host."""

    def __init__(self, data_dir: Path) -> None:
        self.dir = Path(data_dir) / "secrets"
        self.dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        self._key_path = self.dir / ".machine-key"
        if self._key_path.exists():
            key = self._key_path.read_bytes()
            if len(key) != 32:
                raise ValueError("invalid machine key length")
            self._key = key
        else:
            self._key = secrets.token_bytes(32)
            fd = os.open(str(self._key_path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as f:
                f.write(self._key)
                f.flush()
                os.fsync(fd)

    def _path_for(self, secret_ref: str) -> Path:
        ref_hash = hashlib.sha256(secret_ref.encode("utf-8")).hexdigest()
        return self.dir / f"{ref_hash}.bin"

    def _keystream(self, nonce: bytes, length: int) -> bytes:
        stream = bytearray()
        counter = 0
        while len(stream) < length:
            block = hmac.new(
                self._key, nonce + counter.to_bytes(4, "big"), hashlib.sha256
            ).digest()
            stream.extend(block)
            counter += 1
        return bytes(stream[:length])

    def _legacy_get(self, blob: bytes) -> str:
        if len(blob) < 48:
            raise ValueError("secret blob too short")
        nonce = blob[:16]
        tag = blob[16:48]
        ciphertext = blob[48:]
        expected_tag = hmac.new(
            self._key, b"auth:" + nonce + ciphertext, hashlib.sha256
        ).digest()
        if not hmac.compare_digest(tag, expected_tag):
            raise ValueError("secret authentication failed")
        keystream = self._keystream(nonce, len(ciphertext))
        plaintext = bytes(a ^ b for a, b in zip(ciphertext, keystream, strict=True))
        return plaintext.decode("utf-8")

    def _sync_directory(self) -> None:
        fd = os.open(self.dir, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)

    def set(self, secret_ref: str, value: str, *, durable: bool = False) -> None:
        if not secret_ref:
            raise ValueError("secret_ref required")
        plaintext = value.encode("utf-8")
        nonce = secrets.token_bytes(12)
        blob = nonce + AESGCM(self._key).encrypt(nonce, plaintext, None)
        encoded = base64.b64encode(blob).decode("ascii")
        path = self._path_for(secret_ref)
        temp_path = path.with_suffix(".tmp")
        fd = os.open(str(temp_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="ascii") as f:
            f.write(encoded)
            f.flush()
            os.fsync(fd)
        os.replace(temp_path, path)
        if durable:
            self._sync_directory()

    def get(self, secret_ref: str) -> str | None:
        path = self._path_for(secret_ref)
        if not path.exists():
            return None
        raw = path.read_text(encoding="ascii").strip()
        blob = base64.b64decode(raw)
        if len(blob) < 28:
            raise ValueError("secret blob too short")
        nonce = blob[:12]
        try:
            return AESGCM(self._key).decrypt(nonce, blob[12:], None).decode("utf-8")
        except (InvalidTag, UnicodeDecodeError) as exc:
            # Older Python slices used a private HMAC stream format. Read it so
            # existing files can be upgraded on the next write without loss.
            if len(blob) >= 48:
                return self._legacy_get(blob)
            raise ValueError("secret authentication failed") from exc

    def has(self, secret_ref: str) -> bool:
        return self._path_for(secret_ref).exists()

    def delete(self, secret_ref: str, *, durable: bool = False) -> None:
        path = self._path_for(secret_ref)
        path.unlink(missing_ok=True)
        if durable:
            path.with_suffix(".tmp").unlink(missing_ok=True)
            self._sync_directory()
