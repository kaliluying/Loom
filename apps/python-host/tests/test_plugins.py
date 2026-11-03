import hashlib
import http.server
import json
import threading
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


def test_install_rejects_ids_that_share_an_install_directory(tmp_path):
    store = PluginStore(tmp_path / "data")
    store.install_from_path(str(write_plugin(tmp_path / "first", plugin_id="a:b")), granted_permissions=["ui.view"])

    with pytest.raises(PluginStoreError, match="PLUGIN_INVALID: plugin id collides"):
        store.install_from_path(str(write_plugin(tmp_path / "second", plugin_id="a_b")), granted_permissions=["ui.view"])

    assert [row["id"] for row in store.list()] == ["a:b"]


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


def test_market_package_rejects_untrusted_hosts(tmp_path, monkeypatch):
    package = tmp_path / "package.zip"
    package.write_bytes(b"not downloaded")
    catalog = tmp_path / "catalog.json"
    catalog.write_text(json.dumps({"plugins": [{
        "id": "demo.plugin", "name": "Demo", "versions": [{
            "version": "1.0.0", "url": "https://untrusted.example/package.zip",
            "shasum": "0" * 64,
        }],
    }]}))
    monkeypatch.setenv("PI_DESKTOP_PLUGIN_MARKET_URL", catalog.as_uri())
    store = PluginStore(tmp_path / "data")

    store.refresh_market()
    assert store.market_search()["plugins"][0]["installable"] is False
    with pytest.raises(PluginStoreError, match="PLUGIN_MARKET_UNTRUSTED_HOST"):
        store.market_install({"id": "demo.plugin"})


def test_custom_catalog_cannot_self_assert_verified_trust(tmp_path, monkeypatch):
    monkeypatch.setenv("PI_DESKTOP_PLUGIN_MARKET_URL", "https://catalog.example/catalog.json")
    store = PluginStore(tmp_path)
    summary = store._market_summary({
        "id": "demo.plugin", "name": "Demo", "verified": True,
        "versions": [{"version": "1.0.0", "url": "file:///tmp/demo.zip", "shasum": "0" * 64}],
    })
    assert summary["verified"] is False
    assert summary["trust"] == "community"


def test_market_package_follows_only_allowed_redirects(tmp_path, monkeypatch):
    source = write_plugin(tmp_path / "source")
    package = tmp_path / "demo.piplug"
    digest = make_package(package, source)
    payload = package.read_bytes()

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/package":
                self.send_response(302)
                self.send_header("Location", "/payload")
                self.end_headers()
                return
            self.send_response(200)
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, _format, *_args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        catalog = tmp_path / "catalog.json"
        catalog.write_text(json.dumps({"plugins": [{
            "id": "demo.plugin", "name": "Demo", "versions": [{
                "version": "1.0.0", "url": f"http://127.0.0.1:{server.server_port}/package",
                "shasum": digest,
            }],
        }]}))
        monkeypatch.setenv("PI_DESKTOP_PLUGIN_MARKET_URL", catalog.as_uri())
        store = PluginStore(tmp_path / "data")
        result = store.market_install({"id": "demo.plugin", "grantedPermissions": ["ui.view"]})
        assert result["result"]["plugin"]["id"] == "demo.plugin"
    finally:
        server.shutdown()
        thread.join(timeout=2)
        server.server_close()
