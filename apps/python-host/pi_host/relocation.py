"""Offline path relocation for a verified desktop profile copy."""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import sys
import tempfile
from copy import deepcopy
from pathlib import Path
from typing import Any, Callable

PATH_KEYS = {
    "path", "ref", "filePath", "scratchReportPath", "workspacePath",
    "projectPath", "primaryPath", "cwd", "scratchDir", "attachmentsDir",
    "sourcePath",
}
PATH_LIST_KEYS = {"detachedPaths", "openProjectPaths", "paths"}


class RelocationError(RuntimeError):
    pass


def _get_path(value: Any, path: list[str | int]) -> Any:
    for part in path:
        value = value[part]
    return value


def _set_path(value: Any, path: list[str | int], replacement: Any) -> None:
    if not path:
        raise RelocationError("invalid binary storage path")
    parent = _get_path(value, path[:-1])
    parent[path[-1]] = replacement


def _json_string_tokens(text: str) -> list[tuple[list[str | int], int, int, str]]:
    decoder = json.JSONDecoder()
    tokens: list[tuple[list[str | int], int, int, str]] = []

    def skip(position: int) -> int:
        while position < len(text) and text[position] in " \t\r\n":
            position += 1
        return position

    def value(position: int, path: list[str | int]) -> int:
        position = skip(position)
        if text[position] == '"':
            parsed, end = decoder.raw_decode(text, position)
            tokens.append((path, position, end, parsed))
            return end
        if text[position] == "{":
            position = skip(position + 1)
            if text[position] == "}":
                return position + 1
            while True:
                key, end = decoder.raw_decode(text, position)
                if not isinstance(key, str):
                    raise RelocationError("invalid binary storage mirror key")
                position = skip(end)
                if text[position] != ":":
                    raise RelocationError("invalid binary storage mirror object")
                position = value(position + 1, [*path, key])
                position = skip(position)
                if text[position] == "}":
                    return position + 1
                if text[position] != ",":
                    raise RelocationError("invalid binary storage mirror object")
                position = skip(position + 1)
        if text[position] == "[":
            position = skip(position + 1)
            index = 0
            if text[position] == "]":
                return position + 1
            while True:
                position = value(position, [*path, index])
                index += 1
                position = skip(position)
                if text[position] == "]":
                    return position + 1
                if text[position] != ",":
                    raise RelocationError("invalid binary storage mirror array")
                position = skip(position + 1)
        _, end = decoder.raw_decode(text, position)
        return end

    value(0, [])
    # Rust's JSON value lookup resolves duplicate object keys to the final
    # value. Rewrite only that occurrence so relocation preserves earlier raw
    # bytes from legacy binary-storage mirrors.
    last_token: dict[tuple[str | int, ...], int] = {}
    for index, (path, _start, _end, _token) in enumerate(tokens):
        last_token[tuple(path)] = index
    return [token for index, token in enumerate(tokens) if last_token[tuple(token[0])] == index]


def _rewrite_json_text(text: str, before: Any, after: Any) -> str:
    replacements: list[tuple[int, int, str]] = []
    for path, start, end, token in _json_string_tokens(text):
        try:
            old = _get_path(before, path)
            new = _get_path(after, path)
        except (KeyError, IndexError, TypeError):
            continue
        if old == token and isinstance(new, str) and new != old:
            replacements.append((start, end, json.dumps(new, ensure_ascii=False)))
    for start, end, replacement in reversed(replacements):
        text = text[:start] + replacement + text[end:]
    try:
        if json.loads(text) != after:
            raise RelocationError("relocated result mirror diverged from canonical data")
    except json.JSONDecodeError as error:
        raise RelocationError("invalid binary storage mirror JSON") from error
    return text


def _render_image_part(part: dict[str, Any], data: list[str]) -> str:
    try:
        value = data[part["image"]]
        result = ['"']
        cursor = 0
        for escape in part.get("escapes", []):
            at = escape["at"]
            raw = escape["raw"]
            if at < cursor or at >= len(value) or json.loads(f'"{raw}"') != value[at]:
                raise RelocationError("invalid binary storage image escape")
            result.extend((value[cursor:at], raw))
            cursor = at + 1
        result.extend((value[cursor:], '"'))
        return "".join(result)
    except (KeyError, IndexError, TypeError, json.JSONDecodeError) as error:
        raise RelocationError("invalid binary storage image part") from error


