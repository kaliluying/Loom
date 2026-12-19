from __future__ import annotations
from .utc_time import utc_now_iso

import hashlib
import ipaddress
import json
import os
import shutil
import secrets
import subprocess
import tempfile
import threading
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path
from typing import Any


MAX_PACKAGE_BYTES = 50 * 1024 * 1024
MAX_PACKAGE_FILES = 2000
MAX_MARKET_BYTES = 8 * 1024 * 1024
PACKAGE_HOST_ALLOWLIST = ("github.com", "githubusercontent.com", "cnb.cool")
OFFICIAL_CATALOG_URL = "https://plugins.aiuo.net/catalog.json"


class PluginStoreError(ValueError):
    pass


class MarketplaceHttpError(PluginStoreError):
    def __init__(self, status: int) -> None:
        super().__init__(f"PLUGIN_NETWORK: marketplace answered {status}")
        self.status = status


def _write_json_atomically(path: Path, value: Any) -> None:
    temp = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=path.parent, prefix=f".{path.stem}-", suffix=".tmp", delete=False,
        ) as handle:
            temp = Path(handle.name)
            json.dump(value, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        os.replace(temp, path)
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def _sanitize_id(value: str) -> str:
    return "".join(char if char.isascii() and (char.isalnum() or char in ".-_") else "_" for char in value)


def _locale_key(locale: str) -> str:
    value = locale.strip().replace("_", "-").lower()
    return "zh-CN" if value in {"zh", "zh-cn", "zh-hans", "zh-sg"} or value.startswith(("zh-cn-", "zh-hans-", "zh-sg-")) else "en"


def _localized(i18n: Any, locale: str, field: str, fallback: Any) -> Any:
    if not isinstance(i18n, dict):
        return fallback
    for key in (_locale_key(locale), "en", "zh-CN"):
        value = i18n.get(key, {}).get(field) if isinstance(i18n.get(key), dict) else None
        if isinstance(value, str) and value.strip():
            return value
    return fallback


def _safe_child(root: Path, relative: str) -> Path:
    if not isinstance(relative, str) or not relative.strip():
        raise PluginStoreError("PLUGIN_INVALID: path is required")
    candidate = (root / relative).resolve()
    try:
        candidate.relative_to(root.resolve())
    except ValueError as error:
        raise PluginStoreError("PLUGIN_INVALID: path escapes plugin root") from error
    return candidate


def _permission_diff(old: list[str], new: list[str]) -> list[str]:
    return [permission for permission in new if permission not in old]


def _version_key(value: str) -> tuple[int, ...]:
    parts: list[int] = []
    for part in str(value).split("."):
        digits = "".join(char for char in part if char.isdigit())
        parts.append(int(digits or 0))
    return tuple((parts + [0, 0, 0])[:3])


def _package_url_allowed(url: str, catalog_url: str) -> bool:
    parsed = urllib.parse.urlparse(url)
    catalog_scheme = urllib.parse.urlparse(catalog_url).scheme
    if parsed.scheme == "file":
        return catalog_scheme == "file" and (not parsed.netloc or parsed.netloc == "localhost")
    if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password:
        return False
    host = parsed.hostname.lower().rstrip(".")
    if parsed.scheme == "http":
        if host == "localhost":
            return True
        try:
            return ipaddress.ip_address(host).is_loopback
        except ValueError:
            return False
    catalog_host = urllib.parse.urlparse(catalog_url).hostname
    return host == (catalog_host or "").lower() or any(
        host == allowed or host.endswith(f".{allowed}") for allowed in PACKAGE_HOST_ALLOWLIST
    )


def _resolved_trust(entry: dict[str, Any], catalog_url: str) -> str:
    declared = str(entry.get("trust") or "").strip().lower()
    if not declared:
        declared = "verified" if entry.get("verified") else "community"
    if declared == "verified":
        return "verified" if catalog_url == OFFICIAL_CATALOG_URL else "community"
    return declared if declared in {"community", "unknown"} else "unknown"


def _manifest_summary(manifest: dict[str, Any], *, locale: str, path: str, enabled: bool,
                      source: str, bundled: bool, existing: dict[str, Any] | None = None,
                      permissions: list[str] | None = None, marketplace: dict[str, Any] | None = None,
                      auto_update: bool | None = None) -> dict[str, Any]:
    raw_contributes = manifest.get("contributes")
    contributes: dict[str, Any] = raw_contributes if isinstance(raw_contributes, dict) else {}
    capabilities: list[str] = []
    if isinstance(manifest.get("ui"), dict) and manifest["ui"].get("panel"):
        capabilities.append("panel")
    if manifest.get("renderer"):
        capabilities.append("rendererUi")
    capability_map = {
        "commands": "commands", "views": "views", "agentExtensions": "agentExtension",
        "composerTransforms": "composerTransform", "providers": "providers", "agentTools": "tools",
        "skills": "skills", "themes": "themes", "mcpServers": "mcp", "services": "services",
    }
    for key, value in capability_map.items():
        if isinstance(contributes.get(key), list) and contributes[key]:
            capabilities.append(value)
    bus = contributes.get("bus")
    if isinstance(bus, dict) and any(isinstance(bus.get(key), list) and bus[key] for key in ("publish", "subscribe")):
        capabilities.append("bus")

    settings: list[dict[str, Any]] = []
    for item in contributes.get("settings", []) if isinstance(contributes.get("settings"), list) else []:
        if not isinstance(item, dict) or not isinstance(item.get("key"), str) or not isinstance(item.get("title"), str):
            continue
        setting = {key: item[key] for key in ("key", "title", "description", "type", "default", "command") if key in item}
        setting["scope"] = "plugin"
        if isinstance(item.get("enum"), list):
            setting["enum"] = item["enum"]
        settings.append(setting)

    now = utc_now_iso()
    row = {
        "id": manifest["id"],
        "name": _localized(manifest.get("i18n"), locale, "name", manifest["name"]),
        "version": manifest["version"],
        "enabled": enabled,
        "scope": (existing or {}).get("scope", {"mode": "global", "projects": []}),
        "source": source,
        "bundled": bundled,
        "status": "ready" if enabled else "disabled",
        "errorMessage": None,
        "permissions": list(permissions if permissions is not None else manifest.get("permissions", [])),
        "path": path,
        "capabilities": capabilities,
        "description": _localized(manifest.get("i18n"), locale, "description", manifest.get("description")),
        "author": manifest.get("author"),
        "installedAt": (existing or {}).get("installedAt", now),
        "updatedAt": now,
        "marketplace": marketplace if marketplace is not None else (existing or {}).get("marketplace"),
        "autoUpdate": auto_update if auto_update is not None else (existing or {}).get("autoUpdate", False),
        "updateAvailable": None,
        "yanked": None,
        "ui": manifest.get("ui"),
        "fs": manifest.get("fs"),
        "settings": settings,
    }
    # i18n is runtime-only in the Rust registry and is reconstructed from the manifest.
    return row


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class _PackageRedirect(urllib.request.HTTPRedirectHandler):
    max_repeats = 5
    max_redirections = 10

    def __init__(self, catalog_url: str) -> None:
        super().__init__()
        self.catalog_url = catalog_url

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        resolved = urllib.parse.urljoin(req.full_url, newurl)
        if not _package_url_allowed(resolved, self.catalog_url):
            return None
        return super().redirect_request(req, fp, code, msg, headers, resolved)


class PluginStore:
    """Own plugin registry, installation and marketplace metadata for the local Host."""

    def __init__(self, data_dir: Path, builtin_dir: Path | None = None) -> None:
        self.data_dir = data_dir.resolve()
        self.builtin_dir = builtin_dir.resolve() if builtin_dir else None
        self.registry_path = self.data_dir / "plugins" / "registry.json"
        self.catalog_path = self.data_dir / "plugins" / "market" / "catalog.json"
        self.cache_meta_path = self.data_dir / "plugins" / "market" / "cache-meta.json"
        self._registry_lock = threading.RLock()
        self._market_refresh_sequence = 0
        self._published_market_refresh: tuple[int, dict[str, Any]] | None = None
        self._install_cancel: threading.Event | None = None
        self._device_id: str | None = None
        for relative in ("plugins/installed", "plugins/disabled", "plugins/data", "plugins/logs", "plugins/cache/download", "plugins/cache/backup", "plugins/market"):
            (self.data_dir / relative).mkdir(parents=True, exist_ok=True)
        self._rows = self._read_registry()
        self.sync_builtins()

    def _read_registry(self) -> list[dict[str, Any]]:
        try:
            raw = json.loads(self.registry_path.read_text())
        except (OSError, ValueError, json.JSONDecodeError):
            return []
        return [row for row in raw if isinstance(row, dict) and isinstance(row.get("id"), str)] if isinstance(raw, list) else []

    def _save(self) -> None:
        with self._registry_lock:
            self.registry_path.parent.mkdir(parents=True, exist_ok=True)
            _write_json_atomically(self.registry_path, self._rows)

    def _manifest(self, root: Path) -> dict[str, Any]:
        try:
            manifest = json.loads((root / "manifest.json").read_text())
        except (OSError, ValueError, json.JSONDecodeError) as error:
            raise PluginStoreError(f"PLUGIN_INVALID: manifest.json is not readable: {error}") from error
        if not isinstance(manifest, dict) or not all(isinstance(manifest.get(key), str) and manifest[key].strip() for key in ("id", "name", "version", "main")):
            raise PluginStoreError("PLUGIN_INVALID: id/name/version/main required")
        _safe_child(root, manifest["main"])
        if not _safe_child(root, manifest["main"]).is_file():
            raise PluginStoreError("PLUGIN_LOAD_FAILED: main entry missing")
        ui = manifest.get("ui")
        if isinstance(ui, dict) and ui.get("panel") and not _safe_child(root, ui["panel"]).is_file():
            raise PluginStoreError("PLUGIN_INVALID: ui.panel missing")
        for group in ("skills", "agentExtensions"):
            entries = manifest.get("contributes", {}).get(group, []) if isinstance(manifest.get("contributes"), dict) else []
            for entry in entries if isinstance(entries, list) else []:
                relative = entry.get("path") if isinstance(entry, dict) else entry
                if isinstance(relative, str) and not _safe_child(root, relative).exists():
                    raise PluginStoreError(f"PLUGIN_INVALID: contribution missing: {relative}")
        return manifest

    def _row(self, row: dict[str, Any]) -> dict[str, Any]:
        result = dict(row)
        path = Path(result["path"]) if isinstance(result.get("path"), str) else None
        if path and path.is_dir():
            try:
                manifest = self._manifest(path)
                rebuilt = _manifest_summary(manifest, locale=self.locale, path=str(path), enabled=bool(row.get("enabled")), source=str(row.get("source", "installed")), bundled=bool(row.get("bundled", False)), existing=row, permissions=list(row.get("permissions", manifest.get("permissions", []))), marketplace=row.get("marketplace"), auto_update=row.get("autoUpdate"))
                rebuilt["updateAvailable"] = row.get("updateAvailable")
                rebuilt["yanked"] = row.get("yanked")
                return rebuilt
            except PluginStoreError:
                pass
        return result

    @property
    def locale(self) -> str:
        return getattr(self, "_locale", "en")

    def set_locale(self, locale: str) -> dict[str, Any]:
        if locale.strip() and locale.lower() != "auto":
            self._locale = locale
        return {"ok": True, "locale": self.locale}

    def _replace(self, row: dict[str, Any]) -> dict[str, Any]:
        self._rows = [item for item in self._rows if item.get("id") != row["id"]]
        self._rows.append(row)
        self._save()
        return self._row(row)

    def list(self) -> list[dict[str, Any]]:
        return [self._row(row) for row in self._rows]

    def _find(self, plugin_id: str) -> dict[str, Any] | None:
        return next((row for row in self._rows if row.get("id") == plugin_id), None)

    def sync_builtins(self) -> None:
        if not self.builtin_dir or not self.builtin_dir.is_dir():
            return
        shipped: set[str] = set()
        by_id: dict[str, dict[str, Any]] = {
            row["id"]: row for row in self._rows if isinstance(row.get("id"), str)
        }
        changed = False
        for child in self.builtin_dir.iterdir():
            if not child.is_dir() or not (child / "manifest.json").exists():
                continue
            try:
                manifest = self._manifest(child)
            except PluginStoreError:
                continue
            plugin_id = manifest["id"]
            shipped.add(plugin_id)
            existing = by_id.get(plugin_id)
            if existing and existing.get("source") not in {"builtin", "marketplace"}:
                continue
            candidate = _manifest_summary(
                manifest,
                locale=self.locale,
                path=str(child),
                enabled=bool((existing or {}).get("enabled", manifest.get("enabledByDefault", True))),
                source="builtin",
                bundled=True,
                existing=existing,
                permissions=list((existing or {}).get("permissions", manifest.get("permissions", []))),
                marketplace=(existing or {}).get("marketplace"),
                auto_update=(existing or {}).get("autoUpdate", False),
            )
            if existing is not None:
                comparable_old = {k: v for k, v in existing.items() if k != "updatedAt"}
                comparable_new = {k: v for k, v in candidate.items() if k != "updatedAt"}
                if comparable_old == comparable_new:
                    continue
            by_id[plugin_id] = candidate
            changed = True
        next_rows = [
            row
            for row in by_id.values()
            if not (row.get("source") == "builtin" and row.get("id") not in shipped)
        ]
        if len(next_rows) != len(self._rows):
            changed = True
        if changed:
            self._rows = next_rows
            self._save()

    def load_dev(self, path: str) -> dict[str, Any]:
        root = Path(path).expanduser().resolve()
        manifest = self._manifest(root)
        return {"plugin": self._replace(_manifest_summary(manifest, locale=self.locale, path=str(root), enabled=True, source="dev", bundled=False, existing=self._find(manifest["id"]), permissions=list(manifest.get("permissions", [])), auto_update=False))}

    def set_enabled(self, plugin_id: str, enabled: bool) -> dict[str, Any] | None:
        row = self._find(plugin_id)
        if row is None:
            return None
        row["enabled"] = enabled
        row["status"] = "ready" if enabled else "disabled"
        row["updatedAt"] = utc_now_iso()
        self._save()
        return {"plugin": self._row(row)}

    def uninstall(self, plugin_id: str) -> dict[str, Any]:
        row = self._find(plugin_id)
        if row is None:
            return {"ok": False}
        if row.get("bundled"):
            raise PluginStoreError("PLUGIN_INVALID: a bundled plugin cannot be uninstalled; disable it instead")
        self._rows = [item for item in self._rows if item.get("id") != plugin_id]
        if row.get("source") != "dev":
            shutil.rmtree(self.data_dir / "plugins" / "installed" / _sanitize_id(plugin_id), ignore_errors=True)
        shutil.rmtree(self.data_dir / "plugins" / "data" / _sanitize_id(plugin_id), ignore_errors=True)
        self._save()
        return {"ok": True}

    def set_auto_update(self, plugin_id: str, enabled: bool) -> dict[str, Any] | None:
        row = self._find(plugin_id)
        if row is None:
            return None
        row["autoUpdate"] = enabled
        row["updatedAt"] = utc_now_iso()
        self._save()
        return {"plugin": self._row(row)}

    def set_scope(self, plugin_id: str, scope: dict[str, Any]) -> dict[str, Any] | None:
        row = self._find(plugin_id)
        if row is None:
            return None
        row["scope"] = scope if isinstance(scope, dict) else {"mode": "global", "projects": []}
        row["updatedAt"] = utc_now_iso()
        self._save()
        return {"plugin": self._row(row)}

    def _copy_tree(self, source: Path, target: Path) -> None:
        files = 0
        size = 0
        for root, dirs, names in os.walk(source, followlinks=False):
            root_path = Path(root)
            for name in dirs:
                if (root_path / name).is_symlink():
                    raise PluginStoreError("PLUGIN_INVALID: symlinks are not allowed in plugin packages")
            for name in names:
                src = root_path / name
                if src.is_symlink():
                    raise PluginStoreError("PLUGIN_INVALID: symlinks are not allowed in plugin packages")
                files += 1
                size += src.stat().st_size
                if files > MAX_PACKAGE_FILES or size > MAX_PACKAGE_BYTES:
                    raise PluginStoreError("PLUGIN_INVALID: package exceeds file or size limit")
        shutil.copytree(source, target)

    def _extract(self, package: Path, target: Path, expected: str | None) -> None:
        digest = hashlib.sha256()
        with package.open("rb") as handle:
            while chunk := handle.read(1024 * 1024):
                digest.update(chunk)
        if expected and digest.hexdigest().lower() != expected.lower():
            raise PluginStoreError("PLUGIN_INTEGRITY: checksum mismatch")
        if package.stat().st_size > MAX_PACKAGE_BYTES:
            raise PluginStoreError("PLUGIN_INVALID: package exceeds 50MB limit")
        with zipfile.ZipFile(package) as archive:
            members = archive.infolist()
            if len(members) > MAX_PACKAGE_FILES:
                raise PluginStoreError("PLUGIN_INVALID: package has too many files")
            declared_total = 0
            actual_total = 0
            for member in members:
                name = member.filename.replace("\\", "/")
                if name.startswith("/") or ".." in Path(name).parts or member.is_dir():
                    if ".." in Path(name).parts or name.startswith("/"):
                        raise PluginStoreError("PLUGIN_INVALID: package path escapes staging directory")
                    continue
                if member.external_attr >> 16 & 0o170000 == 0o120000:
                    raise PluginStoreError("PLUGIN_INVALID: symlinks are not allowed in plugin packages")
                declared_total += member.file_size
                if declared_total > MAX_PACKAGE_BYTES:
                    raise PluginStoreError("PLUGIN_INVALID: package exceeds 50MB limit")
                destination = _safe_child(target, name)
                destination.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(member) as source, destination.open("wb") as output:
                    while chunk := source.read(64 * 1024):
                        actual_total += len(chunk)
                        if actual_total > MAX_PACKAGE_BYTES:
                            raise PluginStoreError("PLUGIN_INVALID: package exceeds 50MB limit")
                        output.write(chunk)

    def install_from_path(self, source_path: str, *, enable: bool = True, source: str = "installed",
                          expected_shasum: str | None = None, auto_update: bool = False,
                          granted_permissions: list[str] | None = None,
                          marketplace: dict[str, Any] | None = None) -> dict[str, Any]:
        source_path_obj = Path(source_path).expanduser().resolve()
        if not source_path_obj.exists():
            raise PluginStoreError("PLUGIN_INVALID: package path missing")
        stage = Path(tempfile.mkdtemp(prefix="plugin-stage-", dir=self.data_dir / "plugins" / "cache" / "download"))
        try:
            content = stage / "content"
            if source_path_obj.is_dir():
                self._copy_tree(source_path_obj, content)
            else:
                content.mkdir()
                self._extract(source_path_obj, content, expected_shasum)
                manifests = list(content.rglob("manifest.json"))
                if len(manifests) != 1:
                    raise PluginStoreError("PLUGIN_INVALID: package must contain one manifest.json")
                manifest_root = manifests[0].parent
                if manifest_root != content:
                    nested = stage / "root"
                    shutil.move(str(manifest_root), nested)
                    content = nested
            manifest = self._manifest(content)
            existing = self._find(manifest["id"])
            granted = list(granted_permissions if granted_permissions is not None else manifest.get("permissions", []))
            for permission in manifest.get("permissions", []):
                if permission not in granted:
                    raise PluginStoreError(f"PLUGIN_PERMISSION_DENIED: missing grant for {permission}")
            target = self.data_dir / "plugins" / "installed" / _sanitize_id(manifest["id"])
            clash = next(
                (
                    row
                    for row in self._rows
                    if row.get("id") != manifest["id"] and _sanitize_id(str(row.get("id"))) == target.name
                ),
                None,
            )
            if clash is not None:
                raise PluginStoreError(f"PLUGIN_INVALID: plugin id collides with installed plugin {clash['id']!r}")
            backup = stage / "backup"
            if target.exists():
                shutil.move(str(target), backup)
            try:
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(content), target)
            except Exception:
                if target.exists():
                    shutil.rmtree(target, ignore_errors=True)
                if backup.exists():
                    shutil.move(str(backup), target)
                raise
            row = _manifest_summary(manifest, locale=self.locale, path=str(target), enabled=enable, source=source, bundled=bool(existing and existing.get("bundled")), existing=existing, permissions=granted, marketplace=marketplace, auto_update=auto_update or bool((existing or {}).get("autoUpdate")))
            result = {"plugin": self._replace(row), "upgraded": bool(existing and existing.get("version") != manifest["version"]), "permissionDiff": _permission_diff(list((existing or {}).get("permissions", [])), list(manifest.get("permissions", [])))}
            return {"result": result}
        finally:
            shutil.rmtree(stage, ignore_errors=True)

    def _catalog_url(self) -> str:
        return os.environ.get("PI_DESKTOP_PLUGIN_MARKET_URL", "").strip() or os.environ.get("LOOM_PLUGIN_MARKET_URL", "").strip() or OFFICIAL_CATALOG_URL

    def _device_id_value(self) -> str:
        if self._device_id is not None:
            return self._device_id
        device_path = self.data_dir / "plugins" / "market" / "device.json"
        try:
            value = json.loads(device_path.read_text())
            if isinstance(value, dict) and isinstance(value.get("deviceId"), str) and len(value["deviceId"]) == 64:
                int(value["deviceId"], 16)
                self._device_id = value["deviceId"]
                return self._device_id
        except (OSError, ValueError, TypeError):
            pass
        identity: str | None = None
        if os.name == "nt":
            try:
                import winreg
                with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Cryptography") as key:
                    identity = str(winreg.QueryValueEx(key, "MachineGuid")[0]).strip() or None
            except (OSError, ImportError):
                identity = None
        if os.name == "posix" and __import__("sys").platform == "darwin":
            try:
                output = subprocess.run(["ioreg", "-rd1", "-c", "IOPlatformExpertDevice"], capture_output=True, text=True, timeout=1, check=True).stdout
                marker = '"IOPlatformUUID" = "'
                if marker in output:
                    identity = output.split(marker, 1)[1].split('\"', 1)[0]
            except (OSError, subprocess.SubprocessError):
                pass
        if identity is None:
            for candidate in ("/etc/machine-id", "/var/lib/dbus/machine-id", "/sys/class/dmi/id/product_uuid"):
                try:
                    identity = Path(candidate).read_text().strip()
                except OSError:
                    continue
                if identity:
                    break
        self._device_id = hashlib.sha256(f"pi-desktop.device.v1:{identity}".encode()).hexdigest() if identity else secrets.token_hex(32)
        _write_json_atomically(device_path, {"deviceId": self._device_id})
        return self._device_id

    def _request(
        self,
        url: str,
        *,
        method: str = "GET",
        data: bytes | None = None,
        limit: int = MAX_MARKET_BYTES,
        package_catalog_url: str | None = None,
    ) -> tuple[int, bytes]:
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme == "file":
            with Path(urllib.request.url2pathname(parsed.path)).open("rb") as handle:
                body = handle.read(limit + 1)
            if len(body) > limit:
                raise PluginStoreError("PLUGIN_MARKET_INVALID: marketplace response exceeds size limit")
            return 200, body
        if parsed.scheme not in {"http", "https"} or parsed.username or parsed.password or not parsed.hostname:
            raise PluginStoreError("PLUGIN_NETWORK: marketplace URL is not allowed")
        headers = {"Accept": "application/json", "User-Agent": "loom-python-host"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            redirect_handler = _PackageRedirect(package_catalog_url) if package_catalog_url else _NoRedirect()
            with urllib.request.build_opener(redirect_handler).open(request, timeout=5) as response:
                if response.status < 200 or response.status >= 300:
                    raise MarketplaceHttpError(response.status)
                body = response.read(limit + 1)
                if len(body) > limit:
                    raise PluginStoreError("PLUGIN_MARKET_INVALID: marketplace response exceeds size limit")
                return response.status, body
        except urllib.error.HTTPError as error:
            if 300 <= error.code < 400:
                raise PluginStoreError("PLUGIN_NETWORK: marketplace redirects are not followed") from error
            raise MarketplaceHttpError(error.code) from error
        except OSError as error:
            raise PluginStoreError(f"PLUGIN_NETWORK: marketplace request failed: {error}") from error

    def _resolve_download(
        self,
        plugin_id: str,
        version: str | None,
        catalog_url: str,
        *,
        official: bool,
    ) -> list[dict[str, Any]] | None:
        parsed = urllib.parse.urlparse(catalog_url)
        if not official or parsed.scheme not in {"http", "https"}:
            return None
        endpoint = f"{parsed.scheme}://{parsed.netloc}/api/v1/download/resolve"
        body = json.dumps({"deviceId": self._device_id_value(), "pluginId": plugin_id, **({"version": version} if version else {})}).encode()
        request = urllib.request.Request(endpoint, data=body, method="POST", headers={"Accept": "application/json", "Content-Type": "application/json", "User-Agent": "loom-python-host"})
        try:
            with urllib.request.build_opener(_NoRedirect()).open(request, timeout=3) as response:
                if response.status < 200 or response.status >= 300:
                    if response.status in {429, 503}:
                        return None
                    if response.status in {403, 404}:
                        raise PluginStoreError(f"PLUGIN_MARKET_NOT_PUBLISHED: marketplace answered {response.status}")
                    raise PluginStoreError(f"PLUGIN_NETWORK: marketplace answered {response.status}")
                raw = response.read(MAX_MARKET_BYTES + 1)
        except urllib.error.HTTPError as error:
            if error.code in {429, 503}:
                return None
            if error.code in {403, 404}:
                raise PluginStoreError(f"PLUGIN_MARKET_NOT_PUBLISHED: marketplace answered {error.code}") from error
            raise PluginStoreError(f"PLUGIN_NETWORK: marketplace answered {error.code}") from error
        except (OSError, urllib.error.URLError):
            return None
        try:
            payload = json.loads(raw)
        except (ValueError, json.JSONDecodeError) as error:
            raise PluginStoreError("PLUGIN_MARKET_INVALID: resolve response is not JSON") from error
        downloads = payload.get("downloads") if isinstance(payload, dict) else None
        if not isinstance(downloads, list) or not downloads:
            raise PluginStoreError("PLUGIN_MARKET_INVALID: resolve response has no downloads")
        result: list[dict[str, Any]] = []
        rejected_mirror = False
        for item in downloads:
            if not isinstance(item, dict) or not isinstance(item.get("url"), str) or not isinstance(item.get("sha256"), str) or len(item["sha256"]) != 64 or not isinstance(item.get("sizeBytes"), int) or item["sizeBytes"] < 0:
                raise PluginStoreError("PLUGIN_MARKET_INVALID: resolve response has invalid download metadata")
            try:
                int(item["sha256"], 16)
            except ValueError as error:
                raise PluginStoreError("PLUGIN_MARKET_INVALID: resolve response has invalid download metadata") from error
            if not _package_url_allowed(item["url"], catalog_url):
                rejected_mirror = True
                continue
            result.append({"url": item["url"], "sha256": item["sha256"].lower(), "sizeBytes": item["sizeBytes"]})
        if not result and rejected_mirror:
            raise PluginStoreError("PLUGIN_MARKET_UNTRUSTED_HOST: resolve targets are not allowed")
        return result

    def refresh_market(self, force: bool = True) -> dict[str, Any]:
        source = self._catalog_url()
        if not force and self.catalog_path.exists() and self.cache_meta_path.exists():
            try:
                meta = json.loads(self.cache_meta_path.read_text())
                if meta.get("sourceUrl") == source:
                    return meta
            except (OSError, ValueError, json.JSONDecodeError):
                pass
        with self._registry_lock:
            self._market_refresh_sequence += 1
            sequence = self._market_refresh_sequence
        _, raw = self._request(source)
        try:
            catalog = json.loads(raw)
        except json.JSONDecodeError as error:
            raise PluginStoreError(f"PLUGIN_MARKET_INVALID: catalog is not JSON: {error}") from error
        if not isinstance(catalog, dict) or not isinstance(catalog.get("plugins"), list) or not catalog["plugins"]:
            raise PluginStoreError("PLUGIN_MARKET_INVALID: catalog has no plugins")
        base = str(catalog.get("artifactBaseUrl") or "").strip()
        catalog_url = source.rsplit("/", 1)[0] + "/" if "/" in source else source
        for entry in catalog["plugins"]:
            for version in entry.get("versions", []) if isinstance(entry, dict) else []:
                if isinstance(version, dict) and isinstance(version.get("url"), str) and not urllib.parse.urlparse(version["url"]).scheme:
                    version["url"] = urllib.parse.urljoin(base if base else catalog_url, version["url"])
        meta = {"sourceUrl": source, "providerId": catalog.get("providerId", "official"), "fetchedAt": utc_now_iso(), "pluginCount": len(catalog["plugins"])}
        result = {**meta, "name": catalog.get("name"), "homepage": catalog.get("homepage"), "updatedAt": catalog.get("updatedAt")}
        with self._registry_lock:
            published = self._published_market_refresh
            if published is not None and sequence < published[0]:
                return published[1].copy()
            _write_json_atomically(self.catalog_path, catalog)
            _write_json_atomically(self.cache_meta_path, meta)
            self._published_market_refresh = (sequence, result.copy())
        return result

    def _refresh_market_with_fallback(self) -> None:
        try:
            self.refresh_market(True)
        except PluginStoreError:
            if not self.catalog_path.exists():
                raise

    def _catalog(self, *, refresh: bool = False, allow_missing: bool = False) -> dict[str, Any] | None:
        if refresh:
            self._refresh_market_with_fallback()
        try:
            catalog = json.loads(self.catalog_path.read_text())
        except FileNotFoundError as error:
            if allow_missing:
                return None
            raise PluginStoreError(f"PLUGIN_MARKET_INVALID: cached catalog is not readable: {error}") from error
        except (OSError, ValueError, json.JSONDecodeError) as error:
            raise PluginStoreError(f"PLUGIN_MARKET_INVALID: cached catalog is not readable: {error}") from error
        return catalog

    def _market_summary(self, entry: dict[str, Any]) -> dict[str, Any]:
        versions = [version for version in entry.get("versions", []) if isinstance(version, dict) and not version.get("yanked")]
        latest = max(versions, key=lambda item: _version_key(str(item.get("version", "0"))), default={})
        installed = self._find(str(entry.get("id", "")))
        url = str(latest.get("url", ""))
        installable = bool(
            latest.get("shasum") and url and _package_url_allowed(url, self._catalog_url())
        )
        return {
            "id": entry.get("id", ""), "name": _localized(entry.get("i18n"), self.locale, "name", entry.get("name", "")),
            "description": _localized(entry.get("i18n"), self.locale, "description", entry.get("description", "")),
            "author": entry.get("author", ""), "iconUrl": entry.get("iconUrl"), "latestVersion": latest.get("version", "0.0.0"),
            "downloads": entry.get("downloads"), "updatedAt": latest.get("publishedAt", utc_now_iso()), "categories": entry.get("categories", []),
            "permissionSummary": latest.get("permissions", []),
            "verified": _resolved_trust(entry, self._catalog_url()) == "verified",
            "trust": _resolved_trust(entry, self._catalog_url()),
            "publisherId": entry.get("publisherId"), "installed": installed is not None, "installedVersion": installed.get("version") if installed else None,
            "updateAvailable": bool(installed and _version_key(str(latest.get("version", "0"))) > _version_key(str(installed.get("version", "0")))),
            "installable": installable, "yanked": bool(entry.get("versions")) and not versions,
        }

    def market_search(self, query: str = "", category: str = "") -> dict[str, Any]:
        catalog = self._catalog(refresh=not self.catalog_path.exists())
        assert catalog is not None
        needle = query.strip().lower()
        results = []
        for entry in catalog.get("plugins", []):
            if category and category.lower() not in [str(item).lower() for item in entry.get("categories", [])]:
                continue
            haystack = " ".join(str(entry.get(key, "")) for key in ("id", "name", "description", "author")).lower()
            if needle and needle not in haystack:
                continue
            results.append(self._market_summary(entry))
        return {"plugins": results, "providerId": catalog.get("providerId", "official"), "sourceUrl": self._catalog_url()}

    def market_detail(self, plugin_id: str) -> dict[str, Any]:
        catalog = self._catalog()
        assert catalog is not None
        entry = next((item for item in catalog.get("plugins", []) if item.get("id") == plugin_id), None)
        if entry is None:
            raise KeyError(f"PLUGIN_NOT_FOUND: {plugin_id}")
        versions = sorted(entry.get("versions", []), key=lambda item: _version_key(str(item.get("version", "0"))), reverse=True)
        latest = next((item for item in versions if not item.get("yanked")), versions[0] if versions else {})
        return {"plugin": {**self._market_summary(entry), "readmeMarkdown": entry.get("readmeMarkdown"), "versions": versions, "screenshots": entry.get("screenshots", []), "homepage": entry.get("homepage"), "repository": entry.get("repository"), "permissions": latest.get("permissions", []), "safetyNotes": _localized(entry.get("i18n"), self.locale, "safetyNotes", entry.get("safetyNotes"))}}

    def _download_market(self, url: str, expected: str, cancel: threading.Event, catalog_url: str) -> Path:
        parsed = urllib.parse.urlparse(url)
        file_descriptor, stage_name = tempfile.mkstemp(
            prefix="plugin-package-", dir=self.data_dir / "plugins" / "cache" / "download"
        )
        os.close(file_descriptor)
        stage = Path(stage_name)
        digest = hashlib.sha256()
        try:
            if parsed.scheme == "file":
                source = Path(urllib.request.url2pathname(parsed.path))
                with source.open("rb") as input_file, stage.open("wb") as output:
                    while chunk := input_file.read(1024 * 1024):
                        if cancel.is_set():
                            raise PluginStoreError("PLUGIN_MARKET_CANCELLED: install cancelled")
                        digest.update(chunk)
                        output.write(chunk)
            else:
                _, body = self._request(
                    url, limit=MAX_PACKAGE_BYTES, package_catalog_url=catalog_url,
                )
                if cancel.is_set():
                    raise PluginStoreError("PLUGIN_MARKET_CANCELLED: install cancelled")
                digest.update(body)
                stage.write_bytes(body)
            if digest.hexdigest().lower() != expected.lower():
                raise PluginStoreError("PLUGIN_INTEGRITY: checksum mismatch")
            return stage
        except Exception:
            stage.unlink(missing_ok=True)
            raise

    def market_install(self, params: dict[str, Any]) -> dict[str, Any]:
        plugin_id = str(params.get("id") or "").strip()
        catalog = self._catalog(refresh=True)
        assert catalog is not None
        entry = next((item for item in catalog.get("plugins", []) if item.get("id") == plugin_id), None)
        if entry is None:
            raise KeyError(f"PLUGIN_NOT_FOUND: {plugin_id}")
        requested = str(params.get("version") or "").strip()
        versions = [item for item in entry.get("versions", []) if isinstance(item, dict)]
        version = (
            next((item for item in versions if item.get("version") == requested), None)
            if requested
            else max(
                (item for item in versions if not item.get("yanked")),
                key=lambda item: _version_key(str(item.get("version", "0"))),
                default=None,
            )
        )
        if version is None or version.get("yanked"):
            raise PluginStoreError("PLUGIN_MARKET_YANKED: requested version was withdrawn")
        url = str(version.get("url") or "")
        shasum = str(version.get("shasum") or "")
        if not url or len(shasum) != 64:
            raise PluginStoreError("PLUGIN_MARKET_INVALID: package download metadata is missing")
        catalog_url = self._catalog_url()
        if not _package_url_allowed(url, catalog_url):
            raise PluginStoreError("PLUGIN_MARKET_UNTRUSTED_HOST: package URL is not allowed")
        if not isinstance(params.get("grantedPermissions"), list):
            raise PluginStoreError("PLUGIN_PERMISSION_DENIED: explicit permission grants are required for marketplace installation")
        cancel = threading.Event()
        self._install_cancel = cancel
        package: Path | None = None
        try:
            official = catalog.get("providerId") == "official" or catalog_url == OFFICIAL_CATALOG_URL
            resolved = self._resolve_download(plugin_id, requested or None, catalog_url, official=official)
            candidates = resolved or [{"url": url, "sha256": shasum.lower(), "sizeBytes": version.get("sizeBytes", -1)}]
            integrity_error: PluginStoreError | None = None
            last_error: PluginStoreError | None = None
            all_transport_failures = True
            used_hash = shasum.lower()
            for candidate in candidates:
                try:
                    package = self._download_market(candidate["url"], candidate["sha256"], cancel, catalog_url)
                    size = candidate.get("sizeBytes", -1)
                    if isinstance(size, int) and size >= 0 and package.stat().st_size != size:
                        package.unlink(missing_ok=True)
                        raise PluginStoreError("PLUGIN_INTEGRITY: package size mismatch")
                    used_hash = candidate["sha256"]
                    break
                except PluginStoreError as error:
                    last_error = error
                    if error.args and str(error).startswith("PLUGIN_MARKET_CANCELLED:"):
                        raise
                    if str(error).startswith("PLUGIN_INTEGRITY:"):
                        integrity_error = error
                    if not str(error).startswith("PLUGIN_NETWORK: marketplace request failed"):
                        all_transport_failures = False
                    package = None
            if package is None and integrity_error is not None:
                raise integrity_error
            if package is None and resolved is not None and all_transport_failures:
                package = self._download_market(url, shasum, cancel, catalog_url)
                if isinstance(version.get("sizeBytes"), int) and version["sizeBytes"] >= 0 and package.stat().st_size != version["sizeBytes"]:
                    package.unlink(missing_ok=True)
                    raise PluginStoreError("PLUGIN_INTEGRITY: package size mismatch")
            if package is None and last_error is not None:
                raise last_error
            if package is None:
                raise PluginStoreError("PLUGIN_NETWORK: all marketplace download sources failed")
            return self.install_from_path(str(package), enable=bool(params.get("enable", True)), source="marketplace", expected_shasum=used_hash, auto_update=bool(params.get("autoUpdate", False)), granted_permissions=params["grantedPermissions"], marketplace={"providerId": catalog.get("providerId", "official"), "shasum": used_hash, "publisherId": entry.get("publisherId"), "trust": _resolved_trust(entry, catalog_url), "provenance": version.get("provenance")})
        finally:
            if package is not None:
                package.unlink(missing_ok=True)
            self._install_cancel = None

    def cancel_install(self, plugin_id: str) -> dict[str, Any]:
        cancelled = self._install_cancel is not None
        if self._install_cancel:
            self._install_cancel.set()
        return {"cancelled": cancelled, "id": plugin_id}

    def check_updates(self, refresh_remote: bool) -> dict[str, Any]:
        if refresh_remote:
            self._refresh_market_with_fallback()
        with self._registry_lock:
            # Keep the catalog read and registry publication ordered with cache refreshes.
            catalog = self._catalog(allow_missing=not refresh_remote)
            if catalog is None:
                return {"updates": [], "plugins": self.list()}
            updates = []
            for row in self._rows:
                entry = next((item for item in catalog.get("plugins", []) if item.get("id") == row.get("id")), None)
                if not entry:
                    row["updateAvailable"] = None
                    row["yanked"] = None
                    continue
                versions = entry.get("versions", [])
                row["yanked"] = next((
                    {"version": version.get("version"), "reason": version.get("yankedReason")}
                    for version in versions if version.get("version") == row.get("version") and version.get("yanked")
                ), None)
                latest = max((version for version in versions if not version.get("yanked")),
                             key=lambda item: _version_key(str(item.get("version", "0"))), default=None)
                if latest and _version_key(str(latest.get("version", "0"))) > _version_key(str(row.get("version", "0"))):
                    row["updateAvailable"] = {
                        "version": latest.get("version"), "changelog": latest.get("changelog"),
                        "shasum": latest.get("shasum", ""), "url": latest.get("url", ""),
                        "permissionDiff": _permission_diff(row.get("permissions", []), latest.get("permissions", [])),
                    }
                    updates.append(row["updateAvailable"])
                else:
                    row["updateAvailable"] = None
            self._save()
            return {"updates": updates, "plugins": self.list()}

    def apply_updates(self, only_auto: bool) -> dict[str, Any]:
        pending: list[tuple[dict[str, Any], dict[str, Any]]] = []
        for row in self._rows:
            update_available = row.get("updateAvailable")
            if isinstance(update_available, dict) and (not only_auto or row.get("autoUpdate")):
                pending.append((row, update_available))
        results = []
        for row, update in pending:
            if only_auto and update.get("permissionDiff"):
                continue
            granted = list(row.get("permissions", []))
            for permission in update.get("permissionDiff", []):
                if permission not in granted:
                    granted.append(permission)
            results.append(self.market_install({"id": row["id"], "version": update["version"], "enable": True, "autoUpdate": bool(row.get("autoUpdate")), "grantedPermissions": granted})["result"])
        return {"results": results, "plugins": self.list()}

    def _review_origin(self) -> str:
        parsed = urllib.parse.urlparse(self._catalog_url())
        if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password:
            raise PluginStoreError("PLUGIN_NETWORK: plugin reviews need an http(s) plugin center")
        return f"{parsed.scheme}://{parsed.netloc}"

    def reviews(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        if method == "market.reviewSummaries":
            ids = params.get("pluginIds")
            if not isinstance(ids, list) or not all(isinstance(item, str) for item in ids):
                raise PluginStoreError("pluginIds must be an array of strings")
            if not ids:
                return {"summaries": {}}
            url = self._review_origin() + "/api/v1/review-summaries?pluginIds=" + urllib.parse.quote(",".join(dict.fromkeys(ids)), safe=",")
            _, raw = self._request(url, limit=1024 * 1024)
            payload = json.loads(raw)
            return {"summaries": {key: value for key, value in payload.get("summaries", {}).items() if key in ids}}
        if method == "market.reviewTickers":
            ids = params.get("pluginIds")
            if not isinstance(ids, list) or not all(isinstance(item, str) for item in ids):
                raise PluginStoreError("pluginIds must be an array of strings")
            if not ids:
                return {"tickers": {}}
            url = self._review_origin() + "/api/v1/review-tickers?pluginIds=" + urllib.parse.quote(",".join(dict.fromkeys(ids)), safe=",")
            _, raw = self._request(url, limit=1024 * 1024)
            payload = json.loads(raw)
            return {"tickers": {key: value for key, value in payload.get("tickers", {}).items() if key in ids}}
        plugin_id = str(params.get("pluginId") or "").strip()
        if not plugin_id or len(plugin_id) > 128:
            raise PluginStoreError("pluginId is required")
        limit = min(max(int(params.get("limit", 20)), 1), 100)
        query = {"limit": limit, "sentiment": params.get("sentiment", "all"), "sort": params.get("sort", "newest")}
        if params.get("cursor") is not None:
            query["cursor"] = str(params["cursor"])
        url = self._review_origin() + f"/api/v1/plugins/{urllib.parse.quote(plugin_id, safe='')}/reviews?" + urllib.parse.urlencode(query)
        _, raw = self._request(url, limit=1024 * 1024)
        page = json.loads(raw)
        page["reviewUrl"] = self._review_origin() + "/plugins/" + urllib.parse.quote(plugin_id, safe="") + "#reviews"
        return page
