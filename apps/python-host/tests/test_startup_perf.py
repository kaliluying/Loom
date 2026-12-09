from __future__ import annotations

import json
from pathlib import Path

from pi_host.plugins import PluginStore


def _make_builtin_plugin(root: Path, plugin_id: str, version: str = "1.0.0") -> None:
    plugin_dir = root / plugin_id
    plugin_dir.mkdir(parents=True, exist_ok=True)
    (plugin_dir / "main.js").write_text("export default {};\n", encoding="utf-8")
    (plugin_dir / "manifest.json").write_text(
        json.dumps(
            {
                "id": plugin_id,
                "name": plugin_id,
                "version": version,
                "main": "main.js",
                "enabledByDefault": True,
            }
        ),
        encoding="utf-8",
    )


def test_sync_builtins_batches_writes_and_skips_unchanged_reboots(
    tmp_path: Path, monkeypatch
) -> None:
    data_dir = tmp_path / "data"
    builtin_dir = tmp_path / "builtins"
    for idx in range(5):
        _make_builtin_plugin(builtin_dir, f"test.plugin.{idx}")

    writes = 0
    original_save = PluginStore._save

    def counted_save(self: PluginStore) -> None:
        nonlocal writes
        writes += 1
        original_save(self)

    monkeypatch.setattr(PluginStore, "_save", counted_save)

    # First boot: 5 new builtin plugins should trigger exactly 1 registry write, not 6.
    store1 = PluginStore(data_dir, builtin_dir)
    assert len(store1.list()) == 5
    assert writes == 1

    # Second boot with unchanged manifests: 0 registry writes.
    writes = 0
    store2 = PluginStore(data_dir, builtin_dir)
    assert len(store2.list()) == 5
    assert writes == 0

    # Upgrading one builtin plugin triggers exactly 1 write.
    _make_builtin_plugin(builtin_dir, "test.plugin.2", version="1.1.0")
    writes = 0
    store3 = PluginStore(data_dir, builtin_dir)
    assert any(row["id"] == "test.plugin.2" and row["version"] == "1.1.0" for row in store3.list())
    assert writes == 1
