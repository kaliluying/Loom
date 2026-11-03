from __future__ import annotations

import hashlib
import json
import os
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Callable

from .workspace_hashline import encode_text, join_lines, normalize_text, section_header, split_lines, tag_of_bytes, tag_of_text
from .review import record_change
from .workspace_write import UnknownWriteOutcome, _open_parent, _target_state

if TYPE_CHECKING:
    from .store import HostStore

MAX_EDIT_BYTES = 256 * 1024
MAX_EDIT_OPS = 200


class EditError(ValueError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def _parse_locator(raw: str) -> tuple[str, int | None, int | None]:
    if raw == ">$":
        return "end", None, None
    if raw.startswith(">") and raw.endswith("*"):
        _positive_line(raw[1:-1])
        raise EditError("EDIT_BLOCK_UNRESOLVED", f"block locator on line {raw[1:-1]} is not resolved in this release")
    if raw.startswith("<"):
        return "before", _positive_line(raw[1:]), None
    if raw.startswith(">"):
        return "after", _positive_line(raw[1:]), None
    if raw.endswith("*"):
        _positive_line(raw[:-1])
        raise EditError("EDIT_BLOCK_UNRESOLVED", f"block locator on line {raw[:-1]} is not resolved in this release")
    if ".=" in raw:
        start, end = raw.split(".=", 1)
        start_no, end_no = _positive_line(start), _positive_line(end)
        if start_no > end_no:
            raise EditError("EDIT_RANGE_INVALID", f"reversed range {start_no}.={end_no}")
        return "range", start_no, end_no
    if raw.endswith("*"):
        raise EditError("EDIT_BLOCK_UNRESOLVED", f"block locator on line {raw[:-1]} is not resolved in this release")
    raise EditError("EDIT_PARSE_FAILED", "invalid locator; expected N.=M, <N, >N, or >$")


def _positive_line(raw: str) -> int:
    if not raw or not raw.isascii() or not raw.isdecimal() or raw.startswith("0"):
        raise EditError("EDIT_PARSE_FAILED", f"line number must be a positive integer, got {raw}")
    try:
        value = int(raw)
    except ValueError as error:
        raise EditError("EDIT_PARSE_FAILED", f"line number out of range: {raw}") from error
    if value > 2**32 - 1:
        raise EditError("EDIT_PARSE_FAILED", f"line number out of range: {raw}")
    return value


def _parse_ops(ops: str, path: str, tag: str) -> list[tuple[str, object]]:
    if len(ops.encode("utf-8")) > MAX_EDIT_BYTES:
        raise EditError("INVALID_ARGUMENT", "ops payload exceeds 262144 bytes")
    rows = ops.split("\n")
    if rows and rows[-1] == "":
        rows.pop()
    index = 0
    if rows and rows[0].startswith("[") and rows[0].endswith("]"):
        header = rows.pop(0)
        body = header[1:-1]
        header_path, separator, header_tag = body.rpartition("#")
        if not separator or header_path != path or header_tag.upper() != tag:
            raise EditError("INVALID_ARGUMENT", f"ops header disagrees with path={path} tag={tag}")
    parsed: list[tuple[str, object]] = []
    while index < len(rows):
        raw = rows[index].rstrip("\r")
        index += 1
        if not raw.strip():
            continue
        if raw.startswith(("+", "-")):
            raise EditError("EDIT_PARSE_FAILED", f"body or context row without a header at op line {index}: {raw}")
        colon = raw.endswith(":")
        core = raw[:-1].rstrip() if colon else raw.rstrip()
        parts = core.split()
        kind = parts[0] if parts else ""
        if kind == "PUT":
            if len(parts) not in (2, 3):
                raise EditError("EDIT_PARSE_FAILED", f"unexpected token in PUT header: {raw}")
            locator = _parse_locator(parts[1])
            register = parts[2] if len(parts) == 3 else None
            if register is not None and (not register.startswith("@") or not register[1:] or len(register) > 33
                                          or not all(c.isascii() and (c.isalnum() or c in "_-") for c in register[1:])):
                raise EditError("EDIT_PARSE_FAILED", f"invalid register name {register}")
            if not colon:
                if register is None:
                    raise EditError("EDIT_PARSE_FAILED", "PUT without a body must paste a register (`PUT <1 @name`)")
                parsed.append(("put", (locator, [], register)))
                continue
            if register is not None:
                raise EditError("EDIT_PARSE_FAILED", "a register paste takes no body rows; drop the trailing colon")
            body: list[str] = []
            while index < len(rows) and rows[index].startswith("+"):
                body.append(rows[index][1:])
                index += 1
            if not body:
                raise EditError("EDIT_PARSE_FAILED", "PUT with a colon requires at least one + body row")
            parsed.append(("put", (locator, body, None)))
        elif kind == "CUT":
            if colon or len(parts) not in (2, 3):
                raise EditError("EDIT_PARSE_FAILED", "CUT takes a range and no body")
            locator = _parse_locator(parts[1])
            if locator[0] != "range":
                raise EditError("EDIT_PARSE_FAILED", "CUT requires a range (N.=M)")
            register = parts[2] if len(parts) == 3 else None
            if register is not None and (not register.startswith("@") or not register[1:] or len(register) > 33
                                          or not all(c.isascii() and (c.isalnum() or c in "_-") for c in register[1:])):
                raise EditError("EDIT_PARSE_FAILED", f"invalid register name {register}")
            parsed.append(("cut", (locator, register)))
        elif kind == "REM":
            if colon or len(parts) != 1:
                raise EditError("EDIT_PARSE_FAILED", "REM takes no arguments or body")
            parsed.append(("rem", None))
        elif kind == "MV":
            if colon or len(parts) != 2:
                raise EditError("EDIT_PARSE_FAILED", "MV requires a destination and no body")
            parsed.append(("mv", parts[1].strip("\"'")))
        else:
            raise EditError("EDIT_PARSE_FAILED", f"unknown operation {kind}; expected PUT, CUT, REM, or MV")
    if not parsed:
        raise EditError("EDIT_PARSE_FAILED", "ops is empty; supply at least one PUT, CUT, REM, or MV")
    if len(parsed) > MAX_EDIT_OPS:
        raise EditError("INVALID_ARGUMENT", f"ops exceeds {MAX_EDIT_OPS} operations")
    return parsed


def _apply_ops(text: str, parsed: list[tuple[str, object]], registers: dict[str, list[str]]) -> tuple[str, bool, str | None]:
    lines, trailing = split_lines(text)
    expanded: list[tuple[str, object]] = []
    for kind, value in parsed:
        if kind == "put":
            locator, body, register = value  # type: ignore[misc]
            if register is not None:
                body = registers.get(register)
                if body is None:
                    raise EditError("EDIT_REGISTER_EMPTY", f"register {register} is empty; CUT into it first")
            expanded.append((kind, (locator, body, None)))
        elif kind == "cut":
            locator, register = value  # type: ignore[misc]
            if register is not None:
                _, start, end = locator
                assert start is not None and end is not None
                if start < 1 or end > len(lines):
                    raise EditError("EDIT_RANGE_INVALID", f"line range {start}.={end} is out of bounds")
                captured = lines[start - 1:end]
                if sum(len(line.encode("utf-8")) + 1 for line in captured) > MAX_EDIT_BYTES:
                    raise EditError("INVALID_ARGUMENT", "CUT capture exceeds 262144 bytes")
                registers[register] = captured
                while len(registers) > 16:
                    registers.pop(next(iter(registers)))
            expanded.append((kind, value))
        else:
            expanded.append((kind, value))
    parsed = expanded
    inserts: dict[int, list[str]] = {}
    deletes: set[int] = set()
    occupied_gaps: set[int] = set()
    occupied_lines: set[int] = set()
    move: str | None = None
    remove = False
    for kind, value in parsed:
        if kind == "rem":
            if remove or inserts or deletes:
                raise EditError("EDIT_RANGE_INVALID", "REM cannot combine with another operation")
            remove = True
            continue
        if kind == "mv":
            if move is not None or remove:
                raise EditError("EDIT_RANGE_INVALID", "duplicate MV or REM and MV cannot share one Edit call")
            move = str(value)
            continue
        if kind == "put":
            locator, body, _ = value  # type: ignore[misc]
            mode, start, end = locator
            if mode == "range":
                assert start is not None and end is not None
                if start < 1 or end > len(lines):
                    raise EditError("EDIT_RANGE_INVALID", f"line range {start}.={end} is out of bounds")
                if any(line in occupied_lines for line in range(start, end + 1)):
                    raise EditError("EDIT_RANGE_INVALID", "overlapping or duplicate anchor")
                occupied_lines.update(range(start, end + 1))
                deletes.update(range(start, end + 1))
                gap = start - 1
            elif mode == "before":
                assert start is not None
                if start != 1 and start > len(lines):
                    raise EditError("EDIT_RANGE_INVALID", f"line {start} is out of bounds")
                gap = start - 1
            elif mode == "after":
                assert start is not None
                if start > len(lines) or start < 1:
                    raise EditError("EDIT_RANGE_INVALID", f"line {start} is out of bounds")
                gap = start
            else:
                gap = len(lines)
            if gap in occupied_gaps:
                raise EditError("EDIT_RANGE_INVALID", "two ops target the same insert gap")
            occupied_gaps.add(gap)
            inserts.setdefault(gap, []).extend(body)
        else:
            locator, _ = value  # type: ignore[misc]
            _, start, end = locator
            assert start is not None and end is not None
            if start < 1 or end > len(lines):
                raise EditError("EDIT_RANGE_INVALID", f"line range {start}.={end} is out of bounds")
            if any(line in occupied_lines for line in range(start, end + 1)):
                raise EditError("EDIT_RANGE_INVALID", "overlapping or duplicate anchor")
            occupied_lines.update(range(start, end + 1))
            deletes.update(range(start, end + 1))
    if remove:
        return "", True, move
    result: list[str] = []
    for index, line in enumerate(lines):
        result.extend(inserts.get(index, []))
        if index + 1 not in deletes:
            result.append(line)
    result.extend(inserts.get(len(lines), []))
    updated = join_lines(result, trailing if lines else bool(result))
    if updated == text and move is None:
        raise EditError("EDIT_NO_CHANGE", "apply produced identical text")
    return updated, False, move


def _position_stable(parsed: list[tuple[str, object]]) -> bool:
    return all(
        kind == "put" and value[0][0] in {"before", "end"} and (value[0][1] in {None, 1})
        for kind, value in parsed
    )


def _provenance_anchors(parsed: list[tuple[str, object]]) -> set[int]:
    anchors: set[int] = set()
    for kind, value in parsed:
        if kind == "put":
            mode, start, _ = value[0]  # type: ignore[index]
            if mode == "before" and start != 1 or mode == "after":
                assert start is not None
                anchors.add(start)
            elif mode == "range":
                assert start is not None and value[0][2] is not None  # type: ignore[index]
                anchors.update(range(start, value[0][2] + 1))  # type: ignore[index]
        elif kind == "cut":
            _, start, end = value[0]  # type: ignore[index]
            assert start is not None and end is not None
            anchors.update(range(start, end + 1))
    return anchors


def _validate_path(root: Path, args: dict, protected_paths: tuple[Path, ...]) -> Path:
    raw = args.get("path")
    if not isinstance(raw, str) or not raw or len(raw) > 4096 or "\x00" in raw:
        raise EditError("INVALID_ARGUMENT", "Edit requires a non-empty path")
    relative = Path(raw)
    if relative.is_absolute():
        try:
            relative = relative.relative_to(root)
        except ValueError as error:
            raise PermissionError("WORKSPACE_PATH_DENIED") from error
    if not relative.parts or ".." in relative.parts:
        raise PermissionError("WORKSPACE_PATH_DENIED")
    name = relative.name.lower()
    if (
        name in {"id_rsa", "id_ed25519", "credentials.json", ".env"}
        or (name.startswith(".env.") and not name.endswith((".example", ".sample", ".template")))
        or any(name.endswith(suffix) and len(name) > len(suffix) for suffix in (".pem", ".key", ".p12", ".pfx"))
        or any(part.lower() == ".git" for part in relative.parts)
    ):
        raise PermissionError("WORKSPACE_PATH_DENIED")
    candidate = root / relative
    if any(candidate == path or path in candidate.parents for path in protected_paths):
        raise PermissionError("WORKSPACE_PATH_DENIED")
    return candidate


def _validate_regular_target(path: Path) -> None:
    directory = _open_parent(path.parent)
    try:
        try:
            state = _target_state(directory, path.name)
        except ValueError as error:
            raise OSError("Edit requires a regular file without hard links") from error
        if state is None:
            raise FileNotFoundError(path)
    finally:
        os.close(directory)


def _atomic_edit_replace(path: Path, expected: bytes, data: bytes, cancelled: Callable[[], bool]) -> None:
    directory = _open_parent(path.parent)
    temporary = f".pi-edit-{uuid.uuid4().hex}"
    created = False
    try:
        original = _target_state(directory, path.name)
        if original is None:
            raise FileNotFoundError(path)
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, "rb") as source:
            if source.read() != expected:
                raise EditError("EDIT_CONFLICT", "file changed since the tagged snapshot; re-read before editing")
        if cancelled():
            raise InterruptedError("TOOL_ABORTED")
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
        created = True
        with os.fdopen(fd, "wb") as output:
            output.write(data)
            output.flush()
            os.fchmod(output.fileno(), original[-1])
            os.fsync(output.fileno())
        check = _open_parent(path.parent)
        try:
            if not os.path.samestat(os.fstat(directory), os.fstat(check)):
                raise PermissionError("Edit parent changed")
        finally:
            os.close(check)
        if _target_state(directory, path.name) != original:
            raise EditError("EDIT_CONFLICT", "file changed during edit; re-read before editing")
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, "rb") as source:
            if source.read() != expected:
                raise EditError("EDIT_CONFLICT", "file changed during edit; re-read before editing")
        if cancelled():
            raise InterruptedError("TOOL_ABORTED")
        try:
            os.replace(temporary, path.name, src_dir_fd=directory, dst_dir_fd=directory)
        except OSError as error:
            try:
                current = _target_state(directory, path.name)
                fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
                with os.fdopen(fd, "rb") as source:
                    unchanged = current == original and source.read() == expected
            except (OSError, ValueError):
                unchanged = False
            if not unchanged:
                raise UnknownWriteOutcome("TOOL_UNKNOWN_OUTCOME") from error
            raise
        created = False
        try:
            os.fsync(directory)
        except OSError as error:
            raise UnknownWriteOutcome("TOOL_UNKNOWN_OUTCOME") from error
    finally:
        try:
            if created:
                try:
                    os.unlink(temporary, dir_fd=directory)
                except FileNotFoundError:
                    pass
        finally:
            os.close(directory)