def _restore_binary_texts(envelope: dict[str, Any]) -> list[str]:
    data = envelope.get("data")
    texts = envelope.get("texts")
    if envelope.get("version") != 1 or not isinstance(data, list) or not isinstance(texts, list):
        raise RelocationError("invalid binary storage envelope")
    restored: list[str | None] = [None] * len(texts)
    visiting: set[int] = set()

    def restore(index: int) -> str:
        if not isinstance(index, int) or index < 0 or index >= len(texts):
            raise RelocationError("invalid binary storage text index")
        if restored[index] is not None:
            return restored[index]  # type: ignore[return-value]
        if index in visiting:
            raise RelocationError("binary storage text dependency cycle")
        text = texts[index]
        if not isinstance(text, dict) or not isinstance(text.get("parts"), list):
            raise RelocationError("invalid binary storage text")
        visiting.add(index)
        pieces: list[str] = []
        for part in text["parts"]:
            if isinstance(part, str):
                pieces.append(part)
            elif isinstance(part, dict) and "image" in part:
                pieces.append(_render_image_part(part, data))
            elif isinstance(part, dict) and "text" in part:
                pieces.append(json.dumps(restore(part["text"]), ensure_ascii=False))
            else:
                raise RelocationError("invalid binary storage text part")
        result = "".join(pieces)
        if not any(not isinstance(part, str) for part in text["parts"]):
            raise RelocationError("binary storage text has no references")
        visiting.remove(index)
        restored[index] = result
        return result

    return [restore(index) for index in range(len(texts))]


