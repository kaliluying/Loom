from __future__ import annotations
from .utc_time import utc_iso, utc_now_iso

import base64
import hashlib
import hmac
import ipaddress
import json
import os
import secrets
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.argon2 import Argon2id


DOMAINS = (
    "application",
    "providers",
    "mcp",
    "skills",
    "subagents",
    "instructions",
    "plugins",
    "automation",
    "memory",
)
APPLICATION_FIELDS = {
    "theme",
    "language",
    "fontFamily",
    "fontScale",
    "showThinking",
    "thinkingDisplayMode",
    "transcriptDisplayMode",
    "keepCommandsExpanded",
    "enterToSend",
    "largePasteThreshold",
    "defaultProviderId",
    "defaultModelId",
    "defaultMode",
    "infiniteProviderRetry",
    "keybindings",
    "linkOpenTarget",
    "contextUsageDisplay",
    "chatContentMaxWidth",
    "promptEnhancementCustomTemplate",
    "promptEnhancementUserTemplate",
    "promptEnhancementProviderId",
    "promptEnhancementModelId",
    "promptEnhancementThinkingLevel",
    "imageGeneration",
    "imageGenerationModels",
    "speech",
}
FORMAT = "pi-desktop-config-sync-s3"
REVISION_FORMAT = "pi-desktop-config-revision"
VAULT_FORMAT = "pi-desktop-config-vault"
MAX_OBJECT_BYTES = 64 * 1024 * 1024
MAX_ENTITIES = 4096
MAX_RESOURCES = 4096
MAX_SKILL_RESOURCES = 256
MAX_SKILL_RESOURCE_BYTES = 2 * 1024 * 1024
MAX_SKILL_RESOURCE_TOTAL_BYTES = 16 * 1024 * 1024
MAX_HISTORY = 30
MIN_MEMORY_KIB = 19_456
MAX_MEMORY_KIB = 1_048_576
MIN_ITERATIONS = 2
MAX_ITERATIONS = 12
MIN_LANES = 1
MAX_LANES = 8



def _error(code: str, message: str) -> ValueError:
    return ValueError(f"{code}: {message}")


def _json_bytes(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def _digest(value: Any) -> str:
    return hashlib.sha256(_json_bytes(value)).hexdigest()


def _entity_digest(value: dict[str, Any]) -> str:
    unsigned = {key: item for key, item in value.items() if key != "digest"}
    return _digest(unsigned)


def _safe_id(value: str, kind: str = "id") -> None:
    if (
        not value
        or len(value) > 128
        or "/" in value
        or "\\" in value
        or ".." in value
        or not all(char.isascii() and (char.isalnum() or char in "-_.:") for char in value)
    ):
        raise _error("CONFIG_SYNC_INVALID", f"unsafe {kind}")


def _entity(
    domain: str,
    entity_id: str,
    label: str,
    payload: dict[str, Any],
    *,
    requires_approval: bool = False,
    secret_bearing: bool = False,
    mapping_required: bool = False,
    resource_ids: list[str] | None = None,
    deleted: bool = False,
) -> dict[str, Any]:
    resources = sorted(resource_ids or [])
    item = {
        "domain": domain,
        "entityId": entity_id,
        "label": label,
        "deleted": deleted,
        "requiresApproval": requires_approval,
        "secretBearing": secret_bearing,
        "mappingRequired": mapping_required,
        "payload": payload,
        "resourceIds": resources,
    }
    item["digest"] = _entity_digest(item)
    return item


def _same_entity(left: dict[str, Any] | None, right: dict[str, Any] | None) -> bool:
    return bool(left and right and left.get("digest") == right.get("digest"))


def _same_entity_without_secrets(left: dict[str, Any] | None, right: dict[str, Any] | None) -> bool:
    if not left or not right or left.get("domain") != right.get("domain"):
        return False
    left_copy = json.loads(json.dumps(left))
    right_copy = json.loads(json.dumps(right))
    for value in (left_copy, right_copy):
        payload = value.get("payload") or {}
        for field in ("portableApiKey", "env", "headers"):
            payload.pop(field, None)
        value["payload"] = payload
        value["secretBearing"] = False
        value["digest"] = _entity_digest(value)
    return _same_entity(left_copy, right_copy)


def _derive(password: str, kdf: dict[str, Any]) -> bytes:
    if not password:
        raise _error("CONFIG_SYNC_INVALID", "backup password is required")
    if kdf.get("algorithm") != "argon2id":
        raise _error("CONFIG_SYNC_UNSUPPORTED", "vault KDF is not Argon2id")
    memory = int(kdf.get("memoryKib", 0))
    iterations = int(kdf.get("iterations", 0))
    lanes = int(kdf.get("parallelism", 0))
    try:
        salt = base64.b64decode(str(kdf["salt"]), validate=True)
    except (KeyError, ValueError, TypeError):
        raise _error("CONFIG_SYNC_INVALID", "vault KDF salt is invalid")
    if not MIN_MEMORY_KIB <= memory <= MAX_MEMORY_KIB:
        raise _error("CONFIG_SYNC_INVALID", "vault KDF memory is outside supported bounds")
    if not MIN_ITERATIONS <= iterations <= MAX_ITERATIONS:
        raise _error("CONFIG_SYNC_INVALID", "vault KDF iterations are outside supported bounds")
    if not MIN_LANES <= lanes <= MAX_LANES or not 16 <= len(salt) <= 64:
        raise _error("CONFIG_SYNC_INVALID", "vault KDF parameters are outside supported bounds")
    return Argon2id(
        salt=salt,
        length=32,
        iterations=iterations,
        lanes=lanes,
        memory_cost=memory,
    ).derive(password.encode())


def _domain_key(key: bytes, purpose: str, vault_id: str) -> bytes:
    material = (
        b"pi-desktop/config-sync/key/v2/"
        + len(purpose.encode()).to_bytes(8, "big")
        + purpose.encode()
        + len(vault_id.encode()).to_bytes(8, "big")
        + vault_id.encode()
        + key
    )
    return hashlib.sha256(material).digest()


def _aad(purpose: str, vault_id: str) -> bytes:
    return f"pi-desktop/config-sync/v2/{purpose}/{vault_id}".encode()


def _encrypt(key: bytes, purpose: str, vault_id: str, plain: bytes) -> bytes:
    nonce = secrets.token_bytes(12)
    cipher = AESGCM(_domain_key(key, purpose, vault_id))
    return nonce + cipher.encrypt(nonce, plain, _aad(purpose, vault_id))


def _decrypt(key: bytes, purpose: str, vault_id: str, blob: bytes) -> bytes:
    if len(blob) <= 12:
        raise _error("CONFIG_SYNC_CRYPTO", "encrypted object is truncated")
    try:
        return AESGCM(_domain_key(key, purpose, vault_id)).decrypt(
            blob[:12], blob[12:], _aad(purpose, vault_id)
        )
    except Exception as error:
        raise _error("CONFIG_SYNC_CRYPTO", "encrypted object authentication failed") from error


def _new_vault(password: str, vault_id: str) -> tuple[dict[str, Any], bytes]:
    _safe_id(vault_id, "vault id")
    kdf = {
        "algorithm": "argon2id",
        "memoryKib": 64 * 1024,
        "iterations": 3,
        "parallelism": 1,
        "salt": base64.b64encode(secrets.token_bytes(16)).decode(),
    }
    wrapping_key = _derive(password, kdf)
    vault_key = secrets.token_bytes(32)
    wrapped = _encrypt(wrapping_key, "vault-key", vault_id, vault_key)
    return (
        {
            "format": VAULT_FORMAT,
            "version": 2,
            "vaultId": vault_id,
            "cipher": "AES-256-GCM",
            "kdf": kdf,
            "wrapNonce": base64.b64encode(wrapped[:12]).decode(),
            "wrappedKey": base64.b64encode(wrapped[12:]).decode(),
        },
        vault_key,
    )


def _open_vault(header: dict[str, Any], password: str) -> bytes:
    if (
        header.get("format") != VAULT_FORMAT
        or header.get("version") != 2
        or header.get("cipher") != "AES-256-GCM"
    ):
        raise _error("CONFIG_SYNC_UNSUPPORTED", "unsupported vault format")
    vault_id = str(header.get("vaultId") or "")
    _safe_id(vault_id, "vault id")
    blob = base64.b64decode(str(header["wrapNonce"])) + base64.b64decode(str(header["wrappedKey"]))
    key = _derive(password, dict(header.get("kdf") or {}))
    value = _decrypt(key, "vault-key", vault_id, blob)
    if len(value) != 32:
        raise _error("CONFIG_SYNC_CRYPTO", "vault key has an invalid length")
    return value


def _rewrap_vault(header: dict[str, Any], key: bytes, password: str) -> dict[str, Any]:
    next_header, _ = _new_vault(password, str(header["vaultId"]))
    kdf = next_header["kdf"]
    wrapping = _derive(password, kdf)
    wrapped = _encrypt(wrapping, "vault-key", str(header["vaultId"]), key)
    next_header["wrapNonce"] = base64.b64encode(wrapped[:12]).decode()
    next_header["wrappedKey"] = base64.b64encode(wrapped[12:]).decode()
    return next_header


def _valid_etag(value: str | None) -> bool:
    return bool(value and value.startswith('"') and value.endswith('"') and "\n" not in value)


def _lan_host(host: str) -> bool:
    value = host.strip("[]").rstrip(".").lower()
    if value in {"localhost", "localhost.localdomain"} or value.endswith(".local"):
        return True
    try:
        address = ipaddress.ip_address(value)
    except ValueError:
        return False
    return address.is_loopback or address.is_private or address.is_link_local


def _validate_endpoint(endpoint: str, relaxed: bool) -> urllib.parse.SplitResult:
    parsed = urllib.parse.urlsplit(endpoint.strip())
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or parsed.path not in {"", "/"}
    ):
        raise _error("CONFIG_SYNC_INVALID", "S3 endpoint must be an HTTP(S) origin")
    if parsed.scheme == "http" and (not relaxed or not _lan_host(parsed.hostname)):
        raise _error("CONFIG_SYNC_INVALID", "HTTP requires relaxed policy and a private LAN endpoint")
    return parsed