def _remove_edit_file(path: Path, expected: bytes, cancelled: Callable[[], bool]) -> None:
    directory = _open_parent(path.parent)
    try:
        original = _target_state(directory, path.name)
        if original is None:
            raise FileNotFoundError(path)
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, "rb") as source:
            if source.read() != expected:
                raise EditError("EDIT_CONFLICT", "file changed during edit; re-read before editing")
        if cancelled():
            raise InterruptedError("TOOL_ABORTED")
        os.unlink(path.name, dir_fd=directory)
        try:
            os.fsync(directory)
        except OSError as error:
            raise UnknownWriteOutcome("TOOL_UNKNOWN_OUTCOME") from error
    finally:
        os.close(directory)


def _validate_destination(root: Path, raw: str, source: Path, protected_paths: tuple[Path, ...]) -> Path:
    if not raw or len(raw) > 4096 or "\x00" in raw:
        raise EditError("EDIT_PARSE_FAILED", "MV dest is empty")
    relative = Path(raw)
    if relative.is_absolute():
        try:
            relative = relative.relative_to(root)
        except ValueError as error:
            raise PermissionError("WORKSPACE_PATH_DENIED") from error
    if not relative.parts or ".." in relative.parts:
        raise PermissionError("WORKSPACE_PATH_DENIED")
    destination = root / relative
    name = relative.name.lower()
    if (name in {"id_rsa", "id_ed25519", "credentials.json", ".env"}
            or (name.startswith(".env.") and not name.endswith((".example", ".sample", ".template")))
            or any(name.endswith(suffix) and len(name) > len(suffix) for suffix in (".pem", ".key", ".p12", ".pfx"))
            or any(part.lower() == ".git" for part in relative.parts)
            or any(destination == path or path in destination.parents for path in protected_paths)):
        raise PermissionError("WORKSPACE_PATH_DENIED")
    if destination == source:
        raise EditError("EDIT_NO_CHANGE", "MV destination resolves to the source file; choose a different destination")
    return destination


