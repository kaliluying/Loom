import hashlib
import http.server
import json
import os
import threading
import zipfile
from concurrent.futures import ThreadPoolExecutor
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


def test_overlapping_market_update_checks_preserve_the_registry(tmp_path, monkeypatch):
    store = PluginStore(tmp_path / "data")
    store.install_from_path(str(write_plugin(tmp_path / "source")), granted_permissions=["ui.view"])
    monkeypatch.setattr(store, "_catalog", lambda **kwargs: {"plugins": []})
    checks_started = threading.Barrier(2, timeout=5)
    shared_temp_written = threading.Barrier(2, timeout=5)
    replace = os.replace

    def replace_after_both_writes(source, target):
        # Force the legacy shared path to be overwritten before either rename.
        if Path(source).name == "registry.json.tmp":
            shared_temp_written.wait()
        return replace(source, target)

    def check_updates():
        checks_started.wait()
        return store.check_updates(False)

    monkeypatch.setattr("pi_host.plugins.os.replace", replace_after_both_writes)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(check_updates)
        second = pool.submit(check_updates)
        for check in (first, second):
            assert [plugin["id"] for plugin in check.result(timeout=10)["plugins"]] == ["demo.plugin"]
    assert [plugin["id"] for plugin in json.loads(store.registry_path.read_text())] == ["demo.plugin"]


def test_manual_update_check_preserves_fresh_metadata_during_silent_check(tmp_path, monkeypatch):
    store = PluginStore(tmp_path / "data")
    store.install_from_path(str(write_plugin(tmp_path / "source")), granted_permissions=["ui.view"])
    store.catalog_path.write_text(json.dumps({"plugins": [{"id": "demo.plugin", "versions": []}]}))
    fresh = {"plugins": [{"id": "demo.plugin", "versions": [{"version": "2.0.0", "permissions": []}]}]}
    fetching = threading.Event()
    allow_fetch = threading.Event()
    write_text = Path.write_text

    def fetch(_url):
        fetching.set()
        assert allow_fetch.wait(5)
        return 200, json.dumps(fresh).encode()

    def expose_partial_catalog(path, data, *args, **kwargs):
        if path == store.catalog_path:
            with path.open("w") as handle:
                handle.write("{")
                handle.flush()
                store.check_updates(False)
        return write_text(path, data, *args, **kwargs)

    monkeypatch.setattr(store, "_request", fetch)
    monkeypatch.setattr(Path, "write_text", expose_partial_catalog)
    with ThreadPoolExecutor(max_workers=2) as pool:
        explicit = pool.submit(store.check_updates, True)
        try:
            assert fetching.wait(5)
            silent = pool.submit(store.check_updates, False)
            assert silent.result(timeout=5)["updates"] == []
        finally:
            allow_fetch.set()
        assert explicit.result(timeout=5)["updates"][0]["version"] == "2.0.0"

    assert store.check_updates(False)["updates"][0]["version"] == "2.0.0"
    assert json.loads(store.registry_path.read_text())[0]["updateAvailable"]["version"] == "2.0.0"


def test_delayed_market_refresh_keeps_the_newer_catalog(tmp_path, monkeypatch):
    store = PluginStore(tmp_path / "data")
    store.install_from_path(str(write_plugin(tmp_path / "source")), granted_permissions=["ui.view"])
    fetching = threading.Event()
    release = threading.Event()

    def fetch(_url):
        if not fetching.is_set():
            fetching.set()
            assert release.wait(5)
            versions = []
        else:
            versions = [{"version": "2.0.0", "permissions": []}]
        return 200, json.dumps({"plugins": [{"id": "demo.plugin", "versions": versions}]}).encode()

    monkeypatch.setattr(store, "_request", fetch)
    with ThreadPoolExecutor(max_workers=2) as pool:
        delayed = pool.submit(store.refresh_market)
        try:
            assert fetching.wait(5)
            assert store.check_updates(True)["updates"][0]["version"] == "2.0.0"
        finally:
            release.set()
        delayed.result(timeout=5)

    assert store.check_updates(False)["updates"][0]["version"] == "2.0.0"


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
    monkeypatch.setenv("LOOM_PLUGIN_MARKET_URL", catalog.as_uri())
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
    monkeypatch.setenv("LOOM_PLUGIN_MARKET_URL", catalog.as_uri())
    store = PluginStore(tmp_path / "data")

    store.refresh_market()
    assert store.market_search()["plugins"][0]["installable"] is False
    with pytest.raises(PluginStoreError, match="PLUGIN_MARKET_UNTRUSTED_HOST"):
        store.market_install({"id": "demo.plugin"})


def test_custom_catalog_cannot_self_assert_verified_trust(tmp_path, monkeypatch):
    monkeypatch.setenv("LOOM_PLUGIN_MARKET_URL", "https://catalog.example/catalog.json")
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
        monkeypatch.setenv("LOOM_PLUGIN_MARKET_URL", catalog.as_uri())
        store = PluginStore(tmp_path / "data")
        result = store.market_install({"id": "demo.plugin", "grantedPermissions": ["ui.view"]})
        assert result["result"]["plugin"]["id"] == "demo.plugin"
    finally:
        server.shutdown()
        thread.join(timeout=2)
        server.server_close()