def _decode_binary(value: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
    decoded = deepcopy(value)
    envelope = decoded.pop("binaryStorage", None)
    if not isinstance(envelope, dict):
        raise RelocationError("invalid binary storage envelope")
    data = envelope.get("data")
    refs = envelope.get("refs")
    texts = envelope.get("texts")
    if not isinstance(data, list) or not isinstance(refs, list) or not isinstance(texts, list):
        raise RelocationError("invalid binary storage envelope")
    for ref in refs:
        if not isinstance(ref, dict) or not isinstance(ref.get("path"), list):
            raise RelocationError("invalid binary storage reference")
        try:
            _set_path(decoded, ref["path"], data[ref["image"]])
        except (KeyError, IndexError, TypeError):
            raise RelocationError("invalid binary storage reference")
    restored = _restore_binary_texts(envelope)
    for text, content in zip(texts, restored):
        if not isinstance(text, dict) or not isinstance(text.get("path"), list):
            raise RelocationError("invalid binary storage text path")
        try:
            _set_path(decoded, text["path"], content)
        except (KeyError, IndexError, TypeError):
            raise RelocationError("invalid binary storage text path")
    for text, content in zip(texts, restored):
        path = text["path"]
        if not path or path[-1] not in {"text", "content"}:
            raise RelocationError("invalid binary storage mirror path")
        parent = _get_path(decoded, path[:-1])
        parsed = json.loads(content)
        if not any(parent.get(key) == parsed for key in ("result", "toolResult")):
            raise RelocationError("invalid binary storage result mirror")
    return decoded, restored


def _rewrite_binary_parts(envelope: dict[str, Any], texts: list[str]) -> None:
    data = envelope["data"]
    for index, text in enumerate(envelope["texts"]):
        old_parts = text["parts"]
        tokens: list[str] = []
        for part in old_parts:
            if isinstance(part, str):
                continue
            if "image" in part:
                tokens.append(_render_image_part(part, data))
            else:
                tokens.append(json.dumps(texts[part["text"]], ensure_ascii=False))
        cursor = 0
        next_parts: list[Any] = []
        token_index = 0
        for part in old_parts:
            if isinstance(part, str):
                continue
            token = tokens[token_index]
            token_index += 1
            position = texts[index].find(token, cursor)
            if position < 0:
                raise RelocationError("relocated binary storage text cannot be encoded")
            next_parts.append(texts[index][cursor:position])
            next_parts.append(deepcopy(part))
            cursor = position + len(token)
        next_parts.append(texts[index][cursor:])
        text["parts"] = next_parts


def _relocate_binary(value: dict[str, Any], roots: "Roots") -> dict[str, Any]:
    decoded, original_texts = _decode_binary(value)
    relocated = deepcopy(decoded)
    roots.rewrite(relocated)
    envelope = deepcopy(value["binaryStorage"])
    text_paths = [text["path"] for text in envelope["texts"]]
    new_texts = list(original_texts)
    ordered = sorted(range(len(text_paths)), key=lambda index: -len(text_paths[index]))
    for index in ordered:
        path = text_paths[index]
        old_text = original_texts[index]
        parsed = json.loads(old_text)
        parent = _get_path(decoded, path[:-1])
        sibling_key = next((key for key in ("result", "toolResult") if parent.get(key) == parsed), None)
        if sibling_key is None:
            raise RelocationError("invalid binary storage result mirror")
        target = _get_path(relocated, [*path[:-1], sibling_key])
        new_texts[index] = _rewrite_json_text(old_text, parsed, target)
        _set_path(relocated, path, new_texts[index])
    encoded = deepcopy(value)
    roots.rewrite(encoded)
    for path, text in zip(text_paths, new_texts):
        _set_path(encoded, path, text)
    _rewrite_binary_parts(envelope, new_texts)
    for path in text_paths:
        _set_path(encoded, path, None)
    encoded["binaryStorage"] = envelope
    return encoded


class Roots:
    def __init__(self, source: Path, destination: Path) -> None:
        self.source = source
        self.canonical_source = source.resolve()
        self.project_source = self.canonical_source
        self.destination = destination

    def remap(self, value: str) -> str | None:
        path = Path(value)
        if not path.is_absolute() or ".." in path.parts:
            return None
        for root in (self.source, self.canonical_source, self.project_source):
            try:
                suffix = path.relative_to(root)
            except ValueError:
                continue
            return str(self.destination / suffix)
        return None

    def rewrite(self, value: Any) -> bool:
        changed = False
        if isinstance(value, list):
            for item in value:
                changed |= self.rewrite(item)
            return changed
        if not isinstance(value, dict):
            return False
        for key, item in list(value.items()):
            if key in PATH_KEYS and isinstance(item, str):
                next_value = self.remap(item)
                if next_value is not None:
                    value[key] = next_value
                    changed = True
            elif key in PATH_LIST_KEYS and isinstance(item, list):
                for index, path in enumerate(item):
                    if isinstance(path, str):
                        next_value = self.remap(path)
                        if next_value is not None:
                            item[index] = next_value
                            changed = True
            elif key not in {"text", "content", "summary", "command", "code", "prompt", "markdown", "instructions", "env", "inlinePath"}:
                changed |= self.rewrite(item)
        return changed

    def stored_record(self, value: Any) -> bool:
        """Rewrite a record while preserving Rust's binary storage contract."""
        if not isinstance(value, dict) or "binaryStorage" not in value:
            return self.rewrite(value)
        next_value = _relocate_binary(value, self)
        changed = next_value != value
        value.clear()
        value.update(next_value)
        return changed


def _replace_json(path: Path, roots: Roots, record: Callable[[Any], bool] | None = None) -> None:
    if not path.exists():
        return
    if path.is_symlink() or not path.is_file():
        raise RelocationError(f"relocation metadata is not a regular file: {path}")
    value = json.loads(path.read_text(encoding="utf-8"))
    if not (record or roots.rewrite)(value):
        return
    _replace_file(path, lambda temporary: temporary.write_text(
        json.dumps(value, separators=(",", ":"), ensure_ascii=False), encoding="utf-8"
    ))


def _rewrite_transcript(path: Path, roots: Roots) -> None:
    if not path.exists():
        return
    if path.is_symlink() or not path.is_file():
        raise RelocationError(f"relocation metadata is not a regular file: {path}")
    lines = path.read_bytes().splitlines(keepends=True)
    output: list[bytes] = []
    changed = False
    for line in lines:
        try:
            value = json.loads(line)
        except json.JSONDecodeError:
            if not line.endswith(b"\n"):
                output.append(line)
                break
            raise RelocationError(f"parse relocation transcript: {path}")
        if roots.stored_record(value):
            ending = b"\r\n" if line.endswith(b"\r\n") else b"\n"
            output.append(json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode() + ending)
            changed = True
        else:
            output.append(line)
    if changed:
        _replace_file(path, lambda temporary: temporary.write_bytes(b"".join(output)))


def _rewrite_queue(value: Any, roots: Roots) -> bool:
    if not isinstance(value, list):
        raise RelocationError("invalid relocation persistence queue")
    changed = False
    for entry in value:
        changed |= roots.stored_record(entry)
    return changed


def _replace_file(path: Path, write: Any) -> None:
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb", dir=path.parent, prefix=f".{path.name}.relocate-", delete=False
        ) as handle:
            temporary = Path(handle.name)
        write(temporary)
        shutil.copymode(path, temporary)
        with temporary.open("rb") as handle:
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _table_columns(connection: sqlite3.Connection, table: str) -> set[str]:
    return {row[1] for row in connection.execute(f"PRAGMA table_info({table})")}