def _atomic_edit_move(source: Path, destination: Path, expected: bytes, data: bytes,
                      cancelled: Callable[[], bool]) -> None:
    source_directory = _open_parent(source.parent)
    destination_directory = _open_parent(destination.parent)
    temporary = f".pi-edit-{uuid.uuid4().hex}"
    created = False
    try:
        original = _target_state(source_directory, source.name)
        if original is None:
            raise FileNotFoundError(source)
        if _target_state(destination_directory, destination.name) is not None:
            raise EditError("EDIT_CONFLICT", "MV destination already exists")
        fd = os.open(source.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=source_directory)
        with os.fdopen(fd, "rb") as current:
            if current.read() != expected:
                raise EditError("EDIT_CONFLICT", "file changed during edit; re-read before editing")
        if cancelled():
            raise InterruptedError("TOOL_ABORTED")
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600,
                     dir_fd=destination_directory)
        created = True
        with os.fdopen(fd, "wb") as output:
            output.write(data)
            output.flush()
            os.fchmod(output.fileno(), original[-1])
            os.fsync(output.fileno())
        if _target_state(source_directory, source.name) != original:
            raise EditError("EDIT_CONFLICT", "file changed during edit; re-read before editing")
        os.link(temporary, destination.name, src_dir_fd=destination_directory, dst_dir_fd=destination_directory)
        os.unlink(temporary, dir_fd=destination_directory)
        created = False
        os.fsync(destination_directory)
        try:
            os.unlink(source.name, dir_fd=source_directory)
        except OSError as error:
            raise UnknownWriteOutcome("TOOL_UNKNOWN_OUTCOME") from error
        os.fsync(source_directory)
    finally:
        if created:
            try:
                os.unlink(temporary, dir_fd=destination_directory)
            except FileNotFoundError:
                pass
        os.close(destination_directory)
        os.close(source_directory)