class _S3:
    def __init__(self, config: dict[str, Any], secret: str, token: str | None) -> None:
        self.endpoint = _validate_endpoint(str(config.get("endpoint") or ""), bool(config.get("relaxedHttp")))
        self.region = str(config.get("region") or "")
        self.bucket = str(config.get("bucket") or "")
        self.prefix = str(config.get("prefix") or "").strip("/")
        self.access_key = str(config.get("accessKeyId") or "")
        self.secret = secret
        self.token = token
        self.path_style = bool(config.get("pathStyle"))
        if not self.region or not self.region.replace("-", "").isalnum():
            raise _error("CONFIG_SYNC_INVALID", "invalid S3 region")
        if not 3 <= len(self.bucket) <= 63 or not self.bucket.islower() or ".." in self.bucket:
            raise _error("CONFIG_SYNC_INVALID", "invalid S3 bucket")
        if not self.access_key or len(self.access_key) > 256 or not secret:
            raise _error("CONFIG_SYNC_INVALID", "invalid S3 credentials")
        if any(part in {"", ".", ".."} or not all(c.isalnum() or c in "-_.~ " for c in part) for part in self.prefix.split("/")):
            if self.prefix:
                raise _error("CONFIG_SYNC_INVALID", "unsafe S3 prefix")
        if self.path_style:
            self.base_host = self.endpoint.netloc
            self.base_path = f"/{self.bucket}"
        else:
            if _lan_host(self.endpoint.hostname or "") or _is_ip(self.endpoint.hostname or ""):
                raise _error("CONFIG_SYNC_INVALID", "virtual hosted S3 requires a DNS endpoint")
            self.base_host = f"{self.bucket}.{self.endpoint.netloc}"
            self.base_path = ""

    def _path(self, relative: str) -> tuple[str, str]:
        _safe_id(relative.replace("/", ":"), "remote path")
        key = "/".join(part for part in (self.prefix, relative.strip("/")) if part)
        path = (self.base_path + "/" + urllib.parse.quote(key, safe="/-_.~ ")) or "/"
        return key, path.replace(" ", "%20")

    def _request(self, method: str, relative: str, body: bytes = b"", headers: dict[str, str] | None = None) -> tuple[int, dict[str, str], bytes]:
        if len(body) > MAX_OBJECT_BYTES:
            raise _error("CONFIG_SYNC_LIMIT_EXCEEDED", "S3 object is too large")
        key, path = self._path(relative)
        host = self.base_host
        now = datetime.now(timezone.utc)
        amz_date = now.strftime("%Y%m%dT%H%M%SZ")
        day = now.strftime("%Y%m%d")
        payload_hash = hashlib.sha256(body).hexdigest()
        values = {str(k).lower(): str(v) for k, v in (headers or {}).items()}
        values["host"] = host
        values["x-amz-content-sha256"] = payload_hash
        values["x-amz-date"] = amz_date
        if self.token:
            values["x-amz-security-token"] = self.token
        canonical_headers = "".join(f"{key}:{values[key].strip()}\n" for key in sorted(values))
        signed_headers = ";".join(sorted(values))
        canonical_request = "\n".join(
            (method, path, "", canonical_headers, signed_headers, payload_hash)
        )
        credential_scope = f"{day}/{self.region}/s3/aws4_request"
        string_to_sign = "\n".join(
            ("AWS4-HMAC-SHA256", amz_date, credential_scope, hashlib.sha256(canonical_request.encode()).hexdigest())
        )
        date_key = hmac.new(("AWS4" + self.secret).encode(), day.encode(), hashlib.sha256).digest()
        region_key = hmac.new(date_key, self.region.encode(), hashlib.sha256).digest()
        service_key = hmac.new(region_key, b"s3", hashlib.sha256).digest()
        signing_key = hmac.new(service_key, b"aws4_request", hashlib.sha256).digest()
        signature = hmac.new(signing_key, string_to_sign.encode(), hashlib.sha256).hexdigest()
        values["authorization"] = (
            f"AWS4-HMAC-SHA256 Credential={self.access_key}/{credential_scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        )
        url = urllib.parse.urlunsplit((self.endpoint.scheme, host, path, "", ""))
        request = urllib.request.Request(
            url,
            data=body,
            method=method,
            headers={key: value for key, value in values.items()},
        )
        opener = urllib.request.build_opener(_NoRedirect())
        try:
            with opener.open(request, timeout=60) as response:
                data = response.read(MAX_OBJECT_BYTES + 1)
                if len(data) > MAX_OBJECT_BYTES:
                    raise _error("CONFIG_SYNC_LIMIT_EXCEEDED", "remote object is too large")
                return response.status, {k.lower(): v for k, v in response.headers.items()}, data
        except urllib.error.HTTPError as error:
            if 300 <= error.code < 400:
                raise _error("CONFIG_SYNC_NETWORK", "S3 redirects are not followed") from error
            body_data = error.read(4096)
            if error.code in {404, 412, 409}:
                return error.code, {k.lower(): v for k, v in error.headers.items()}, body_data
            if error.code >= 500:
                raise _error("CONFIG_SYNC_SERVER", f"S3 {method} failed with HTTP {error.code}") from error
            raise _error("CONFIG_SYNC_REMOTE", f"S3 {method} failed with HTTP {error.code}") from error
        except OSError as error:
            raise _error("CONFIG_SYNC_NETWORK", f"S3 request failed: {error}") from error

    def get(self, relative: str) -> tuple[bytes, str | None] | None:
        status, headers, body = self._request("GET", relative)
        if status == 404:
            return None
        if status != 200:
            raise _error("CONFIG_SYNC_SERVER" if status >= 500 else "CONFIG_SYNC_REMOTE", f"S3 read failed with HTTP {status}")
        etag = headers.get("etag")
        if etag and not _valid_etag(etag):
            raise _error("CONFIG_SYNC_UNSUPPORTED", "S3 returned a weak or invalid ETag")
        return body, etag

    def put_if_none(self, relative: str, body: bytes) -> bool:
        status, _, _ = self._request("PUT", relative, body, {"if-none-match": "*"})
        if status in {409, 412}:
            return False
        if not 200 <= status < 300:
            raise _error("CONFIG_SYNC_SERVER" if status >= 500 else "CONFIG_SYNC_REMOTE", f"S3 write failed with HTTP {status}")
        return True

    def put_if_match(self, relative: str, etag: str, body: bytes) -> bool:
        if not _valid_etag(etag):
            raise _error("CONFIG_SYNC_INVALID", "strong S3 ETag is required")
        status, _, _ = self._request("PUT", relative, body, {"if-match": etag})
        if status in {409, 412}:
            return False
        if not 200 <= status < 300:
            raise _error("CONFIG_SYNC_SERVER" if status >= 500 else "CONFIG_SYNC_REMOTE", f"S3 write failed with HTTP {status}")
        return True

    def delete(self, relative: str) -> None:
        status, _, _ = self._request("DELETE", relative)
        if status not in {200, 204, 404}:
            raise _error("CONFIG_SYNC_REMOTE", f"S3 delete failed with HTTP {status}")

    def probe(self) -> bool:
        relative = f"probe/{uuid.uuid4()}"
        if not self.put_if_none(relative, b"probe-one"):
            return False
        try:
            if self.put_if_none(relative, b"must-not-replace"):
                return False
            first = self.get(relative)
            if not first or not first[1] or first[0] != b"probe-one":
                return False
            if not self.put_if_match(relative, first[1], b"probe-two"):
                return False
            if self.put_if_match(relative, first[1], b"must-not-replace"):
                return False
            second = self.get(relative)
            return bool(second and second[0] == b"probe-two" and second[1] != first[1])
        finally:
            self.delete(relative)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, response, code, msg, headers, new_url):
        return None


def _is_ip(value: str) -> bool:
    try:
        ipaddress.ip_address(value)
        return True
    except ValueError:
        return False


