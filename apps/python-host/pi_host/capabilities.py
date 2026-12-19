# pyright: reportAttributeAccessIssue=none
"""Agents and skills as capability documents.

An agent or skill is a Markdown file with front matter plus a per-project
enabled flag, and the store lists, parses, and toggles them. That is a
document format, not turn persistence, so it lives here; HostStore mixes
the class in so the RPC entry points are unchanged.
"""

import hashlib
import json
import os
import re
import shutil
import stat
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

MAX_SKILL_BYTES = 128 * 1024
MAX_SUBAGENT_BYTES = 32 * 1024
MAX_CAPABILITY_DESCRIPTION_CHARS = 400
MAX_CAPABILITY_NAME_CHARS = 120
CAPABILITY_TOOLS = ("Read", "Glob", "Grep", "BrowserPreview", "Bash", "Edit", "Write")
THINKING_LEVELS = {"off", "minimal", "low", "medium", "high", "xhigh", "max", "omit"}


class CapabilityMixin:
    """Agent and skill documents of one Host store."""

    def _skill_records(self, level: str, project_path: str = "") -> list[dict[str, Any]]:
        root = _capability_root(level, project_path, "skills")
        records: list[dict[str, Any]] = []
        paths = sorted(root.glob("*.md")) if root.is_dir() else []
        if root.is_dir():
            paths.extend(sorted(path / "SKILL.md" for path in root.iterdir() if not path.is_symlink() and path.is_dir() and (path / "SKILL.md").is_file()))
        owner = _capability_path(project_path) if level == "project" else None
        for path in paths:
            try:
                raw = _read_capability_document(path, MAX_SKILL_BYTES)
            except OSError:
                continue
            if raw is None:
                continue
            front, body = _parse_capability_document(raw)
            if not body.strip():
                continue
            name = _clip(front.get("name") or (path.parent.name if path.name.lower() == "skill.md" else path.stem), MAX_CAPABILITY_NAME_CHARS)
            if not name:
                continue
            identifier = _capability_id(path.parent.name if path.name.lower() == "skill.md" else path.stem, path)
            updated = datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat()
            records.append({
                "id": identifier,
                "name": name,
                "level": level,
                "projectPath": owner,
                "description": _clip(front.get("description", ""), MAX_CAPABILITY_DESCRIPTION_CHARS) or None,
                "enabled": _capability_enabled("skills", level, identifier, project_path if level == "global" else owner),
                "scope": _capability_scope("skills", level, identifier, owner),
                "source": "imported",
                "path": str(path),
                "sizeBytes": len(raw.encode()),
                "createdAt": updated,
                "updatedAt": updated,
            })
        records.sort(key=lambda item: (item["name"].lower(), item["id"]))
        return records

    def _find_skill(self, identifier: str, level: str | None = None, project_path: str = "") -> dict[str, Any] | None:
        levels = [level] if level else (["project", "global"] if project_path else ["global"])
        for selected in levels:
            for record in self._skill_records(selected, project_path if selected == "project" else ""):
                if record["id"] == identifier:
                    return record
        return None

    @staticmethod
    def _skill_document(record: dict[str, Any], body: str) -> str:
        output = f"---\nname: {str(record['name']).replace(chr(10), ' ')}\n"
        if record.get("description"):
            output += f"description: {str(record['description']).replace(chr(10), ' ')}\n"
        return output + f"---\n\n{body.strip()}\n"

    def _skill_mutation(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        raw_skill = params.get("skill")
        payload: dict[str, Any] = raw_skill if isinstance(raw_skill, dict) else params
        if method == "skills.list":
            level = str(params.get("level") or "global")
            project = str(params.get("projectPath") or "")
            return {"skills": self._skill_records(level, project)}
        if method == "skills.active":
            project = str(params.get("projectPath") or "")
            global_records = self._skill_records("global", project)
            project_records = self._skill_records("project", project) if project else []
            merged = {record["name"].lower(): record for record in global_records}
            for record in project_records:
                merged[record["name"].lower()] = record
            return {"skills": sorted((item for item in merged.values() if _is_active_in_project(item, project)), key=lambda item: item["name"].lower())}
        if method == "skills.disabledBuiltins":
            values = _read_capability_state("skill-builtins")
            disabled = []
            for raw_key, enabled in values.items():
                if enabled:
                    continue
                try:
                    key = json.loads(raw_key)
                    if key.get("kind") == "skill-builtins" and key.get("level") == "global":
                        disabled.append(key["id"])
                except (TypeError, ValueError, json.JSONDecodeError):
                    continue
            return {"disabled": sorted(disabled)}
        if method == "skills.setBuiltinEnabled":
            identifier = str(params.get("id") or "").strip()
            if not identifier:
                raise ValueError("SKILL_INVALID: invalid builtin skill id")
            _set_capability_enabled("skill-builtins", "global", identifier, bool(params.get("enabled")), None)
            return {"id": identifier, "enabled": bool(params.get("enabled"))}
        if method == "skills.read":
            record = self._find_skill(str(params.get("id") or ""), params.get("level"), str(params.get("projectPath") or ""))
            if record is None:
                return {"skill": None, "body": None}
            raw = _read_capability_document(Path(record["path"]), MAX_SKILL_BYTES)
            if raw is None:
                return {"skill": None, "body": None}
            return {"skill": record, "body": _parse_capability_document(raw)[1]}
        if method == "skills.remove":
            record = self._find_skill(str(params.get("id") or ""), params.get("level"), str(params.get("projectPath") or ""))
            if record is None:
                return {"ok": False}
            path = Path(record["path"])
            if path.name.lower() == "skill.md" and path.parent.name != "skills":
                shutil.rmtree(path.parent)
            else:
                path.unlink(missing_ok=True)
            return {"ok": True}
        if method == "skills.setEnabled":
            record = self._find_skill(str(params.get("id") or ""), params.get("level"), str(params.get("projectPath") or ""))
            if record is None:
                return {"skill": None}
            requested_project = str(params.get("projectPath") or "")
            _set_capability_enabled("skills", record["level"], record["id"], bool(params.get("enabled")), requested_project if record["level"] == "global" else record.get("projectPath"))
            record["enabled"] = bool(params.get("enabled"))
            return {"skill": record}
        if method == "skills.setScope":
            record = self._find_skill(str(params.get("id") or ""), params.get("level"), str(params.get("projectPath") or ""))
            if record is None:
                return {"skill": None}
            scope = _validated_scope(params.get("scope"))
            _set_capability_scope("skills", record["level"], record["id"], scope, record.get("projectPath"))
            record["scope"] = scope
            return {"skill": record}
        if method == "skills.create":
            level = str(payload.get("level") or "global")
            project = str(payload.get("projectPath") or "")
            name = _clip(str(payload.get("name") or ""), MAX_CAPABILITY_NAME_CHARS)
            if not name:
                raise ValueError("SKILL_INVALID: name is required")
            identifier = str(payload.get("id") or _slug(name)).strip()
            if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", identifier):
                raise ValueError("SKILL_INVALID: invalid id")
            root = _capability_root(level, project, "skills")
            if any(item["id"] == identifier or item["name"].lower() == name.lower() for item in self._skill_records(level, project)):
                raise ValueError("SKILL_INVALID: a skill with this name already exists at this level")
            body = str(payload.get("body") or "Describe the steps the agent should follow when this skill applies.")
            record = {"name": name, "description": _clip(str(payload.get("description") or ""), MAX_CAPABILITY_DESCRIPTION_CHARS)}
            document = self._skill_document(record, body)
            if len(document.encode()) > MAX_SKILL_BYTES:
                raise ValueError("SKILL_INVALID: document exceeds size limit")
            root.mkdir(parents=True, exist_ok=True)
            path = root / identifier / "SKILL.md" if str(payload.get("shape") or "") in {"dir", "directory"} else root / f"{identifier}.md"
            path.parent.mkdir(parents=True, exist_ok=True)
            _write_capability_document(root, path, document)
            if "scope" in payload:
                _set_capability_scope("skills", level, identifier, _validated_scope(payload.get("scope")), project or None)
            if payload.get("enabled") is False:
                _set_capability_enabled("skills", level, identifier, False, project or None)
            created = self._find_skill(identifier, level, project)
            if created is None:
                raise ValueError("SKILL_INVALID: created skill was not found")
            return {"skill": created}
        if method == "skills.import":
            mode = str(payload.get("mode") or "copy")
            if mode != "copy":
                raise ValueError("SKILL_INVALID: import mode must be copy; symbolic links are not supported")
            source = Path(str(params.get("path") or "")).expanduser()
            if source.is_symlink():
                raise ValueError("SKILL_INVALID: import source must not be a symbolic link")
            if not source.is_file() and not source.is_dir():
                raise ValueError("SKILL_INVALID: import source does not exist")
            level = str(payload.get("level") or "global")
            project = str(payload.get("projectPath") or "")
            source_file = source / "SKILL.md" if source.is_dir() else source
            raw = source_file.read_text()
            front, body = _parse_capability_document(raw)
            if front.get("name"):
                imported_name = front["name"]
            elif source.is_dir():
                imported_name = source.name
            else:
                imported_name = source.stem
            name = _clip(str(imported_name), MAX_CAPABILITY_NAME_CHARS)
            identifier = str(payload.get("id") or _capability_id(name, source_file))
            if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", identifier):
                raise ValueError("SKILL_INVALID: invalid id")
            root = _capability_root(level, project, "skills")
            root.mkdir(parents=True, exist_ok=True)
            target = root / identifier if source.is_dir() else root / f"{identifier}.md"
            if target.exists():
                raise ValueError("SKILL_INVALID: destination already exists")
            try:
                if source.is_dir():
                    entries = 0
                    total_bytes = 0
                    for current, directories, files in os.walk(source, followlinks=False):
                        for name in directories + files:
                            item = Path(current) / name
                            info = item.lstat()
                            entries += 1
                            if entries > 4096 or len(item.relative_to(source).parts) > 32:
                                raise ValueError("SKILL_INVALID: import contains too many entries or levels")
                            if stat.S_ISLNK(info.st_mode) or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                                raise ValueError("SKILL_INVALID: import source contains an unsafe file")
                            if stat.S_ISREG(info.st_mode):
                                total_bytes += info.st_size
                                if info.st_size > 16 * 1024 * 1024 or total_bytes > 50 * 1024 * 1024:
                                    raise ValueError("SKILL_INVALID: import exceeds size limit")
                    shutil.copytree(source, target, symlinks=True)
                else:
                    shutil.copy2(source, target)
                imported = self._find_skill(identifier, level, project)
                if imported is None:
                    raise ValueError("SKILL_INVALID: imported skill was not found")
                if payload.get("enabled") is False:
                    _set_capability_enabled("skills", level, imported["id"], False, project or None)
                    imported["enabled"] = False
            except Exception:
                if target.is_dir():
                    shutil.rmtree(target, ignore_errors=True)
                else:
                    target.unlink(missing_ok=True)
                raise
            return {"skill": imported}
        if method == "skills.update":
            identifier = str(params.get("id") or payload.get("id") or "")
            record = self._find_skill(identifier, payload.get("level"), str(payload.get("projectPath") or ""))
            if record is None:
                return {"skill": None}
            raw = _read_capability_document(Path(record["path"]), MAX_SKILL_BYTES)
            if raw is None:
                return {"skill": None}
            _, old_body = _parse_capability_document(raw)
            if "body" in payload:
                old_body = str(payload.get("body") or "")
            if not old_body.strip():
                raise ValueError("SKILL_INVALID: document is empty")
            next_record = {**record, "name": _clip(str(payload.get("name") or record["name"]), MAX_CAPABILITY_NAME_CHARS), "description": _clip(str(payload.get("description") if payload.get("description") is not None else record.get("description") or ""), MAX_CAPABILITY_DESCRIPTION_CHARS)}
            document = self._skill_document(next_record, old_body)
            if len(document.encode()) > MAX_SKILL_BYTES:
                raise ValueError("SKILL_INVALID: document exceeds size limit")
            root = _capability_root(record["level"], str(record.get("projectPath") or ""), "skills")
            _write_capability_document(root, Path(record["path"]), document)
            if "scope" in payload:
                _set_capability_scope("skills", record["level"], record["id"], _validated_scope(payload.get("scope")), record.get("projectPath"))
            if "enabled" in payload:
                _set_capability_enabled("skills", record["level"], record["id"], bool(payload["enabled"]), record.get("projectPath"))
            return {"skill": self._find_skill(identifier, record["level"], str(record.get("projectPath") or ""))}
        if method == "skills.transfer":
            identifier = str(params.get("id") or "")
            source = params.get("from") or {}
            target = params.get("to") or {}
            record = self._find_skill(identifier, source.get("level"), str(source.get("projectPath") or ""))
            if record is None:
                raise ValueError("SKILL_INVALID: unknown skill")
            destination_root = _capability_root(str(target.get("level") or "global"), str(target.get("projectPath") or ""), "skills")
            destination_root.mkdir(parents=True, exist_ok=True)
            old = Path(record["path"])
            source = old.parent if old.name.lower() == "skill.md" and old.parent.name != "skills" else old
            directory_skill = source != old
            destination_records = self._skill_records(str(target.get("level") or "global"), str(target.get("projectPath") or ""))
            name = record["name"]
            new_identifier = identifier
            suffix = 1
            while any(item["id"] == new_identifier or item["name"].casefold() == name.casefold() for item in destination_records):
                suffix += 1
                name = f"{record['name']} ({suffix})"
                new_identifier = _slug(name)
            destination = destination_root / (new_identifier if directory_skill else f"{new_identifier}.md")
            if destination.exists():
                raise ValueError("SKILL_INVALID: destination already exists")
            raw = _read_capability_document(old, MAX_SKILL_BYTES)
            if raw is None:
                raise ValueError("SKILL_INVALID: source document is not readable")
            renamed = raw
            if name != record["name"]:
                front, _ = _parse_capability_document(raw)
                if front.get("name"):
                    renamed = re.sub(r"(?im)^name\s*:\s*.*$", f"name: {name}", raw, count=1)
                elif raw.startswith("---\n"):
                    renamed = raw.replace("---\n", f"---\nname: {name}\n", 1)
                else:
                    raise ValueError("SKILL_INVALID: source document has invalid front matter")
            shutil.move(str(source), destination)
            if renamed != raw:
                target_document = destination / "SKILL.md" if directory_skill else destination
                try:
                    _write_capability_document(destination_root, target_document, renamed)
                except Exception:
                    shutil.move(str(destination), source)
                    raise
            moved = self._find_skill(new_identifier, target.get("level"), str(target.get("projectPath") or ""))
            return {"skill": moved}
        raise NotImplementedError(f"skills RPC is not implemented: {method}")

    def _agent_mutation(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        raw_subagent = params.get("subagent")
        payload: dict[str, Any] = raw_subagent if isinstance(raw_subagent, dict) else params
        if method in {"agents.list", "agents.active"}:
            records = self._subagent_records()
            if method == "agents.active":
                project = str(params.get("projectPath") or "")
                records = [record for record in records if _is_active_in_project(record, project)]
            return {"subagents": records}
        if method == "agents.disabledBuiltins":
            values = _read_capability_state("subagent-builtins")
            disabled = []
            for raw_key, enabled in values.items():
                if not enabled:
                    try:
                        key = json.loads(raw_key)
                        if key.get("kind") == "subagent-builtins":
                            disabled.append(key["id"])
                    except (TypeError, ValueError, json.JSONDecodeError):
                        pass
            return {"disabled": sorted(disabled)}
        if method == "agents.setBuiltinEnabled":
            identifier = _slug(str(params.get("id") or ""), 40)
            if not identifier:
                raise ValueError("SUBAGENT_INVALID: a builtin handle is required")
            _set_capability_enabled("subagent-builtins", "global", identifier, bool(params.get("enabled")), None)
            return {"id": identifier, "enabled": bool(params.get("enabled"))}
        identifier = _slug(str(params.get("id") or payload.get("id") or payload.get("name") or ""), 40)
        record = next((item for item in self._subagent_records() if item["id"] == identifier), None)
        if method == "agents.read":
            if not record:
                return {"subagent": None, "body": None}
            raw = _read_capability_document(Path(record["path"]), MAX_SUBAGENT_BYTES)
            if raw is None:
                return {"subagent": None, "body": None}
            return {"subagent": record, "body": _parse_capability_document(raw)[1]}
        if method == "agents.remove":
            if not record:
                return {"ok": False}
            Path(record["path"]).unlink(missing_ok=True)
            return {"ok": True}
        if method == "agents.setEnabled":
            if not record:
                return {"subagent": None}
            _set_capability_enabled("subagents", "global", identifier, bool(params.get("enabled")), None)
            record["enabled"] = bool(params.get("enabled"))
            return {"subagent": record}
        if method == "agents.setScope":
            if record is None:
                return {"subagent": None}
            scope = _validated_scope(params.get("scope"))
            _set_capability_scope("subagents", "global", record["id"], scope, None)
            record["scope"] = scope
            return {"subagent": record}
        if method in {"agents.create", "agents.update"}:
            if method == "agents.create" and record:
                raise ValueError("SUBAGENT_INVALID: a subagent with this name already exists")
            if method == "agents.update" and not record:
                return {"subagent": None}
            name = identifier
            description = _clip(str(payload.get("description") or (record or {}).get("description") or ""), MAX_CAPABILITY_DESCRIPTION_CHARS)
            if not name or not description:
                raise ValueError("SUBAGENT_INVALID: name and description are required")
            tools = payload.get("tools") if "tools" in payload else (record or {}).get("tools")
            tools = _capability_list_value(tools) if isinstance(tools, str) else list(tools or ["Read", "Glob", "Grep"])
            tools = [tool if str(tool).lower() == "inherit" else next((known for known in CAPABILITY_TOOLS if known.lower() == str(tool).lower()), "") for tool in tools]
            tools = list(dict.fromkeys(tool for tool in tools if tool))
            if not tools:
                raise ValueError("SUBAGENT_INVALID: grant at least one known tool")
            existing_document = _read_capability_document(Path(record["path"]), MAX_SUBAGENT_BYTES) if record else None
            body = str(payload.get("body") or (_parse_capability_document(existing_document)[1] if existing_document else "Do the work the task names and report only what the parent needs."))
            front = {"name": name, "description": description, "tools": "inherit" if tools == ["inherit"] else "[" + ", ".join(tools) + "]"}
            model = payload.get("model", (record or {}).get("model"))
            if model:
                front["model"] = str(model)
            fallback_models = payload.get("fallbackModels", (record or {}).get("fallbackModels"))
            if isinstance(fallback_models, str):
                fallback_models = _capability_list_value(fallback_models)
            if fallback_models:
                front["fallbackModels"] = "[" + ", ".join(str(value) for value in fallback_models) + "]"
            if payload.get("thinkingLevel", (record or {}).get("thinkingLevel")):
                level = str(payload.get("thinkingLevel", (record or {}).get("thinkingLevel"))).lower()
                if level not in THINKING_LEVELS:
                    raise ValueError("SUBAGENT_INVALID: invalid thinking level")
                front["thinkingLevel"] = level
            max_tokens = payload.get("maxTokens", (record or {}).get("maxTokens"))
            if max_tokens:
                front["maxTokens"] = str(min(int(max_tokens), 200000))
            document = "---\n" + "".join(f"{key}: {value}\n" for key, value in front.items()) + f"---\n\n{body.strip()}\n"
            if len(document.encode()) > MAX_SUBAGENT_BYTES:
                raise ValueError("SUBAGENT_INVALID: document exceeds size limit")
            root = _capability_root("global", "", "subagents")
            root.mkdir(parents=True, exist_ok=True)
            path = root / f"{name}.md"
            _write_capability_document(root, path, document)
            if record and record["id"] != name:
                Path(record["path"]).unlink(missing_ok=True)
            if "scope" in payload:
                _set_capability_scope("subagents", "global", name, _validated_scope(payload.get("scope")), None)
            if payload.get("enabled") is False:
                _set_capability_enabled("subagents", "global", name, False, None)
            created = next((item for item in self._subagent_records() if item["id"] == name), None)
            return {"subagent": created}
        raise NotImplementedError(f"agents RPC is not implemented: {method}")

def _capability_path(value: str) -> str:
    return os.path.abspath(os.path.expanduser(value.strip())).rstrip("/\\") or os.path.sep


def _read_capability_document(path: Path, max_bytes: int) -> str | None:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > max_bytes:
            return None
        raw = source.read(max_bytes + 1)
    if len(raw) > max_bytes:
        return None
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return None


def _write_capability_document(root: Path, path: Path, document: str) -> None:
    try:
        relative = path.relative_to(root)
        canonical_root = root.resolve(strict=True)
        canonical_parent = path.parent.resolve(strict=True)
        if not canonical_parent.is_relative_to(canonical_root):
            raise ValueError("CAPABILITY_INVALID: document path escapes its scope")
        parent = root
        for part in relative.parts[:-1]:
            parent /= part
            if parent.is_symlink():
                raise ValueError("CAPABILITY_INVALID: document path contains a symbolic link")
    except (OSError, ValueError) as error:
        raise ValueError("CAPABILITY_INVALID: document path escapes its scope") from error
    temporary = path.with_name(f".tmp-{os.getpid()}-{os.urandom(8).hex()}")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            output.write(document)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def _capability_root(level: str, project_path: str, leaf: str) -> Path:
    if level == "global":
        configured = os.environ.get("LOOM_AGENTS_DIR", "").strip()
        return (Path(configured).expanduser() if configured else Path.home() / ".agents") / leaf
    if level != "project" or not project_path.strip():
        raise ValueError("CAPABILITY_INVALID: projectPath is required for project capabilities")
    project_root = Path(_capability_path(project_path))
    if not project_root.is_dir():
        raise ValueError("CAPABILITY_INVALID: projectPath must be an existing directory")
    canonical_root = project_root.resolve(strict=True)
    for directory in (canonical_root / ".agents", canonical_root / ".agents" / leaf):
        if directory.is_symlink():
            raise ValueError("CAPABILITY_INVALID: project capability directory escapes its project root")
        if not directory.exists():
            break
        try:
            if not directory.is_dir() or not directory.resolve(strict=True).is_relative_to(canonical_root):
                raise ValueError("CAPABILITY_INVALID: project capability directory escapes its project root")
        except FileNotFoundError:
            break
    return project_root / ".agents" / leaf


def _capability_state_path(kind: str) -> Path:
    configured = os.environ.get("LOOM_AGENTS_DIR", "").strip()
    root = Path(configured).expanduser() if configured else Path.home() / ".agents"
    return root.parent / "agent-capabilities" / f"{kind}.json"


def _capability_key(kind: str, level: str, identifier: str, project_path: str | None = None) -> str:
    return json.dumps(
        {"kind": kind, "level": level, "id": identifier, "project_path": project_path},
        sort_keys=True,
        separators=(",", ":"),
    )


def _read_capability_state(kind: str) -> dict[str, bool]:
    try:
        raw = json.loads(_capability_state_path(kind).read_text())
        values = raw.get("values", {}) if isinstance(raw, dict) else {}
        return {key: value is True for key, value in values.items() if isinstance(key, str) and isinstance(value, bool)}
    except (OSError, TypeError, ValueError, json.JSONDecodeError):
        return {}


def _read_capability_scopes(kind: str) -> dict[str, dict[str, Any]]:
    try:
        raw = json.loads(_capability_state_path(kind).read_text())
        scopes = raw.get("scopes", {}) if isinstance(raw, dict) else {}
        return {key: value for key, value in scopes.items() if isinstance(key, str) and isinstance(value, dict)}
    except (OSError, TypeError, ValueError, json.JSONDecodeError):
        return {}


def _write_capability_state(kind: str, values: dict[str, bool], scopes: dict[str, dict[str, Any]] | None = None) -> None:
    path = _capability_state_path(kind)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(".json.tmp")
    temp.write_text(json.dumps({"values": values, "scopes": scopes if scopes is not None else _read_capability_scopes(kind)}, sort_keys=True, separators=(",", ":")))
    os.replace(temp, path)


def _capability_enabled(kind: str, level: str, identifier: str, project_path: str | None = None) -> bool:
    values = _read_capability_state(kind)
    if level == "global" and project_path:
        override = values.get(_capability_key(kind, level, identifier, _capability_path(project_path)))
        if override is not None:
            return override
    return values.get(_capability_key(kind, level, identifier, None if level == "global" else project_path), True)


def _set_capability_enabled(kind: str, level: str, identifier: str, enabled: bool, project_path: str | None = None) -> None:
    values = _read_capability_state(kind)
    owner = _capability_path(project_path) if project_path else None
    key = _capability_key(kind, level, identifier, owner if level == "project" else owner)
    if enabled:
        values.pop(key, None)
    else:
        values[key] = False
    _write_capability_state(kind, values)


def _normalize_scope_path(value: str) -> str:
    normalized = _capability_path(value).replace("\\", "/") if value.strip() else ""
    while len(normalized) > 1 and normalized.endswith("/"):
        normalized = normalized[:-1]
    return normalized


def _validated_scope(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict) or value.get("mode") not in {"global", "projects"} or not isinstance(value.get("projects", []), list):
        raise ValueError("CAPABILITY_INVALID: invalid scope")
    projects: list[str] = []
    seen: set[str] = set()
    for item in value.get("projects", []):
        if not isinstance(item, str):
            raise ValueError("CAPABILITY_INVALID: invalid scope project")
        path = _normalize_scope_path(item)
        if path and path.casefold() not in seen:
            seen.add(path.casefold())
            projects.append(path)
    return {"mode": value["mode"], "projects": projects}


def _capability_scope(kind: str, level: str, identifier: str, project_path: str | None) -> dict[str, Any]:
    key = _capability_key(kind, level, identifier, project_path)
    stored = _read_capability_scopes(kind).get(key)
    if isinstance(stored, dict):
        try:
            return _validated_scope(stored)
        except ValueError:
            pass
    return {"mode": "global", "projects": []} if level == "global" else {"mode": "projects", "projects": [_normalize_scope_path(project_path or "")]}


def _set_capability_scope(kind: str, level: str, identifier: str, scope: dict[str, Any], project_path: str | None) -> None:
    scopes = _read_capability_scopes(kind)
    scopes[_capability_key(kind, level, identifier, project_path)] = scope
    _write_capability_state(kind, _read_capability_state(kind), scopes)


def _is_active_in_project(item: dict[str, Any], project_path: str) -> bool:
    if not item.get("enabled"):
        return False
    scope = _validated_scope(item.get("scope"))
    if scope["mode"] == "global":
        return True
    target = _normalize_scope_path(project_path)
    if not target:
        return False
    target_key = target.casefold()
    for entry in scope["projects"]:
        scoped = _normalize_scope_path(entry)
        scoped_key = scoped.casefold()
        if target_key == scoped_key or target_key.startswith(scoped_key + "/"):
            return True
    return False


def _parse_capability_document(raw: str) -> tuple[dict[str, str], str]:
    text = raw.removeprefix("\ufeff")
    lines = text.splitlines(keepends=True)
    if not lines or lines[0].strip() != "---":
        return {}, text
    end = next((index for index, line in enumerate(lines[1:], 1) if line.strip() == "---"), None)
    if end is None:
        return {}, text
    front: dict[str, str] = {}
    for line in lines[1:end]:
        if not line or line[0].isspace() or ":" not in line:
            continue
        key, value = line.split(":", 1)
        front[key.strip().lower()] = value.strip()
    return front, "".join(lines[end + 1:])


def _capability_list_value(value: str | None) -> list[str]:
    if not value:
        return []
    value = value.strip()
    if value.lower() == "inherit":
        return ["inherit"]
    if value.startswith("[") and value.endswith("]"):
        value = value[1:-1]
    return [item.strip().strip("\"'") for item in value.split(",") if item.strip().strip("\"'")]


def _slug(value: str, limit: int = 64) -> str:
    result = ""
    dash = False
    for char in value.strip().lower():
        if char.isascii() and char.isalnum():
            result += char
            dash = False
        elif result and not dash:
            result += "-"
            dash = True
    return result.rstrip("-")[:limit].rstrip("-")


def _capability_id(name: str, path: Path) -> str:
    value = _slug(name)
    if value:
        return value
    fallback = path.parent.name if path.name.lower() == "skill.md" else path.stem
    value = _slug(fallback)
    if value and value != "skill":
        return value
    return f"skill-{hashlib.sha256(name.encode()).hexdigest()[:12]}"


def _clip(value: str, limit: int) -> str:
    return value.strip()[:limit]