def _legacy_ops(text: str, old: str, new: str) -> str:
    matches: list[int] = []
    offset = 0
    while True:
        index = text.find(old, offset)
        if index < 0:
            break
        matches.append(index)
        offset = index + len(old) if old else index + 1
    if not matches:
        raise EditError("EDIT_LEGACY_MATCH_FAILED", "old_string was not found; re-read before editing")
    if len(matches) > 1:
        raise EditError("EDIT_LEGACY_MATCH_FAILED", f"old_string must match exactly once; found {len(matches)} matches")
    replaced = text[:matches[0]] + new + text[matches[0] + len(old):]
    old_lines, _ = split_lines(text)
    new_lines, _ = split_lines(replaced)
    prefix = 0
    while prefix < len(old_lines) and prefix < len(new_lines) and old_lines[prefix] == new_lines[prefix]:
        prefix += 1
    suffix = 0
    while (suffix < len(old_lines) - prefix and suffix < len(new_lines) - prefix
           and old_lines[-1 - suffix] == new_lines[-1 - suffix]):
        suffix += 1
    old_end = len(old_lines) - suffix
    body = new_lines[prefix:len(new_lines) - suffix if suffix else len(new_lines)]
    if prefix == old_end:
        if not body:
            raise EditError("EDIT_NO_CHANGE", "new_string is identical to old_string; nothing to change")
        header = "PUT <1:" if prefix == 0 else f"PUT >{prefix}:"
    elif not body:
        return f"CUT {prefix + 1}.={old_end}\n"
    else:
        header = f"PUT {prefix + 1}.={old_end}:"
    return header + "\n" + "\n".join("+" + line for line in body) + "\n"