def _rewrite_database_path_column(
    connection: sqlite3.Connection,
    tables: set[str],
    roots: Roots,
    table: str,
    column: str,
) -> None:
    if table not in tables or column not in _table_columns(connection, table):
        return
    rows = connection.execute(
        f"SELECT DISTINCT {column} FROM {table} WHERE {column} IS NOT NULL"
    ).fetchall()
    for (text,) in rows:
        if not isinstance(text, str):
            continue
        replacement = roots.remap(text)
        if replacement is not None:
            connection.execute(
                f"UPDATE {table} SET {column}=? WHERE {column}=?",
                (replacement, text),
            )


def _rewrite_database_json_column(
    connection: sqlite3.Connection,
    tables: set[str],
    roots: Roots,
    table: str,
    column: str,
) -> None:
    if table not in tables or column not in _table_columns(connection, table):
        return
    rows = connection.execute(
        f"SELECT rowid, {column} FROM {table} WHERE {column} IS NOT NULL"
    ).fetchall()
    for rowid, text in rows:
        try:
            value = json.loads(text)
        except (TypeError, json.JSONDecodeError) as error:
            raise RelocationError(f"invalid relocation JSON in {table}.{column}") from error
        changed = roots.rewrite(value)
        if isinstance(value, list):
            for index, item in enumerate(value):
                if not isinstance(item, str):
                    continue
                replacement = roots.remap(item)
                if replacement is not None:
                    value[index] = replacement
                    changed = True
        if changed:
            connection.execute(
                f"UPDATE {table} SET {column}=? WHERE rowid=?",
                (json.dumps(value, separators=(",", ":"), ensure_ascii=False), rowid),
            )


def _rewrite_database(path: Path, roots: Roots) -> None:
    if not path.exists():
        return
    if path.is_symlink() or not path.is_file():
        raise RelocationError(f"relocation metadata is not a regular file: {path}")
    for sidecar in (Path(f"{path}-wal"), Path(f"{path}-shm")):
        if sidecar.exists() and (sidecar.is_symlink() or not sidecar.is_file()):
            raise RelocationError(f"relocation metadata is not a regular file: {sidecar}")
    connection = sqlite3.connect(path)
    try:
        connection.execute("PRAGMA busy_timeout=5000")
        tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        for table, column in (
            ("projects", "path"), ("artifacts", "path"),
            ("sessions", "project_root"), ("capability_grants", "project_root"),
            ("project_groups", "primary_path"), ("project_group_roots", "path"),
            ("project_group_session_roots", "path"), ("workspace_snapshots", "path"),
            ("mcp_servers", "project_path"), ("worktrees", "path"),
            ("worktree_setup_commands", "project_path"),
        ):
            _rewrite_database_path_column(connection, tables, roots, table, column)
        for table, column in (
            ("turn_queue", "attachments_json"), ("scheduled_tasks", "config_json"),
            ("project_groups", "detached_paths_json"), ("project_group_settings", "memory_json"),
        ):
            _rewrite_database_json_column(connection, tables, roots, table, column)
        if "kv" in tables and {"ns", "key", "value_json"} <= _table_columns(connection, "kv"):
            rows = connection.execute("SELECT ns,key,value_json FROM kv WHERE ns IN ('app','ui','projectGroups','projectMemory','projectInstructions')").fetchall()
            for namespace, key, text in rows:
                next_key = roots.remap(key) if namespace in {"projectMemory", "projectInstructions"} else key
                if next_key is not None and next_key != key:
                    next_key = str(Path(next_key).resolve())
                value = json.loads(text)
                changed = False
                if namespace == "app" and key == "currentProjectId" and isinstance(value, str):
                    next_value = roots.remap(value)
                    if next_value is not None:
                        value = next_value
                        changed = True
                if namespace in {"app", "ui", "projectGroups"}:
                    changed |= roots.rewrite(value)
                if changed or next_key != key:
                    connection.execute("UPDATE kv SET key=?, value_json=? WHERE ns=? AND key=?", (next_key, json.dumps(value, separators=(",", ":"), ensure_ascii=False), namespace, key))
        connection.commit()
        connection.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    finally:
        connection.close()