def test_market_resolves_ordered_mirrors_and_persists_device_id(tmp_path, monkeypatch):
    source = write_plugin(tmp_path / "source")
    package = tmp_path / "demo.piplug"
    digest = make_package(package, source)
    payload = package.read_bytes()
    resolved = {}

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/catalog.json":
                body = json.dumps({"providerId": "official", "plugins": [{"id": "demo.plugin", "name": "Demo", "versions": [{"version": "1.0.0", "url": f"http://127.0.0.1:{self.server.server_port}/fallback.piplug", "shasum": digest, "sizeBytes": len(payload), "permissions": ["ui.view"]}]}]}).encode()
                self.send_response(200)
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/missing.piplug":
                self.send_response(503)
                self.end_headers()
                return
            if self.path == "/mirror.piplug":
                self.send_response(200)
                self.end_headers()
                self.wfile.write(payload)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self):
            assert self.path == "/api/v1/download/resolve"
            resolved.update(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            body = json.dumps({"downloads": [{"url": f"http://127.0.0.1:{self.server.server_port}/missing.piplug", "sha256": digest, "sizeBytes": len(payload)}, {"url": f"http://127.0.0.1:{self.server.server_port}/mirror.piplug", "sha256": digest, "sizeBytes": len(payload)}]}).encode()
            self.send_response(200)
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, _format, *_args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        monkeypatch.setenv("LOOM_PLUGIN_MARKET_URL", f"http://127.0.0.1:{server.server_port}/catalog.json")
        store = PluginStore(tmp_path / "data")
        result = store.market_install({"id": "demo.plugin", "grantedPermissions": ["ui.view"]})
        assert result["result"]["plugin"]["id"] == "demo.plugin"
        assert resolved["pluginId"] == "demo.plugin"
        assert len(resolved["deviceId"]) == 64
        assert store._device_id_value() == json.loads((tmp_path / "data" / "plugins" / "market" / "device.json").read_text())["deviceId"]
    finally:
        server.shutdown()
        thread.join(timeout=2)
        server.server_close()


def test_sync_builtins_respects_enabled_by_default_false_and_preserves_user_enable(tmp_path):
    builtin_dir = Path(__file__).resolve().parents[2] / "desktop" / "resources" / "plugins"
    store = PluginStore(tmp_path, builtin_dir=builtin_dir)
    store.sync_builtins()

    rows = {row["id"]: row for row in store.list()}
    for plugin_id in ("loom.agent-migration", "typesafe.jev-classifier", "local.roundtable"):
        assert plugin_id in rows
        row = rows[plugin_id]
        assert row["source"] == "builtin"
        assert row["bundled"] is True
        assert row["enabled"] is False
        assert row["status"] == "disabled"

    for plugin_id in ("pi.browser", "pi.file-manager"):
        assert rows[plugin_id]["enabled"] is True

    enabled = store.set_enabled("loom.agent-migration", True)
    assert enabled is not None
    assert enabled["plugin"]["enabled"] is True

    store.sync_builtins()
    refreshed = {row["id"]: row for row in store.list()}["loom.agent-migration"]
    assert refreshed["enabled"] is True
    assert refreshed["status"] == "ready"


def test_silent_check_updates_without_cached_catalog_returns_empty_without_network(tmp_path, monkeypatch):
    store = PluginStore(tmp_path / "data")
    store.install_from_path(str(write_plugin(tmp_path / "source")), granted_permissions=["ui.view"])

    def fail_if_called(*_args, **_kwargs):
        raise AssertionError("network request must not run when refresh_remote=False")

    monkeypatch.setattr(store, "_request", fail_if_called)

    result = store.check_updates(False)
    assert result["updates"] == []
    assert [plugin["id"] for plugin in result["plugins"]] == ["demo.plugin"]

    store.catalog_path.write_text("{bad")
    with pytest.raises(PluginStoreError, match="PLUGIN_MARKET_INVALID"):
        store.check_updates(False)


def test_market_search_fetches_catalog_once_when_cache_missing(tmp_path, monkeypatch):
    store = PluginStore(tmp_path / "data")
    calls = 0

    def fetch(_url):
        nonlocal calls
        calls += 1
        return 200, json.dumps({
            "plugins": [{
                "id": "demo.plugin",
                "name": "Demo Plugin",
                "description": "Sample marketplace entry",
                "versions": [{"version": "1.0.0", "permissions": []}],
            }],
        }).encode()

    monkeypatch.setattr(store, "_request", fetch)

    first = store.market_search("demo")
    assert calls == 1
    assert [plugin["id"] for plugin in first["plugins"]] == ["demo.plugin"]
    assert store.catalog_path.exists()

    second = store.market_search("demo")
    assert calls == 1
    assert [plugin["id"] for plugin in second["plugins"]] == ["demo.plugin"]