def execute_edit(
    store: HostStore, session_id: str, tool_call_id: str, args: dict, idempotency_key: str,
    *, turn_id: str = "", task_id: str = "", runtime_generation: int = 0, owner: str = "",
    lease_token: str = "", principal: str = "agent-runtime", cancelled: Callable[[], bool] = lambda: False,
) -> dict:
    if not tool_call_id or len(tool_call_id) > 256 or not idempotency_key or len(idempotency_key) > 256:
        raise ValueError("Edit requires ToolCall and idempotency identities of 1 to 256 characters")
    if not isinstance(args, dict):
        raise ValueError("Edit arguments must be an object")
    request_hash = hashlib.sha256(store._json({"tool": "Edit", "toolCallId": tool_call_id, "args": args,
        "turnId": turn_id, "taskId": task_id, "runtimeGeneration": runtime_generation,
        "owner": owner, "principal": principal}).encode()).hexdigest()
    with store._lock, store._connection:
        store._connection.execute("BEGIN IMMEDIATE")
        session = store.get_session(session_id)
        previous = store._connection.execute(
            "SELECT request_hash, result_json FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
            (session_id, idempotency_key),
        ).fetchone()
        if previous is not None and previous["request_hash"] == request_hash:
            return json.loads(previous["result_json"])
        if previous is not None:
            raise RuntimeError("IDEMPOTENCY_CONFLICT")
        if not turn_id or principal != "agent-runtime":
            raise PermissionError("Edit requires an admitted Runtime Turn")
        if task_id:
            raise PermissionError("TASK_EDIT_UNSUPPORTED")
        if session["mode"] != "agent":
            raise PermissionError("Edit requires agent mode")
        store._turn_for_lease(turn_id, session_id, "", runtime_generation, owner, lease_token)
        if not store.has_capability(session_id, "edit", "workspace.edit"):
            raise PermissionError("workspace.edit capability is not granted")
        root = store._session_workspace(session)
        path = _validate_path(root, args, store._protected_paths)
        try:
            _validate_regular_target(path)
            live = store._read_file(path, 16 * 1024 * 1024)
            text, ending, bom, utf16 = normalize_text(live)
            tag = tag_of_text(text)
            expected_snapshot = live
            legacy_args = "old_string" in args or "new_string" in args
            hashline_args = "tag" in args or "ops" in args
            if legacy_args and hashline_args:
                raise EditError("INVALID_ARGUMENT", "legacy and hashline Edit arguments cannot be mixed")
            if legacy_args:
                if not isinstance(args.get("old_string"), str) or not isinstance(args.get("new_string"), str):
                    raise EditError("INVALID_ARGUMENT", "old_string and new_string must be strings")
                expected_tag = tag
                ops = _legacy_ops(text, args["old_string"], args["new_string"])
            else:
                expected_tag = args.get("tag")
                ops = args.get("ops")
                if not isinstance(expected_tag, str) or len(expected_tag) != 4 or not all(c in "0123456789abcdefABCDEF" for c in expected_tag):
                    raise EditError("EDIT_TAG_REQUIRED", "tag must be 4 hexadecimal digits from the latest Read, Write, or Edit")
                if not isinstance(ops, str):
                    raise EditError("INVALID_ARGUMENT", "ops is required")
            parsed = _parse_ops(ops, str(args["path"]), expected_tag)
            if "old_string" not in args and "new_string" not in args:
                if expected_tag != tag:
                    if not _position_stable(parsed):
                        if store.workspace_snapshot(session_id, str(path), expected_tag) is None:
                            raise EditError("EDIT_TAG_UNKNOWN", "tag was not recorded for this file; re-read and retry")
                        raise EditError("EDIT_TAG_MISMATCH", f"tag {expected_tag} does not hash the live file (live tag {tag})")
                    # Head/tail inserts do not depend on the unseen lines. The
                    # atomic replacement still guards the file read used here.
                    expected_snapshot = live
                else:
                    snapshot = store.workspace_snapshot(session_id, str(path), expected_tag)
                    if snapshot is None:
                        raise EditError("EDIT_TAG_UNKNOWN", "tag was not recorded for this file; re-read and retry")
                    expected_snapshot = bytes(snapshot["content"])
            updated, deleted, move = _apply_ops(text, parsed, store._edit_registers.setdefault(session_id, {}))
            if not legacy_args and expected_tag == tag:
                snapshot = store.workspace_snapshot(session_id, str(path), expected_tag)
                seen_json = snapshot["seen_lines_json"] if snapshot is not None else None
                if seen_json:
                    unseen = sorted(_provenance_anchors(parsed) - set(json.loads(seen_json)))
                    if unseen:
                        raise EditError("EDIT_LINES_UNSEEN", f"anchors reference lines never displayed ({', '.join(map(str, unseen))})")
            destination = _validate_destination(root, move, path, store._protected_paths) if move else None
            data = encode_text(updated, ending, bom, utf16)
            unknown = _result("unknown_outcome", "TOOL_UNKNOWN_OUTCOME", "Unknown Outcome: Edit may have occurred. Do not replay this operation.")
            result = unknown
            store._connection.execute("INSERT INTO idempotency VALUES (?, ?, ?, ?)",
                (session_id, idempotency_key, request_hash, store._json(result)))
        except EditError as error:
            result = _result("failed", error.code, str(error))
            store._connection.execute("INSERT INTO idempotency VALUES (?, ?, ?, ?)",
                (session_id, idempotency_key, request_hash, store._json(result)))
            return result
    try:
        if deleted:
            _remove_edit_file(path, expected_snapshot, cancelled)
            result = _result("succeeded", "", "Workspace file deleted.")
            result.update({"deleted": True, "ops": ops})
        elif destination is not None:
            _atomic_edit_move(path, destination, expected_snapshot, data, cancelled)
            result = _result("succeeded", "", "Workspace file moved.")
            result.update({"path": str(args["path"]), "movedFrom": str(args["path"]),
                           "tag": tag_of_bytes(data), "header": section_header(str(args["path"]), tag_of_bytes(data)),
                           "ops": ops, "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)})
            result["path"] = str(destination.relative_to(root))
        else:
            _atomic_edit_replace(path, expected_snapshot, data, cancelled)
            result = _result("succeeded", "", "Workspace file edited.")
            result.update({"tag": tag_of_bytes(data), "header": section_header(str(args["path"]), tag_of_bytes(data)),
                           "ops": ops, "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)})
    except UnknownWriteOutcome:
        result = unknown if "unknown" in locals() else _result("unknown_outcome", "TOOL_UNKNOWN_OUTCOME", "Unknown Outcome: Edit may have occurred. Do not replay this operation.")
    except InterruptedError:
        result = _result("cancelled", "TOOL_ABORTED", "Edit cancelled before file replacement.")
    except EditError as error:
        result = _result("failed", error.code, str(error))
    except (OSError, UnicodeError):
        result = _result("failed", "TOOL_FAILED", "Edit failed before file replacement.")
    with store._lock, store._connection:
        store._connection.execute("BEGIN IMMEDIATE")
        if result["status"] == "succeeded" and "tag" in result:
            snapshot_path = destination if destination is not None else path
            text, _, _, _ = normalize_text(data)
            store.record_workspace_snapshot(
                session_id, str(snapshot_path), result["tag"], data,
                set(range(1, len(split_lines(text)) + 1)),
            )
            try:
                result["review"] = record_change(
                    store._data_dir, session_id, tool_call_id, str(args["path"]),
                    "Delete" if deleted else "Edit", True, expected_snapshot,
                    not deleted, data if not deleted else None,
                )
            except (OSError, ValueError):
                pass
        store._append_event("audit.edit", session_id, store._audit_payload(session, "allowed", result["status"], principal=principal, capability="edit") | {
            "toolCallId": tool_call_id, "requestHash": request_hash,
            "argumentSummary": {"pathHash": hashlib.sha256(str(args.get("path", "")).encode(errors="surrogatepass")).hexdigest()},
        })
        result["eventRevision"] = store._append_event("tool.succeeded" if result["status"] == "succeeded" else "tool.failed", session_id,
            {"toolCallId": tool_call_id, "toolName": "Edit", "status": result["status"], "errorCode": result["errorCode"]})
        store._connection.execute("UPDATE idempotency SET result_json = ? WHERE session_id = ? AND idempotency_key = ?",
            (store._json(result), session_id, idempotency_key))
    return result


def _result(status: str, code: str, text: str) -> dict:
    return {"status": status, "errorCode": code, "content": [{"kind": "text", "text": text}],
            "truncated": False, "sha256": ""}
