import hashlib
import json
import zipfile
from pathlib import Path

import pytest

from pi_host.plugins import PluginStore, PluginStoreError


def write_plugin(root: Path, plugin_id: str = "demo.plugin", version: str = "1.0.0") -> Path:
    root.mkdir(parents=True, exist_ok=True)
    (root / "main.js").write_text("export function onLoad() {}")
    (root / "manifest.json").write_text(json.dumps({
        "schemaVersion": 1,
        "id": plugin_id,
        "name": "Demo",
        "version": version,
        "main": "main.js",
        "permissions": ["ui.view"],
        "contributes": {"commands": [{"id": "hello", "title": "Hello"}]},
    }))
    return root


def make_package(path: Path, source: Path) -> str:
    with zipfile.ZipFile(path, "w") as archive:
        for item in source.rglob("*"):
            if item.is_file():
                archive.write(item, item.relative_to(source))
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_registry_install_enable_uninstall_round_trip(tmp_path):
    store = PluginStore(tmp_path)
    plugin = write_plugin(tmp_path / "source")

    installed = store.install_from_path(str(plugin), granted_permissions=["ui.view"])
    assert installed["result"]["plugin"]["id"] == "demo.plugin"
    assert store.list()[0]["source"] == "installed"

    disabled = store.set_enabled("demo.plugin", False)
    assert disabled["plugin"]["enabled"] is False
    assert store.set_enabled("demo.plugin", True)["plugin"]["enabled"] is True
    assert store.uninstall("demo.plugin") == {"ok": True}
    assert store.list() == []


def test_package_install_rejects_missing_permission_and_bad_checksum(tmp_path):
    store = PluginStore(tmp_path)
    source = write_plugin(tmp_path / "source")
    package = tmp_path / "demo.piplug"
    digest = make_package(package, source)

    with pytest.raises(PluginStoreError, match="PLUGIN_PERMISSION_DENIED"):
        store.install_from_path(str(package), expected_shasum=digest, granted_permissions=[])
    with pytest.raises(PluginStoreError, match="PLUGIN_INTEGRITY"):
        store.install_from_path(str(package), expected_shasum="0" * 64, granted_permissions=["ui.view"])


def test_directory_install_rejects_symlinked_directories(tmp_path):
    store = PluginStore(tmp_path / "data")
    source = write_plugin(tmp_path / "source")
    target = tmp_path / "outside"
    target.mkdir()
    (source / "outside-link").symlink_to(target, target_is_directory=True)

    with pytest.raises(PluginStoreError, match="symlinks are not allowed"):
        store.install_from_path(str(source), granted_permissions=["ui.view"])


def test_market_file_catalog_search_and_install(tmp_path, monkeypatch):
    package_source = write_plugin(tmp_path / "source", version="2.0.0")
    package = tmp_path / "demo.piplug"
    digest = make_package(package, package_source)
    catalog = tmp_path / "catalog.json"
    catalog.write_text(json.dumps({
        "providerId": "test",
        "plugins": [{
            "id": "demo.plugin",
            "name": "Demo",
            "description": "A test plugin",
            "author": "Tests",
            "versions": [{
                "version": "1.0.0",
                "publishedAt": "2026-11-02T00:00:00Z",
                "url": package.as_uri(),
                "shasum": digest,
                "permissions": ["ui.view"],
            }, {
                "version": "2.0.0",
                "publishedAt": "2026-11-02T00:00:00Z",
                "url": package.as_uri(),
                "shasum": digest,
                "permissions": ["ui.view"],
            }],
        }],
    }))
    monkeypatch.setenv("PI_DESKTOP_PLUGIN_MARKET_URL", catalog.as_uri())
    store = PluginStore(tmp_path / "data")

    assert store.refresh_market()["providerId"] == "test"
    assert store.market_search("demo")["plugins"][0]["installable"] is True
    result = store.market_install({"id": "demo.plugin", "grantedPermissions": ["ui.view"]})
    assert result["result"]["plugin"]["source"] == "marketplace"
    assert store.market_detail("demo.plugin")["plugin"]["installed"] is True
