from pathlib import Path

import pytest

from pi_host.store import HostStore


def test_builtin_toggle_rejects_corrupt_capability_state(tmp_path: Path, monkeypatch):
    agents_root = tmp_path / "agents"
    monkeypatch.setenv("LOOM_AGENTS_DIR", str(agents_root))
    state = agents_root.parent / "agent-capabilities" / "skill-builtins.json"
    state.parent.mkdir(parents=True)
    state.write_text("not-json")
    store = HostStore(tmp_path / "host.sqlite")
    with pytest.raises(ValueError, match="corrupt"):
        store._desktop_rpc("skills.setBuiltinEnabled", {"id": "release-notes", "enabled": False})
    assert state.read_text() == "not-json"


def test_python_host_owns_skill_lifecycle_at_global_and_project_scopes(tmp_path: Path, monkeypatch):
    agents_root = tmp_path / "agents"
    project = tmp_path / "project"
    project.mkdir()
    monkeypatch.setenv("LOOM_AGENTS_DIR", str(agents_root))
    store = HostStore(tmp_path / "host.sqlite")
    try:
        global_skill = store._desktop_rpc("skills.create", {
            "skill": {"name": "Release Notes", "description": "Write release notes", "body": "Use the changelog."},
        })["skill"]
        assert global_skill["id"] == "release-notes"
        assert Path(global_skill["path"]).read_text().endswith("Use the changelog.\n")

        project_skill = store._desktop_rpc("skills.create", {
            "skill": {
                "name": "Project Checks", "level": "project", "projectPath": str(project),
                "shape": "dir", "body": "Run the project checks.",
            },
        })["skill"]
        assert Path(project_skill["path"]).parent.name == "project-checks"
        assert [item["id"] for item in store._desktop_rpc("skills.list", {
            "level": "project", "projectPath": str(project),
        })["skills"]] == ["project-checks"]

        disabled = store._desktop_rpc("skills.setEnabled", {
            "id": "release-notes", "enabled": False,
        })["skill"]
        assert disabled["enabled"] is False
        assert [item["id"] for item in store._desktop_rpc("skills.active", {
            "projectPath": str(project),
        })["skills"]] == ["project-checks"]

        imported_source = tmp_path / "imported.md"
        imported_source.write_text("---\nname: Imported\n---\n\nImported body.\n")
        imported = store._desktop_rpc("skills.import", {"path": str(imported_source)})["skill"]
        assert imported["source"] == "imported"
        assert store._desktop_rpc("skills.read", {"id": imported["id"]})["body"].strip() == "Imported body."

        store._desktop_rpc("skills.remove", {"id": imported["id"]})
        assert store._desktop_rpc("skills.read", {"id": imported["id"]})["skill"] is None
    finally:
        store.close()


def test_python_host_owns_subagent_lifecycle_and_preserves_fallbacks(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("LOOM_AGENTS_DIR", str(tmp_path / "agents"))
    store = HostStore(tmp_path / "host.sqlite")
    try:
        created = store._desktop_rpc("agents.create", {
            "subagent": {
                "name": "Reviewer", "description": "Review the requested change.",
                "tools": ["Read", "Grep"], "model": "provider/model",
                "fallbackModels": ["backup/model"], "thinkingLevel": "medium",
            },
        })["subagent"]
        assert created["id"] == "reviewer"
        assert created["fallbackModels"] == ["backup/model"]
        assert store._desktop_rpc("agents.read", {"id": "reviewer"})["body"].strip()

        updated = store._desktop_rpc("agents.update", {
            "id": "reviewer", "subagent": {"fallbackModels": "[backup/two, backup/three]"},
        })["subagent"]
        assert updated["fallbackModels"] == ["backup/two", "backup/three"]

        disabled = store._desktop_rpc("agents.setEnabled", {"id": "reviewer", "enabled": False})["subagent"]
        assert disabled["enabled"] is False
        assert store._desktop_rpc("agents.active", {})["subagents"] == []

        store._desktop_rpc("agents.remove", {"id": "reviewer"})
        assert store._desktop_rpc("agents.read", {"id": "reviewer"})["subagent"] is None
    finally:
        store.close()


def test_mcp_transfer_moves_record_between_global_and_project_scopes(tmp_path: Path):
    project = tmp_path / "project"
    project.mkdir()
    store = HostStore(tmp_path / "host.sqlite")
    try:
        store.set_mcp_server({
            "id": "global-server", "label": "Global server", "transport": "stdio",
            "command": "python", "level": "global", "enabled": False,
        })

        moved = store._desktop_rpc("mcp.transfer", {
            "id": "global-server",
            "from": {"level": "global"},
            "to": {"level": "project", "projectPath": str(project)},
        })["server"]

        assert moved["level"] == "project"
        assert moved["project_path"] == str(project)
        assert moved["enabled"] is False
        assert store.get_mcp_server("global-server") is not None
        assert store.get_mcp_server("global-server")["level"] == "project"
    finally:
        store.close()


def test_mcp_transfer_renames_case_insensitive_destination_collisions(tmp_path: Path):
    project = tmp_path / "project"
    project.mkdir()
    store = HostStore(tmp_path / "host.sqlite")
    try:
        store.set_mcp_server({
            "id": "server", "label": "Service", "transport": "stdio",
            "command": "python", "level": "global",
        })
        store.set_mcp_server({
            "id": "SERVER", "label": "service", "transport": "stdio",
            "command": "python", "level": "project", "project_path": str(project),
        })

        moved = store._desktop_rpc("mcp.transfer", {
            "id": "server",
            "from": {"level": "global"},
            "to": {"level": "project", "projectPath": str(project)},
        })["server"]

        assert moved["id"] == "server-2"
        assert moved["label"] == "Service (2)"
        assert store.get_mcp_server("SERVER")["label"] == "service"
        assert store.get_mcp_server("server-2")["project_path"] == str(project)
    finally:
        store.close()