def _rewrite_capability_state(path: Path, roots: Roots) -> None:
    if not path.exists():
        return
    if path.is_symlink() or not path.is_file():
        raise RelocationError(f"relocation metadata is not a regular file: {path}")
    value = json.loads(path.read_text(encoding="utf-8"))
    values = value.get("values") if isinstance(value, dict) else None
    if not isinstance(values, dict):
        raise RelocationError("invalid relocation capability metadata")
    rewritten: dict[str, Any] = {}
    changed = False
    for key, enabled in values.items():
        next_key = key
        try:
            identity = json.loads(key)
        except (TypeError, json.JSONDecodeError):
            identity = None
        if isinstance(identity, dict) and isinstance(identity.get("project_path"), str):
            project = roots.remap(identity["project_path"])
            if project is not None:
                identity["project_path"] = project
                next_key = json.dumps(identity, sort_keys=True, separators=(",", ":"))
                changed = True
        if next_key in rewritten:
            raise RelocationError("relocated capability identity conflicts with an existing identity")
        rewritten[next_key] = enabled
    if changed:
        value["values"] = rewritten
        _replace_file(path, lambda temporary: temporary.write_text(
            json.dumps(value, sort_keys=True, separators=(",", ":")), encoding="utf-8"
        ))


def _rewrite_plugin_registry(path: Path, roots: Roots) -> None:
    if not path.exists():
        return
    if path.is_symlink() or not path.is_file():
        raise RelocationError(f"relocation metadata is not a regular file: {path}")
    value = json.loads(path.read_text(encoding="utf-8"))
    changed = False
    if isinstance(value, list):
        for entry in value:
            if not isinstance(entry, dict) or entry.get("source") not in {"installed", "marketplace"}:
                continue
            if isinstance(entry.get("path"), str):
                next_path = roots.remap(entry["path"])
                if next_path is not None:
                    entry["path"] = next_path
                    changed = True
    if changed:
        _replace_file(path, lambda temporary: temporary.write_text(
            json.dumps(value, separators=(",", ":"), ensure_ascii=False), encoding="utf-8"
        ))


def relocate(source: Path, destination: Path) -> None:
    if not source.is_absolute() or not destination.is_absolute():
        raise RelocationError("relocation roots must be absolute")
    if not source.is_dir() or source.is_symlink() or not destination.is_dir() or destination.is_symlink():
        raise RelocationError("relocation roots must be regular directories")
    canonical_source = source.resolve()
    canonical_destination = destination.resolve()
    if canonical_source == canonical_destination or canonical_source in canonical_destination.parents or canonical_destination in canonical_source.parents:
        raise RelocationError("relocation roots must be disjoint")
    roots = Roots(source, destination)
    sessions = destination / "sessions"
    if sessions.is_dir() and not sessions.is_symlink():
        for path in sessions.iterdir():
            if path.suffix == ".jsonl":
                _rewrite_transcript(path, roots)
            elif path.name.endswith(".inflight.json"):
                _replace_json(path, roots, roots.stored_record)
    for name in ("session-message-outbox.json", "session-message-outbox.dead-letter.json"):
        _replace_json(destination / name, roots, lambda value: _rewrite_queue(value, roots))
    capabilities = destination / "agent-capabilities"
    if capabilities.is_dir():
        for name in ("mcp", "skills", "subagents", "subagent-builtins"):
            _rewrite_capability_state(capabilities / f"{name}.json", roots)
    _rewrite_plugin_registry(destination / "plugins" / "registry.json", roots)
    # New local profiles use Python Host's private database; keep the legacy
    # root database path for profiles that have not crossed the migration yet.
    for database in (destination / "python-host" / "host.sqlite", destination / "pi.sqlite"):
        _rewrite_database(database, roots)


def main() -> int:
    if len(sys.argv) != 3:
        print("usage: python -m pi_host.relocation <old-root> <copied-root>", file=sys.stderr)
        return 2
    try:
        relocate(Path(sys.argv[1]), Path(sys.argv[2]))
    except Exception as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