class ConfigSync:
    """Python implementation of the Rust config sync wire format and state machine."""

    def __init__(self, store: Any, emit: Callable[[str, dict[str, Any]], None] | None = None) -> None:
        self.store = store
        self.emit = emit or (lambda _method, _payload: None)
        self._key: bytes | None = None
        self._lock = __import__("threading").RLock()

    def _config(self) -> dict[str, Any] | None:
        value = self.store.get_setting("configSyncS3", "config")
        return value if isinstance(value, dict) else None

    def _save_config(self, value: dict[str, Any]) -> None:
        self.store.set_setting("configSyncS3", value, "config")

    def _paths(self, config: dict[str, Any]) -> tuple[Path, Path, Path]:
        state_id = str(config.get("stateId") or "")
        _safe_id(state_id, "state id")
        root = self.store._data_dir / "config-sync" / "s3" / state_id
        return root / "base.bin", root / "pending.bin", root

    def _vault(self, config: dict[str, Any], password: str | None = None) -> bytes:
        if self._key is not None:
            return self._key
        cached = self.store.get_secret(f"secret:config-sync:s3:{config['stateId']}:vault-key")
        if cached:
            self._key = base64.b64decode(cached)
            return self._key
        if not password:
            raise _error("CONFIG_SYNC_LOCKED", "S3 sync is locked")
        self._key = _open_vault(dict(config["vaultHeader"]), password)
        self.store.set_secret(f"secret:config-sync:s3:{config['stateId']}:vault-key", base64.b64encode(self._key).decode())
        return self._key

    def _credentials(self, config: dict[str, Any]) -> tuple[str, str | None]:
        state_id = str(config["stateId"])
        secret = self.store.get_secret(f"secret:config-sync:s3:{state_id}:connection")
        if not secret:
            raise _error("CONFIG_SYNC_AUTH", "S3 credentials are unavailable")
        try:
            value = json.loads(secret)
        except (TypeError, ValueError, json.JSONDecodeError) as error:
            raise _error("CONFIG_SYNC_AUTH", "S3 credentials are malformed") from error
        return str(value.get("secretAccessKey") or ""), value.get("sessionToken")

    def _transport(self, config: dict[str, Any]) -> _S3:
        secret, token = self._credentials(config)
        return _S3(config, secret, token)

    def _local(self, config: dict[str, Any], key: bytes) -> dict[str, Any] | None:
        base, _, _ = self._paths(config)
        if not base.exists():
            return None
        plain = _decrypt(key, "baseline", config["vaultId"], base.read_bytes())
        return json.loads(plain)

    def _save_local(self, config: dict[str, Any], key: bytes, snapshot: dict[str, Any]) -> None:
        base, _, root = self._paths(config)
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        temp = base.with_suffix(".tmp")
        temp.write_bytes(_encrypt(key, "baseline", config["vaultId"], _json_bytes(snapshot)))
        os.replace(temp, base)

    def _pending(self, config: dict[str, Any], key: bytes) -> dict[str, Any] | None:
        _, pending, _ = self._paths(config)
        if not pending.exists():
            return None
        return json.loads(_decrypt(key, "pending", config["vaultId"], pending.read_bytes()))

    def _save_pending(self, config: dict[str, Any], key: bytes, value: dict[str, Any] | None) -> None:
        _, pending, root = self._paths(config)
        if value is None:
            pending.unlink(missing_ok=True)
            return
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        temp = pending.with_suffix(".tmp")
        temp.write_bytes(_encrypt(key, "pending", config["vaultId"], _json_bytes(value)))
        os.replace(temp, pending)

    def _resource_id(self, key: bytes, value: bytes) -> str:
        return hashlib.sha256(b"pi-desktop/config-sync/resource/v1/" + key + value).hexdigest()

    @staticmethod
    def _snapshot_digest(snapshot: dict[str, Any]) -> str:
        manifest = snapshot.get("manifest") or {}
        return _digest({
            "entities": manifest.get("entities", []),
            "resources": sorted(snapshot.get("resources", {})),
        })

    def _progress(self, phase: str, done: int, total: int) -> None:
        try:
            self.emit("configSync.progress", {
                "phase": phase,
                "done": done,
                "total": total,
                "bytesDone": 0,
                "bytesTotal": 0,
            })
        except Exception:
            # Progress is advisory and must not change sync correctness.
            pass

    def _read_body(self, record: dict[str, Any]) -> str:
        try:
            return _parse_document(Path(record["path"]).read_text())[1]
        except (OSError, KeyError):
            return ""

    def capture(
        self,
        config: dict[str, Any],
        key: bytes,
        base: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        selected = dict(config.get("categories") or {})
        include_secrets = bool(config.get("includeSecrets"))
        entities: list[dict[str, Any]] = []
        resources: dict[str, str] = {}

        if selected.get("application", True):
            settings = self.store.get_setting("app") or {}
            portable = {k: settings[k] for k in APPLICATION_FIELDS if k in settings}
            entities.append(_entity("application", "application", "Application preferences", portable))

        if selected.get("providers", True):
            for provider in self.store.list_providers(True):
                if provider.get("owner_plugin_id"):
                    continue
                payload = {
                    "id": provider["id"],
                    "name": provider.get("name", ""),
                    "vendorKey": provider.get("vendor_key", "custom"),
                    "baseUrl": provider.get("base_url", ""),
                    "apiStyle": provider.get("api_style", ""),
                    "authKind": provider.get("auth_kind", "api_key_and_base_url"),
                    "models": self._json_value(provider.get("models_json"), []),
                    "defaultModelId": provider.get("default_model_id", ""),
                }
                config_json = self._json_value(provider.get("config_json"), {})
                if isinstance(config_json, dict):
                    payload.update({key: config_json[key] for key in (
                        "headers", "supportsReasoning", "supportedThinkingLevels",
                        "contextWindow", "maxOutputTokens", "temperature",
                    ) if key in config_json})
                secret = self.store.get_secret(provider.get("secret_ref", "")) if include_secrets else None
                if secret:
                    payload["portableApiKey"] = secret
                entities.append(_entity(
                    "providers",
                    f"provider:{provider['id']}",
                    str(provider.get("name") or provider["id"]),
                    payload,
                    requires_approval=bool(secret),
                    secret_bearing=bool(provider.get("has_secret")),
                ))

        if selected.get("mcp", True):
            for server in self.store.list_mcp_servers(include_disabled=True):
                payload = {
                    "id": server.get("id", ""),
                    "label": server.get("label", ""),
                    "transport": server.get("transport", "stdio"),
                    "command": server.get("command", ""),
                    "args": server.get("args", []),
                    "env": server.get("env", {}),
                    "url": server.get("url", ""),
                    "headers": server.get("headers", {}),
                    "timeoutSeconds": server.get("timeout_seconds", 0),
                    "enabled": bool(server.get("enabled", True)),
                    "scopeJson": server.get("scope_json", "{}"),
                    "description": server.get("description", ""),
                    "level": server.get("level", "global"),
                }
                if server.get("level") == "project" and server.get("project_path"):
                    group = self.store.project_group_for_path(str(server["project_path"]))
                    if group:
                        payload["projectGroupLogicalId"] = group["id"]
                secret_bearing = bool(server.get("env") or server.get("headers"))
                if not include_secrets:
                    payload.pop("env", None)
                    payload.pop("headers", None)
                entities.append(_entity(
                    "mcp",
                    f"mcp:{server.get('level', 'global')}:{server['id']}:{payload.get('projectGroupLogicalId', '')}",
                    str(server.get("label") or server["id"]),
                    payload,
                    requires_approval=True,
                    secret_bearing=secret_bearing,
                    mapping_required=server.get("level") == "project",
                ))

        for level, project_path in self._capability_targets():
            if selected.get("skills", True):
                for record in self.store._skill_records(level, project_path):
                    body = self._read_body(record).encode()
                    resource_id = self._resource_id(key, body)
                    resources[resource_id] = base64.b64encode(body).decode()
                    payload = {k: v for k, v in record.items() if k not in {"path", "sizeBytes", "createdAt", "updatedAt", "projectPath"}}
                    extra_resources = []
                    skill_path = Path(record["path"])
                    if skill_path.name.lower() == "skill.md" and skill_path.parent.name != "skills":
                        extra_total = 0
                        for path in sorted(item for item in skill_path.parent.rglob("*") if item.is_file() and item != skill_path):
                            if path.is_symlink():
                                raise _error("CONFIG_SYNC_INVALID", "skill resources cannot be symlinks")
                            relative = path.relative_to(skill_path.parent).as_posix()
                            raw = path.read_bytes()
                            if len(raw) > MAX_SKILL_RESOURCE_BYTES:
                                raise _error("CONFIG_SYNC_LIMIT_EXCEEDED", "skill resource is too large")
                            extra_total += len(raw)
                            if extra_total > MAX_SKILL_RESOURCE_TOTAL_BYTES:
                                raise _error("CONFIG_SYNC_LIMIT_EXCEEDED", "skill resources are too large")
                            extra_id = self._resource_id(key, raw)
                            resources[extra_id] = base64.b64encode(raw).decode()
                            extra_resources.append({"path": relative, "resourceId": extra_id})
                            if len(extra_resources) > MAX_SKILL_RESOURCES:
                                raise _error("CONFIG_SYNC_LIMIT_EXCEEDED", "too many skill resources")
                    if extra_resources:
                        payload["shape"] = "dir"
                        payload["resourceEntries"] = extra_resources
                    logical_id = "global"
                    if level == "project" and project_path:
                        group = self.store.project_group_for_path(project_path)
                        if group:
                            logical_id = self._mapped_logical_id(config, project_path, group["id"])
                            payload["projectGroupLogicalId"] = logical_id
                    payload["bodyResourceId"] = resource_id
                    entities.append(_entity(
                        "skills",
                        f"skill:{level}:{record['id']}:{logical_id}",
                        record["name"],
                        payload,
                        requires_approval=True,
                        mapping_required=level == "project",
                        resource_ids=[resource_id],
                    ))

        if selected.get("subagents", True):
            for record in self.store._subagent_records():
                body = self._read_body(record).encode()
                resource_id = self._resource_id(key, body)
                resources[resource_id] = base64.b64encode(body).decode()
                payload = {k: v for k, v in record.items() if k not in {"path", "sizeBytes", "createdAt", "updatedAt"}}
                payload["bodyResourceId"] = resource_id
                entities.append(_entity("subagents", f"subagent:{record['id']}", record["name"], payload, requires_approval=True, resource_ids=[resource_id]))

        if selected.get("instructions", True):
            global_path = Path.home() / ".pi" / "agent" / "AGENTS.md"
            if global_path.is_file():
                entities.append(_entity("instructions", "instructions:global", "Global instructions", {"scope": "global", "content": global_path.read_text()}, requires_approval=True))
            for group in self.store.list_project_groups():
                content = self.store.get_project_group_instructions(group["id"])
                if content:
                    entities.append(_entity("instructions", f"instructions:group:{group['id']}", group["name"], {"scope": "group", "groupId": group["id"], "content": content}, requires_approval=True, mapping_required=True))

        if selected.get("plugins", True):
            for plugin in self.store._plugins.list():
                payload = {k: plugin.get(k) for k in ("id", "version", "source", "bundled", "autoUpdate") if k in plugin}
                entities.append(_entity("plugins", f"plugin:{plugin['id']}", str(plugin.get("name") or plugin["id"]), payload, requires_approval=True))

        if selected.get("automation", True):
            for task in self.store.list_scheduled_tasks():
                payload = dict(task)
                for field in ("createdAt", "updatedAt", "lastRunAt", "nextRunAt", "enabled", "workspacePath"):
                    payload.pop(field, None)
                entities.append(_entity("automation", f"automation:{task['id']}", str(task.get("title") or task["id"]), payload, requires_approval=True))

        if selected.get("memory", False) and config.get("includeMemory"):
            for group in self.store.list_project_groups():
                memory = self.store.get_project_group_memory(group["id"])
                if memory.get("content") or memory.get("entries"):
                    entities.append(_entity("memory", f"memory:group:{group['id']}", group["name"], {"groupId": group["id"], "memory": memory}, requires_approval=True, secret_bearing=True, mapping_required=True))

        revision_id = f"rev-{uuid.uuid4()}"
        manifest = {
            "format": REVISION_FORMAT,
            "version": 1,
            "revisionId": revision_id,
            "parents": [],
            "createdAt": utc_now_iso(),
            "entities": entities,
            "resourceIds": sorted(resources),
        }
        if base:
            # Keep secret-bearing fields from the acknowledged baseline when a
            # device intentionally opted out of exporting secrets.
            previous_by_key = {
                (item.get("domain"), item.get("entityId")): item
                for item in base.get("manifest", {}).get("entities", [])
            }
            for entity in entities:
                previous = previous_by_key.get((entity.get("domain"), entity.get("entityId")))
                if not previous or not previous.get("secretBearing"):
                    continue
                entity["secretBearing"] = True
                entity["requiresApproval"] = previous.get("requiresApproval", entity.get("requiresApproval", False))
                entity["mappingRequired"] = previous.get("mappingRequired", entity.get("mappingRequired", False))
                previous_payload = previous.get("payload") or {}
                payload = entity.setdefault("payload", {})
                for field in ("portableApiKey", "env", "headers"):
                    if field in previous_payload and field not in payload:
                        payload[field] = previous_payload[field]
                entity["digest"] = _entity_digest(entity)
            selected_domains = {domain for domain in DOMAINS if selected.get(domain, True)}
            current_keys = {(item["domain"], item["entityId"]) for item in entities}
            for previous in base.get("manifest", {}).get("entities", []):
                entity_key = (previous.get("domain"), previous.get("entityId"))
                if entity_key in current_keys or previous.get("domain") not in DOMAINS:
                    continue
                tombstone = dict(previous)
                tombstone["resourceIds"] = []
                if previous.get("domain") in selected_domains:
                    tombstone["deleted"] = True
                else:
                    # Category opt-out is not a deletion. Keep the last
                    # acknowledged value in the merge input.
                    tombstone["deleted"] = bool(previous.get("deleted"))
                tombstone["digest"] = _entity_digest(tombstone)
                entities.append(tombstone)
            manifest["entities"] = entities
            manifest["resourceIds"] = sorted(resources)

        if len(entities) > MAX_ENTITIES or len(resources) > MAX_RESOURCES:
            raise _error("CONFIG_SYNC_LIMIT_EXCEEDED", "local revision is too large")
        return {"manifest": manifest, "resources": resources}

    def _capability_targets(self) -> list[tuple[str, str]]:
        targets = [("global", "")]
        for group in self.store.list_project_groups():
            targets.extend(("project", root["path"]) for root in group.get("roots", []))
        return targets

    @staticmethod
    def _mapped_logical_id(config: dict[str, Any], project_path: str, fallback: str) -> str:
        canonical = str(Path(project_path).expanduser().resolve(strict=False))
        for mapping in config.get("mappings", []):
            paths = mapping.get("paths") if isinstance(mapping.get("paths"), list) else [mapping.get("path")]
            if any(str(Path(path).expanduser().resolve(strict=False)) == canonical for path in paths if path):
                return str(mapping.get("logicalId") or fallback)
        return fallback

    def _mapped_path(self, config: dict[str, Any], payload: dict[str, Any]) -> str:
        logical_id = next(
            (payload.get(key) for key in (
                "projectGroupLogicalId", "projectLogicalId",
                "workspaceProjectLogicalId", "logicalId",
            ) if payload.get(key)),
            None,
        )
        mapping = next(
            (item for item in config.get("mappings", []) if item.get("logicalId") == logical_id),
            None,
        )
        if not mapping:
            group = next((item for item in self.store.list_project_groups() if item.get("id") == logical_id), None)
            if group:
                root = next((item.get("path") for item in group.get("roots", []) if item.get("path")), None)
                if root and Path(root).is_dir():
                    return str(Path(root).resolve())
            raise _error("CONFIG_SYNC_MAPPING_REQUIRED", "project folder is not mapped")
        paths = mapping.get("paths") if isinstance(mapping.get("paths"), list) else [mapping.get("path")]
        position = payload.get("projectRootPosition")
        path = paths[int(position)] if isinstance(position, int) and int(position) < len(paths) else next((item for item in paths if item), None)
        if not path or not Path(path).is_dir():
            raise _error("CONFIG_SYNC_MAPPING_REQUIRED", "mapped project folder is unavailable")
        return str(Path(path).resolve())

    @staticmethod
    def _json_value(raw: Any, fallback: Any) -> Any:
        if isinstance(raw, (dict, list)):
            return raw
        if isinstance(raw, str):
            try:
                value = json.loads(raw)
                return value
            except (TypeError, ValueError, json.JSONDecodeError):
                pass
        return fallback

    def _remote_head(self, transport: _S3, config: dict[str, Any], key: bytes) -> tuple[dict[str, Any], str] | None:
        result = transport.get(f"vault/{config['vaultId']}/{ 'backup-head' if config.get('mode') == 'backup' else 'head'}")
        if not result:
            return None
        body, etag = result
        if not etag:
            raise _error("CONFIG_SYNC_UNSUPPORTED", "remote head has no strong ETag")
        value = json.loads(_decrypt(key, "backup-head" if config.get("mode") == "backup" else "head", config["vaultId"], body))
        if value.get("format") != FORMAT or value.get("version") != 1:
            raise _error("CONFIG_SYNC_UNSUPPORTED", "remote head format is unsupported")
        return value, etag

    def _remote_revision(self, transport: _S3, config: dict[str, Any], key: bytes, revision_id: str) -> dict[str, Any]:
        _safe_id(revision_id, "revision")
        path = f"vault/{config['vaultId']}/revisions/{revision_id}"
        result = transport.get(path)
        if not result:
            raise _error("CONFIG_SYNC_REMOTE", "referenced revision is missing")
        manifest = json.loads(_decrypt(key, f"manifest/{revision_id}", config["vaultId"], result[0]))
        if manifest.get("format") != REVISION_FORMAT or manifest.get("revisionId") != revision_id:
            raise _error("CONFIG_SYNC_UNSUPPORTED", "remote revision is invalid")
        resources: dict[str, str] = {}
        for resource_id in manifest.get("resourceIds", []):
            _safe_id(resource_id, "resource")
            remote = transport.get(f"vault/{config['vaultId']}/objects/{resource_id}")
            if not remote:
                raise _error("CONFIG_SYNC_REMOTE", "referenced resource is missing")
            plain = _decrypt(key, f"resource/{resource_id}", config["vaultId"], remote[0])
            resources[resource_id] = base64.b64encode(plain).decode()
        return {"manifest": manifest, "resources": resources}

    def _upload(self, transport: _S3, config: dict[str, Any], key: bytes, snapshot: dict[str, Any]) -> None:
        manifest = snapshot["manifest"]
        for resource_id, encoded in snapshot.get("resources", {}).items():
            raw = base64.b64decode(encoded)
            path = f"vault/{config['vaultId']}/objects/{resource_id}"
            if not transport.put_if_none(path, _encrypt(key, f"resource/{resource_id}", config["vaultId"], raw)):
                existing = transport.get(path)
                if not existing or _decrypt(key, f"resource/{resource_id}", config["vaultId"], existing[0]) != raw:
                    raise _error("CONFIG_SYNC_REMOTE", "immutable resource collision")
        revision_id = str(manifest["revisionId"])
        path = f"vault/{config['vaultId']}/revisions/{revision_id}"
        transport.put_if_none(path, _encrypt(key, f"manifest/{revision_id}", config["vaultId"], _json_bytes(manifest)))

    def _merge(self, base: dict[str, Any] | None, local: dict[str, Any], remote: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        remote = self._resolve_remote_candidates(remote, local)
        base_map = {(item["domain"], item["entityId"]): item for item in (base or {}).get("manifest", {}).get("entities", [])}
        local_map = {(item["domain"], item["entityId"]): item for item in local["manifest"].get("entities", [])}
        remote_map = {(item["domain"], item["entityId"]): item for item in remote["manifest"].get("entities", [])}
        merged: list[dict[str, Any]] = []
        conflicts: list[dict[str, Any]] = []
        for key in sorted(set(base_map) | set(local_map) | set(remote_map)):
            b, l, r = base_map.get(key), local_map.get(key), remote_map.get(key)
            chosen = l
            if b is None and l is None and r is not None:
                chosen = r
            if _same_entity(l, r):
                chosen = l or r
            elif _same_entity(b, l):
                chosen = r
            elif _same_entity(b, r):
                chosen = l
            else:
                if key[0] == "application" and b and l and r:
                    base_payload = b.get("payload") or {}
                    local_payload = l.get("payload") or {}
                    remote_payload = r.get("payload") or {}
                    merged_payload: dict[str, Any] = {}
                    field_conflict = False
                    for field in set(base_payload) | set(local_payload) | set(remote_payload):
                        base_value = base_payload.get(field)
                        local_value = local_payload.get(field)
                        remote_value = remote_payload.get(field)
                        local_changed = local_value != base_value
                        remote_changed = remote_value != base_value
                        if local_changed and remote_changed and local_value != remote_value:
                            field_conflict = True
                            break
                        merged_payload[field] = remote_value if remote_changed else local_value
                    if not field_conflict:
                        chosen = dict(l)
                        chosen["payload"] = merged_payload
                        chosen["digest"] = _entity_digest(chosen)
                        merged.append(chosen)
                        continue
                if l and r:
                    conflicts.append({"domain": key[0], "entityId": key[1], "localDigest": l["digest"], "remoteDigest": r["digest"]})
                    chosen = dict(l)
                    chosen["entityId"] = f"{key[1]}:local"
                    merged.append(chosen)
                    chosen = dict(r)
                    chosen["entityId"] = f"{key[1]}:remote"
            if chosen:
                merged.append(chosen)
        revision_id = f"rev-{uuid.uuid4()}"
        resources = dict(remote.get("resources") or {})
        resources.update(local.get("resources") or {})
        return {
            "manifest": {
                "format": REVISION_FORMAT,
                "version": 1,
                "revisionId": revision_id,
                "parents": [local["manifest"].get("revisionId", ""), remote["manifest"].get("revisionId", "")],
                "createdAt": utc_now_iso(),
                "entities": merged,
                "resourceIds": sorted(resources),
            },
            "resources": resources,
        }, conflicts

    @staticmethod
    def _snapshots_equal(left: dict[str, Any], right: dict[str, Any]) -> bool:
        left_entities = {(item.get("domain"), item.get("entityId"), item.get("digest")) for item in left["manifest"].get("entities", [])}
        right_entities = {(item.get("domain"), item.get("entityId"), item.get("digest")) for item in right["manifest"].get("entities", [])}
        return left_entities == right_entities and set(left.get("resources", {})) == set(right.get("resources", {}))

    def _resolve_remote_candidates(self, remote: dict[str, Any], local: dict[str, Any]) -> dict[str, Any]:
        """Treat a previously uploaded conflict choice as one logical entity."""
        groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
        for entity in remote["manifest"].get("entities", []):
            entity_id = str(entity.get("entityId") or "")
            logical_id = entity_id.removesuffix(":local").removesuffix(":remote")
            groups.setdefault((str(entity.get("domain") or ""), logical_id), []).append(entity)
        local_map = {
            (str(entity.get("domain") or ""), str(entity.get("entityId") or "")): entity
            for entity in local["manifest"].get("entities", [])
        }
        resolved: list[dict[str, Any]] = []
        for key, entities in groups.items():
            if len(entities) == 1 and entities[0].get("entityId") == key[1]:
                resolved.append(entities[0])
                continue
            local_entity = local_map.get(key)
            chosen = next(
                (
                    entity
                    for entity in entities
                    if _same_entity(local_entity, self._logical_entity(entity))
                    or _same_entity_without_secrets(local_entity, self._logical_entity(entity))
                ),
                next((entity for entity in entities if str(entity.get("entityId", "")).endswith(":remote")), entities[0]),
            )
            resolved.append(self._logical_entity(chosen))
        return {
            **remote,
            "manifest": {**remote["manifest"], "entities": resolved},
        }

    @staticmethod
    def _logical_entity(entity: dict[str, Any]) -> dict[str, Any]:
        value = dict(entity)
        entity_id = str(value.get("entityId") or "")
        if entity_id.endswith(":local") or entity_id.endswith(":remote"):
            value["entityId"] = entity_id.rsplit(":", 1)[0]
            value["digest"] = _entity_digest(value)
        return value

    @staticmethod
    def _approval_reason(entity: dict[str, Any], conflict: bool, new_device: bool) -> str:
        if conflict:
            return "conflict"
        if new_device:
            return "newDevice"
        if entity.get("mappingRequired"):
            return "mapping"
        if entity.get("secretBearing"):
            return "dependency"
        return "securityChange"

    def _pending_approvals(
        self,
        config: dict[str, Any],
        base: dict[str, Any] | None,
        local: dict[str, Any],
        remote: dict[str, Any] | None,
        merged: dict[str, Any],
        conflicts: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        base_map = {(item["domain"], item["entityId"]): item for item in (base or {}).get("manifest", {}).get("entities", [])}
        local_map = {(item["domain"], item["entityId"]): item for item in local["manifest"].get("entities", [])}
        remote_map = {(item["domain"], item["entityId"]): item for item in (remote or {}).get("manifest", {}).get("entities", [])}
        conflict_ids = {(item["domain"], item["entityId"]) for item in conflicts}
        approvals = []
        for entity in merged["manifest"].get("entities", []):
            domain = entity.get("domain")
            if not config.get("categories", {}).get(domain, True):
                continue
            logical_id = str(entity.get("entityId") or "").removesuffix(":local").removesuffix(":remote")
            key = (domain, logical_id)
            remote_entity = remote_map.get(key)
            remote_changed = remote_entity is not None and (
                key not in base_map or not _same_entity(base_map[key], remote_entity)
            )
            local_same = local_map.get(key) is not None and (
                _same_entity(local_map[key], self._logical_entity(entity))
                or (not config.get("includeSecrets") and _same_entity_without_secrets(local_map[key], self._logical_entity(entity)))
            )
            conflict = key in conflict_ids or str(entity.get("entityId", "")).endswith((":local", ":remote"))
            if (remote_changed or conflict) and (conflict or not local_same) and (entity.get("deleted") or entity.get("requiresApproval") or entity.get("mappingRequired") or conflict):
                approvals.append({
                    "id": str(uuid.uuid4()),
                    "entity": entity,
                    "reason": self._approval_reason(entity, conflict, base is None and remote_entity is not None),
                    "createdAt": utc_now_iso(),
                    "mappingKey": next((entity.get("payload", {}).get(key) for key in ("projectGroupLogicalId", "projectLogicalId", "workspaceProjectLogicalId", "logicalId") if entity.get("payload", {}).get(key)), None),
                })
        return approvals

    def state(self) -> dict[str, Any]:
        config = self._config()
        if not config:
            return self._public_state(None, None, None)
        key = self._key
        pending = None
        if key:
            try:
                pending = self._pending(config, key)
            except Exception:
                pending = None
        return self._public_state(config, key, pending)

    def _public_state(self, config: dict[str, Any] | None, key: bytes | None, pending: dict[str, Any] | None) -> dict[str, Any]:
        if not config:
            categories = {domain: True for domain in DOMAINS}
            categories["memory"] = False
            return {
                "configured": False, "enabled": False, "paused": False, "locked": False, "status": "notConfigured",
                "pathStyle": False, "mode": "sync", "categories": categories, "includeSecrets": False,
                "includeMemory": False, "automaticSync": False, "pendingApprovals": [], "mappings": [],
            }
        approvals = []
        if pending:
            for item in pending.get("approvals", []):
                approvals.append({
                    "id": item["id"], "domain": item["entity"]["domain"], "entityId": item["entity"]["entityId"],
                    "label": item["entity"]["label"], "reason": item["reason"], "digest": item["entity"]["digest"],
                    "createdAt": item.get("createdAt", utc_now_iso()), "mappingKey": item.get("mappingKey"),
                })
        status = "syncing" if config.get("syncing") else "paused" if config.get("paused") else "locked" if key is None else "offline" if str(config.get("lastError") or "").startswith(("CONFIG_SYNC_SERVER", "CONFIG_SYNC_NETWORK", "CONFIG_SYNC_REMOTE")) else "conflict" if pending and pending.get("conflicts") else "upToDate"
        return {
            "configured": True,
            "enabled": bool(config.get("enabled", True)),
            "paused": bool(config.get("paused")),
            "locked": key is None,
            "status": status,
            "endpoint": config.get("endpoint"),
            "region": config.get("region"),
            "bucket": config.get("bucket"),
            "prefix": config.get("prefix", ""),
            "accessKeyId": config.get("accessKeyId"),
            "pathStyle": bool(config.get("pathStyle")),
            "deviceLabel": config.get("deviceLabel"),
            "mode": config.get("mode", "sync"),
            "categories": config.get("categories") or {domain: True for domain in DOMAINS},
            "includeSecrets": bool(config.get("includeSecrets")),
            "includeMemory": bool(config.get("includeMemory")),
            "automaticSync": bool(config.get("automaticSync")),
            "lastRunAt": config.get("lastRunAt"),
            "lastSuccessAt": config.get("lastSuccessAt"),
            "lastRevisionId": config.get("lastRevisionId"),
            "lastError": config.get("lastError"),
            "pendingApprovals": approvals,
            "mappings": config.get("mappings", []),
        }

    def test(self, value: dict[str, Any]) -> dict[str, Any]:
        config = dict(value)
        secret = str(config.pop("secretAccessKey", "") or "")
        token = config.pop("sessionToken", None)
        transport = _S3(config, secret, token)
        if not transport.probe():
            raise _error("CONFIG_SYNC_REMOTE", "S3 conditional writes are not supported")
        return {"ok": True, "conditionalWrites": True}

    def configure(self, value: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            old = self._config()
            same_connection = bool(old and all(old.get(field) == value.get(field) for field in ("endpoint", "region", "bucket", "prefix", "accessKeyId", "pathStyle", "mode")))
            secret = str(value.get("secretAccessKey") or "")
            if not secret and same_connection:
                secret, _ = self._credentials(old)
            token = value.get("sessionToken")
            if token is None and same_connection:
                _, token = self._credentials(old)
            config = {
                "format": FORMAT,
                "version": 1,
                "endpoint": value.get("endpoint"),
                "region": value.get("region"),
                "bucket": value.get("bucket"),
                "prefix": value.get("prefix", ""),
                "accessKeyId": value.get("accessKeyId"),
                "relaxedHttp": bool(value.get("relaxedHttp")),
                "pathStyle": bool(value.get("pathStyle")),
                "deviceLabel": value.get("deviceLabel"),
                "mode": value.get("mode", "sync"),
                "categories": {domain: bool((value.get("categories") or {}).get(domain, domain != "memory")) for domain in DOMAINS},
                "includeSecrets": bool(value.get("includeSecrets")),
                "includeMemory": bool(value.get("includeMemory")),
                "automaticSync": bool(value.get("automaticSync")),
                "enabled": True,
                "paused": bool(old.get("paused")) if same_connection else False,
                "stateId": old.get("stateId") if same_connection else str(uuid.uuid4()),
                "vaultId": old.get("vaultId") if same_connection else str(uuid.uuid4()),
                "vaultHeader": old.get("vaultHeader") if same_connection else None,
                "mappings": old.get("mappings", []) if same_connection else [],
            }
            _S3(config, secret, token)
            if config["vaultHeader"] is None:
                header, key = _new_vault(str(value.get("backupPassword") or ""), config["vaultId"])
                config["vaultHeader"] = header
                self._key = key
            else:
                password = str(value.get("backupPassword") or "")
                if password:
                    self._key = _open_vault(config["vaultHeader"], password)
                elif not same_connection or self._key is None:
                    raise _error("CONFIG_SYNC_CRYPTO", "backup password is required")
            transport = _S3(config, secret, token)
            remote_unavailable = False
            try:
                remote_header = transport.get("header")
            except ValueError as error:
                if not str(error).startswith(("CONFIG_SYNC_NETWORK", "CONFIG_SYNC_SERVER")):
                    raise
                remote_header = None
                remote_unavailable = True
            if remote_header:
                try:
                    remote_vault = json.loads(remote_header[0])
                except (TypeError, ValueError, json.JSONDecodeError) as error:
                    raise _error("CONFIG_SYNC_UNSUPPORTED", "remote vault header is invalid") from error
                if old and old.get("vaultId") and old.get("vaultId") != remote_vault.get("vaultId"):
                    raise _error("CONFIG_SYNC_CONFLICT", "selected S3 prefix belongs to another vault")
                password = str(value.get("backupPassword") or "")
                if password:
                    self._key = _open_vault(remote_vault, password)
                elif not same_connection or self._key is None:
                    raise _error("CONFIG_SYNC_LOCKED", "backup password is required")
                config["vaultId"] = remote_vault["vaultId"]
                config["vaultHeader"] = remote_vault
            elif not remote_unavailable and not transport.put_if_none("header", _json_bytes(config["vaultHeader"])):
                adopted = transport.get("header")
                if not adopted:
                    raise _error("CONFIG_SYNC_REMOTE", "vault header disappeared during initialization")
                try:
                    remote_vault = json.loads(adopted[0])
                except (TypeError, ValueError, json.JSONDecodeError) as error:
                    raise _error("CONFIG_SYNC_UNSUPPORTED", "remote vault header is invalid") from error
                self._key = _open_vault(remote_vault, str(value.get("backupPassword") or ""))
                config["vaultId"] = remote_vault["vaultId"]
                config["vaultHeader"] = remote_vault
            self.store.set_secret(
                f"secret:config-sync:s3:{config['stateId']}:connection",
                json.dumps({"secretAccessKey": secret, "sessionToken": token}, separators=(",", ":")),
            )
            self.store.set_secret(
                f"secret:config-sync:s3:{config['stateId']}:vault-key",
                base64.b64encode(self._key).decode(),
            )
            self._save_config(config)
            return self.state()

    def pause(self, paused: bool) -> dict[str, Any]:
        config = self._config()
        if not config:
            raise _error("CONFIG_SYNC_LOCKED", "S3 sync is not configured")
        config["paused"] = bool(paused)
        self._save_config(config)
        return self.state()

    def unlock(self, value: dict[str, Any]) -> dict[str, Any]:
        config = self._config()
        if not config:
            raise _error("CONFIG_SYNC_LOCKED", "S3 sync is not configured")
        self._key = _open_vault(config["vaultHeader"], str(value.get("backupPassword") or ""))
        self.store.set_secret(f"secret:config-sync:s3:{config['stateId']}:vault-key", base64.b64encode(self._key).decode())
        return self.state()

    def sync_now(self, _attempt: int = 0) -> dict[str, Any]:
        config = self._config()
        if config:
            config["syncing"] = True
            self._save_config(config)
            self.emit("configSync.changed", self.state())
        try:
            self._sync_now(_attempt)
        except ValueError as error:
            if str(error).startswith(("CONFIG_SYNC_SERVER", "CONFIG_SYNC_NETWORK", "CONFIG_SYNC_REMOTE")):
                config = self._config()
                if config:
                    config["lastError"] = str(error)
                    self._save_config(config)
            raise
        finally:
            config = self._config()
            if config:
                config["syncing"] = False
                self._save_config(config)
                self.emit("configSync.changed", self.state())
        return self.state()

    def sync_if_enabled(self) -> dict[str, Any]:
        """Run automatic sync after the Rust-compatible debounce/poll gates."""
        with self._lock:
            config = self._config()
            if not config or not config.get("enabled", True) or not config.get("automaticSync") or config.get("paused"):
                return self.state()
            try:
                key = self._vault(config)
            except ValueError as error:
                if str(error).startswith("CONFIG_SYNC_LOCKED"):
                    return self.state()
                raise
            local = self.capture(config, key, self._local(config, key))
            digest = self._snapshot_digest(local)
            now = datetime.now(timezone.utc)
            if config.get("lastLocalDigest") != digest:
                seen = config.get("localChangeSeenAt")
                if not seen:
                    config["localChangeSeenAt"] = utc_now_iso()
                    self._save_config(config)
                    return self.state()
                try:
                    age = (now - datetime.fromisoformat(str(seen).replace("Z", "+00:00"))).total_seconds()
                except ValueError:
                    age = 30
                if age < 30:
                    return self.state()
            else:
                config.pop("localChangeSeenAt", None)
                last_success = config.get("lastSuccessAt")
                if last_success:
                    try:
                        age = (now - datetime.fromisoformat(str(last_success).replace("Z", "+00:00"))).total_seconds()
                    except ValueError:
                        age = 300
                    if age < 300:
                        self._save_config(config)
                        return self.state()
            self._save_config(config)
        return self.sync_now()

    def _sync_now(self, _attempt: int = 0) -> dict[str, Any]:
        with self._lock:
            config = self._config()
            if not config:
                raise _error("CONFIG_SYNC_LOCKED", "S3 sync is not configured")
            key = self._vault(config)
            transport = self._transport(config)
            config["lastRunAt"] = utc_now_iso()
            base = self._local(config, key)
            self._progress("capture", 0, 0)
            local = self.capture(config, key, base)
            self._progress("capture", len(local["manifest"].get("entities", [])), len(local["manifest"].get("entities", [])))
            head_result = self._remote_head(transport, config, key)
            remote = self._remote_revision(transport, config, key, head_result[0]["revisionId"]) if head_result else None
            self._progress("download", 1 if remote else 0, 1)
            if config.get("mode") == "backup" and remote and base is not None and not self._snapshots_equal(local, remote):
                config["lastRunAt"] = utc_now_iso()
                self._save_config(config)
                return self.state()
            if remote:
                merged, conflicts = self._merge(base, local, remote)
                snapshot = merged
            else:
                snapshot = local
            if config.get("mode") == "backup" and remote:
                snapshot = remote if self._snapshots_equal(local, remote) else local
                conflicts = []
            self._progress("merge", 1, 1)
            approvals = self._pending_approvals(config, base, local, remote, snapshot, conflicts if remote else [])
            if config.get("mode") == "backup":
                approvals = []
            approval_keys = {(item["entity"]["domain"], item["entity"]["entityId"]) for item in approvals}
            if remote:
                base_map = {(item["domain"], item["entityId"]): item for item in (base or {}).get("manifest", {}).get("entities", [])}
                local_map = {(item["domain"], item["entityId"]): item for item in local["manifest"].get("entities", [])}
                remote_map = {(item["domain"], item["entityId"]): item for item in remote["manifest"].get("entities", [])}
                for entity in snapshot["manifest"].get("entities", []):
                    entity_id = str(entity.get("entityId") or "")
                    logical_id = entity_id.removesuffix(":local").removesuffix(":remote")
                    entity_key = (entity.get("domain"), logical_id)
                    remote_entity = remote_map.get(entity_key)
                    remote_changed = remote_entity is not None and (
                        entity_key not in base_map or not _same_entity(base_map[entity_key], remote_entity)
                    )
                    local_entity = local_map.get(entity_key)
                    if (
                        remote_changed
                        and entity_key not in approval_keys
                        and not entity_id.endswith((":local", ":remote"))
                        and (local_entity is None or not _same_entity(local_entity, entity))
                        and (config.get("includeSecrets") or not _same_entity_without_secrets(local_entity, entity))
                    ):
                        self._apply_entity(entity, snapshot.get("resources", {}), config)
            self._progress("apply", 1, 1)
            self._progress("upload", 0, 1)
            self._upload(transport, config, key, snapshot)
            head = {
                "format": FORMAT,
                "version": 1,
                "revisionId": snapshot["manifest"]["revisionId"],
                "history": ([snapshot["manifest"]["revisionId"]] + (head_result[0].get("history", []) if head_result else []))[:MAX_HISTORY],
            }
            head_path = f"vault/{config['vaultId']}/{ 'backup-head' if config.get('mode') == 'backup' else 'head'}"
            head_body = _encrypt(key, "backup-head" if config.get("mode") == "backup" else "head", config["vaultId"], _json_bytes(head))
            written = transport.put_if_match(head_path, head_result[1], head_body) if head_result else transport.put_if_none(head_path, head_body)
            if not written:
                if _attempt < 2:
                    return self.sync_now(_attempt + 1)
                raise _error("CONFIG_SYNC_CONFLICT", "remote head changed during sync")
            if approvals:
                self._save_pending(config, key, {
                    "manifest": snapshot["manifest"],
                    "resources": snapshot.get("resources", {}),
                    "approvals": approvals,
                    "conflicts": conflicts if remote else [],
                    "remoteRevisionId": snapshot["manifest"]["revisionId"],
                })
                config["lastError"] = "CONFIG_SYNC_CONFLICT: approval required" if conflicts else None
            else:
                self._save_pending(config, key, None)
                self._save_local(config, key, snapshot)
            config["lastSuccessAt"] = utc_now_iso()
            config["lastRevisionId"] = snapshot["manifest"]["revisionId"]
            config["lastLocalDigest"] = self._snapshot_digest(local)
            if not approvals:
                config["lastError"] = None
            self._save_config(config)
            self.emit("configSync.changed", self.state())
            return self.state()

    def approve(self, value: dict[str, Any]) -> dict[str, Any]:
        return self._resolve_approval(value, True)

    def reject(self, value: dict[str, Any]) -> dict[str, Any]:
        return self._resolve_approval(value, False)

    def _resolve_approval(self, value: dict[str, Any], approved: bool) -> dict[str, Any]:
        config = self._config()
        if not config:
            raise _error("CONFIG_SYNC_LOCKED", "S3 sync is not configured")
        key = self._vault(config)
        pending = self._pending(config, key)
        if not pending:
            raise _error("CONFIG_SYNC_INVALID", "approval is no longer pending")
        item = next((item for item in pending["approvals"] if item["id"] == value.get("approvalId")), None)
        if not item or item["entity"].get("digest") != value.get("digest"):
            raise _error("CONFIG_SYNC_CONFLICT", "approval is stale")
        if approved:
            self._apply_entity(item["entity"], pending.get("resources", {}), config)
        selected_id = str(item["entity"].get("entityId") or "")
        logical_id = selected_id.removesuffix(":local").removesuffix(":remote")
        if approved:
            pending["manifest"]["entities"] = [
                self._logical_entity(entity)
                for entity in pending["manifest"].get("entities", [])
                if entity.get("entityId") == selected_id or not (
                    str(entity.get("entityId") or "").removesuffix(":local").removesuffix(":remote") == logical_id
                )
            ]
        else:
            # A rejection keeps the device-local value and must not promote a
            # remote candidate into the next baseline.
            pending["manifest"]["entities"] = [
                entity for entity in pending["manifest"].get("entities", [])
                if str(entity.get("entityId") or "").removesuffix(":local").removesuffix(":remote") != logical_id
            ]
        pending["approvals"].remove(item)
        if pending["approvals"]:
            self._save_pending(config, key, pending)
        else:
            self._save_pending(config, key, None)
            if approved:
                baseline = self.capture(config, key, {"manifest": pending["manifest"]})
                self._save_local(config, key, baseline)
            else:
                current = self.capture(config, key, self._local(config, key))
                self._save_local(config, key, current)
        self._save_config(config)
        self.emit("configSync.changed", self.state())
        return self.state()

    def map_project(self, value: dict[str, Any]) -> dict[str, Any]:
        config = self._config()
        if not config:
            raise _error("CONFIG_SYNC_LOCKED", "S3 sync is not configured")
        logical_id = str(value.get("logicalId") or "")
        path_values = value.get("paths") if isinstance(value.get("paths"), list) else [value.get("path")]
        paths = [str(item) for item in path_values if isinstance(item, str) and item]
        if not logical_id or not paths or len(paths) > 32:
            raise _error("CONFIG_SYNC_MAPPING_REQUIRED", "a logical project mapping is required")
        canonical = [str(Path(path).expanduser().resolve(strict=False)) for path in paths]
        if any(Path(path).is_symlink() for path in canonical):
            raise _error("CONFIG_SYNC_INVALID", "project mappings cannot be symlinks")
        config.setdefault("mappings", [])
        config["mappings"] = [item for item in config["mappings"] if item.get("logicalId") != logical_id]
        config["mappings"].append({"logicalId": logical_id, **({"path": canonical[0]} if len(canonical) == 1 else {"paths": canonical})})
        self._save_config(config)
        return self.state()

    def list_history(self) -> list[dict[str, Any]]:
        config = self._config()
        if not config:
            return []
        key = self._vault(config)
        transport = self._transport(config)
        head = self._remote_head(transport, config, key)
        if not head:
            return []
        current = head[0]["revisionId"]
        result = []
        for revision_id in head[0].get("history", []):
            revision = self._remote_revision(transport, config, key, revision_id)
            result.append({
                "revisionId": revision_id,
                "createdAt": revision["manifest"].get("createdAt"),
                "parentRevisionIds": revision["manifest"].get("parents", []),
                "entityCount": len(revision["manifest"].get("entities", [])),
                "resourceCount": len(revision["manifest"].get("resourceIds", [])),
                "current": revision_id == current,
            })
        return result

    def restore(self, value: dict[str, Any]) -> dict[str, Any]:
        config = self._config()
        if not config:
            raise _error("CONFIG_SYNC_LOCKED", "S3 sync is not configured")
        if config.get("mode") != "backup" and not value.get("acknowledgePropagation"):
            raise _error("CONFIG_SYNC_INVALID", "restore propagation must be acknowledged")
        key = self._vault(config)
        transport = self._transport(config)
        snapshot = self._remote_revision(transport, config, key, str(value.get("revisionId") or ""))
        if config.get("mode") == "backup":
            for entity in snapshot["manifest"].get("entities", []):
                self._apply_entity(entity, snapshot.get("resources", {}), config)
            self._save_local(config, key, snapshot)
            config["lastRevisionId"] = snapshot["manifest"]["revisionId"]
            config["lastSuccessAt"] = utc_now_iso()
            self._save_config(config)
            return self.state()
        current = self.capture(config, key, self._local(config, key))
        _, _, recovery_root = self._paths(config)
        recovery_root.mkdir(mode=0o700, parents=True, exist_ok=True)
        recovery = recovery_root / f"recovery-{uuid.uuid4()}.bin"
        recovery.write_bytes(_encrypt(key, "recovery", config["vaultId"], _json_bytes(current)))
        original_revision_id = snapshot["manifest"]["revisionId"]
        snapshot = {
            "manifest": {
                **snapshot["manifest"],
                "revisionId": f"rev-{uuid.uuid4()}",
                "parents": [original_revision_id],
                "createdAt": utc_now_iso(),
            },
            "resources": snapshot.get("resources", {}),
        }
        for entity in snapshot["manifest"].get("entities", []):
            self._apply_entity(entity, snapshot["resources"], config)
        self._upload(transport, config, key, snapshot)
        head = self._remote_head(transport, config, key)
        history = [snapshot["manifest"]["revisionId"]] + (head[0].get("history", []) if head else [])
        next_head = {"format": FORMAT, "version": 1, "revisionId": snapshot["manifest"]["revisionId"], "history": list(dict.fromkeys(history))[:MAX_HISTORY]}
        path = f"vault/{config['vaultId']}/{ 'backup-head' if config.get('mode') == 'backup' else 'head'}"
        body = _encrypt(key, "backup-head" if config.get("mode") == "backup" else "head", config["vaultId"], _json_bytes(next_head))
        if head and not transport.put_if_match(path, head[1], body):
            raise _error("CONFIG_SYNC_CONFLICT", "remote head changed during restore")
        if not head and not transport.put_if_none(path, body):
            raise _error("CONFIG_SYNC_CONFLICT", "remote head already exists")
        self._save_local(config, key, snapshot)
        config["lastRevisionId"] = snapshot["manifest"]["revisionId"]
        config["lastSuccessAt"] = utc_now_iso()
        self._save_config(config)
        return self.state()

    def change_password(self, value: dict[str, Any]) -> dict[str, Any]:
        config = self._config()
        if not config:
            raise _error("CONFIG_SYNC_LOCKED", "S3 sync is not configured")
        key = self._key or _open_vault(config["vaultHeader"], str(value.get("currentPassword") or ""))
        next_header = _rewrap_vault(config["vaultHeader"], key, str(value.get("newPassword") or ""))
        remote = self._transport(config).get("header")
        if remote and not self._transport(config).put_if_match("header", remote[1], _json_bytes(next_header)):
            raise _error("CONFIG_SYNC_CONFLICT", "remote vault header changed during password update")
        config["vaultHeader"] = next_header
        self._key = key
        self._save_config(config)
        return self.state()

    def disconnect(self) -> dict[str, Any]:
        config = self._config()
        if config:
            self.store.delete_secret(f"secret:config-sync:s3:{config['stateId']}:connection")
            self.store.delete_secret(f"secret:config-sync:s3:{config['stateId']}:vault-key")
            _, _, root = self._paths(config)
            for child in root.glob("*"):
                child.unlink(missing_ok=True)
            root.rmdir() if root.exists() and not any(root.iterdir()) else None
        self._key = None
        self.store.delete_state("config", "configSyncS3")
        return self.state()

    def _apply_entity(self, entity: dict[str, Any], resources: dict[str, str], config: dict[str, Any]) -> None:
        domain = entity["domain"]
        payload = dict(entity.get("payload") or {})
        if entity.get("deleted"):
            identifier = str(payload.get("id") or entity.get("entityId", "").split(":")[-1])
            if domain == "providers":
                self.store.delete_provider(identifier)
            elif domain == "mcp":
                if payload.get("projectGroupLogicalId"):
                    payload["project_path"] = self._mapped_path(config, payload)
                self.store.delete_mcp_server(identifier)
            elif domain == "skills":
                project_path = self._mapped_path(config, payload) if payload.get("projectGroupLogicalId") else payload.get("projectPath", "")
                self.store._skill_mutation("skills.remove", {"id": identifier, "level": payload.get("level"), "projectPath": project_path})
            elif domain == "subagents":
                self.store._agent_mutation("agents.remove", {"id": identifier})
            elif domain == "instructions":
                if payload.get("scope") == "global":
                    (Path.home() / ".pi" / "agent" / "AGENTS.md").unlink(missing_ok=True)
                elif payload.get("projectGroupLogicalId"):
                    path = self._mapped_path(config, payload)
                    group = self.store.project_group_for_path(path)
                    if group:
                        self.store.set_project_group_instructions(group["id"], "")
            elif domain == "automation":
                self.store.delete_scheduled_task(identifier)
            elif domain == "memory" and payload.get("groupId"):
                self.store.set_project_group_memory(payload["groupId"], [])
            elif domain == "plugins":
                config.setdefault("pluginIntents", {}).pop(identifier, None)
            return
        if domain == "application":
            for provider_key in ("defaultProviderId", "promptEnhancementProviderId"):
                provider_id = payload.get(provider_key)
                if provider_id and self.store.get_provider(provider_id) is None:
                    raise _error("CONFIG_SYNC_DEPENDENCY", f"application references missing provider {provider_id}")
            current = self.store.get_setting("app") or {}
            if not isinstance(current, dict):
                current = {}
            for key in APPLICATION_FIELDS:
                current.pop(key, None)
            current.update({key: payload[key] for key in APPLICATION_FIELDS if key in payload})
            self.store.set_setting("app", current, "app")
        elif domain == "providers":
            provider_id = str(payload.get("id") or entity["entityId"].split(":", 1)[-1])
            secret = payload.pop("portableApiKey", "") if config.get("includeSecrets") else ""
            provider_config = {
                key: payload.pop(key)
                for key in ("headers", "supportsReasoning", "supportedThinkingLevels", "contextWindow", "maxOutputTokens", "temperature")
                if key in payload
            }
            update = {
                "id": provider_id,
                "name": payload.get("name"),
                "vendor_key": payload.get("vendorKey"),
                "base_url": payload.get("baseUrl"),
                "api_style": payload.get("apiStyle"),
                "auth_kind": payload.get("authKind"),
                "models_json": json.dumps(payload.get("models", []), separators=(",", ":")),
                "default_model_id": payload.get("defaultModelId"),
                "config_json": json.dumps(provider_config, separators=(",", ":")),
            }
            enabled = not (entity.get("secretBearing") and not secret)
            try:
                self.store.update_provider(**update, secret_value=secret or None, enabled=enabled)
            except KeyError:
                self.store.create_provider(**update, secret_value=secret, enabled=enabled)
        elif domain == "mcp":
            if payload.get("projectGroupLogicalId"):
                payload["project_path"] = self._mapped_path(config, payload)
                payload["level"] = "project"
            if not config.get("includeSecrets"):
                payload["env"] = {}
                payload["headers"] = {}
            if entity.get("secretBearing") and not payload.get("env") and not payload.get("headers"):
                payload["enabled"] = False
            self.store.set_mcp_server({
                "id": payload.get("id"),
                "label": payload.get("label"),
                "transport": payload.get("transport"),
                "command": payload.get("command"),
                "args": payload.get("args", []),
                "env": payload.get("env", {}),
                "url": payload.get("url", ""),
                "headers": payload.get("headers", {}),
                "timeout_seconds": payload.get("timeoutSeconds", 0),
                "enabled": payload.get("enabled", True),
                "scope_json": payload.get("scopeJson", "{}"),
                "description": payload.get("description", ""),
                "level": payload.get("level", "global"),
                "project_path": payload.get("project_path", payload.get("projectPath", "")),
            })
        elif domain == "skills":
            resource_id = payload.pop("bodyResourceId", "")
            body = base64.b64decode(resources[resource_id]).decode() if resource_id in resources else ""
            resource_entries = payload.pop("resourceEntries", [])
            if payload.get("projectGroupLogicalId"):
                payload["projectPath"] = self._mapped_path(config, payload)
                payload["level"] = "project"
            params = {**payload, "id": payload.get("id") or entity["entityId"].split(":")[-1], "body": body, "level": payload.get("level", "global"), "projectPath": payload.get("projectPath", "")}
            updated = self.store._skill_mutation("skills.update", params)
            if updated.get("skill") is None:
                updated = self.store._skill_mutation("skills.create", params)
            skill_path = Path(updated["skill"]["path"])
            if resource_entries:
                if len(resource_entries) > MAX_SKILL_RESOURCES:
                    raise _error("CONFIG_SYNC_LIMIT_EXCEEDED", "too many skill resources")
                total = 0
                for entry in resource_entries:
                    relative = str(entry.get("path") or "")
                    resource_id = str(entry.get("resourceId") or "")
                    target = (skill_path.parent / relative).resolve()
                    if not relative or Path(relative).is_absolute() or target.parent != skill_path.parent and skill_path.parent not in target.parents:
                        raise _error("CONFIG_SYNC_INVALID", "skill resource path is unsafe")
                    raw = base64.b64decode(resources.get(resource_id, ""), validate=True)
                    if len(raw) > MAX_SKILL_RESOURCE_BYTES:
                        raise _error("CONFIG_SYNC_LIMIT_EXCEEDED", "skill resource is too large")
                    total += len(raw)
                    if total > MAX_SKILL_RESOURCE_TOTAL_BYTES:
                        raise _error("CONFIG_SYNC_LIMIT_EXCEEDED", "skill resources are too large")
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(raw)
        elif domain == "subagents":
            resource_id = payload.pop("bodyResourceId", "")
            body = base64.b64decode(resources[resource_id]).decode() if resource_id in resources else ""
            result = self.store._agent_mutation("agents.update", {**payload, "id": payload.get("id") or entity["entityId"].split(":")[-1], "body": body})
            if result.get("subagent") is None:
                self.store._agent_mutation("agents.create", {**payload, "id": payload.get("id") or entity["entityId"].split(":")[-1], "body": body})
        elif domain == "instructions":
            content = str(payload.get("content") or "")
            if payload.get("scope") == "global":
                path = Path.home() / ".pi" / "agent" / "AGENTS.md"
                path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                path.write_text(content)
            elif payload.get("projectGroupLogicalId"):
                path = self._mapped_path(config, payload)
                group = self.store.project_group_for_path(path or "")
                if not group:
                    raise _error("CONFIG_SYNC_MAPPING_REQUIRED", "mapped project group is unavailable")
                self.store.set_project_group_instructions(group["id"], content)
        elif domain == "automation":
            task = {**payload, "id": payload.get("id") or entity["entityId"].split(":")[-1], "enabled": False}
            if payload.get("workspaceProjectLogicalId") or payload.get("projectGroupLogicalId"):
                task["workspacePath"] = self._mapped_path(config, payload)
            if self.store.get_scheduled_task(task["id"]):
                self.store.update_scheduled_task(task)
            else:
                self.store.import_scheduled_tasks([task])
        elif domain == "memory" and payload.get("projectGroupLogicalId"):
            path = self._mapped_path(config, payload)
            group = self.store.project_group_for_path(path or "")
            if not group:
                raise _error("CONFIG_SYNC_MAPPING_REQUIRED", "mapped project group is unavailable")
            self.store.set_project_group_memory(group["id"], payload.get("memory", {}).get("entries", []))
        elif domain == "plugins":
            config.setdefault("pluginIntents", {})[str(payload.get("id") or entity["entityId"].removeprefix("plugin:"))] = payload


def _parse_document(raw: str) -> tuple[dict[str, str], str]:
    lines = raw.removeprefix("\ufeff").splitlines(keepends=True)
    if not lines or lines[0].strip() != "---":
        return {}, raw
    end = next((index for index, line in enumerate(lines[1:], 1) if line.strip() == "---"), None)
    if end is None:
        return {}, raw
    front: dict[str, str] = {}
    for line in lines[1:end]:
        if ":" in line and not line[:1].isspace():
            key, value = line.split(":", 1)
            front[key.strip().lower()] = value.strip()
    return front, "".join(lines[end + 1:])
