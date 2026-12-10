from __future__ import annotations

import fnmatch
import json
import os
import stat
import time
from functools import lru_cache
from pathlib import Path
from typing import Callable

import regex

from .workspace_hashline import split_lines, tag_of_bytes

DEFAULT_IGNORES = {
    "node_modules", "dist", "build", ".target", "target", ".venv", "venv",
    "__pycache__", ".pytest_cache", ".mypy_cache", "coverage", ".turbo",
    ".next", ".cache", ".git",
}
DEFAULT_IGNORE_FILES = {".DS_Store"}
DEFAULT_IGNORE_SUFFIXES = (".log",)
SENSITIVE_NAMES = {".env", ".npmrc", "id_rsa", "id_ed25519", "credentials.json"}
ENV_TEMPLATE_SUFFIXES = (".example", ".sample", ".template")
SENSITIVE_SUFFIXES = (".pem", ".key", ".p12", ".pfx")
BINARY_SUFFIXES = {
    ".7z", ".a", ".bin", ".class", ".dat", ".dll", ".doc", ".docx", ".dylib",
    ".exe", ".gz", ".ico", ".jar", ".lib", ".o", ".obj", ".odp", ".ods",
    ".odt", ".pdf", ".png", ".ppt", ".pptx", ".pyc", ".pyo", ".so", ".tar",
    ".wasm", ".war", ".webp", ".xls", ".xlsx", ".zip",
}
MAX_CANDIDATES = 20_000
MAX_GLOB_CANDIDATES = 8_000
MAX_BYTES = 128 * 1024
MAX_RESULT_BYTES = MAX_BYTES - 512
MAX_LINES = 4_000
MAX_LINE_CHARS = 16_384
MAX_SEARCH_SECONDS = 10
MAX_REGEX_SECONDS = 0.25
MAX_IGNORE_BYTES = 64 * 1024

IgnoreRule = tuple[str, str, bool]


@lru_cache(maxsize=128)
def _glob_alternatives(pattern: str) -> tuple[str, ...]:
    pending, expanded = [pattern], []
    while pending:
        candidate = pending.pop()
        opening = candidate.find("{")
        if opening < 0:
            expanded.append(candidate)
            continue
        depth, start, choices = 1, opening + 1, []
        for index in range(start, len(candidate)):
            char = candidate[index]
            if char == "{":
                depth += 1
            elif char == "}":
                depth -= 1
                if depth == 0:
                    choices.append(candidate[start:index])
                    break
            elif char == "," and depth == 1:
                choices.append(candidate[start:index])
                start = index + 1
        else:
            raise ValueError("unclosed glob alternation")
        if len(choices) < 2:
            raise ValueError("glob alternation requires comma-separated choices")
        if len(pending) + len(expanded) + len(choices) > 256:
            raise ValueError("glob alternation exceeds 256 patterns")
        pending.extend(candidate[:opening] + choice + candidate[index + 1:] for choice in choices)
    return tuple(expanded)


def _sensitive(path: Path) -> bool:
    name = path.name.lower()
    return (
        name in SENSITIVE_NAMES
        or name.startswith(".env.") and not name.endswith(ENV_TEMPLATE_SUFFIXES)
        or any(name.endswith(suffix) and len(name) > len(suffix) for suffix in SENSITIVE_SUFFIXES)
        or any(path.parts[index:index + 2] == (".git", "objects") for index in range(len(path.parts) - 1))
    )


def _path_glob(pattern: str, path: str) -> bool:
    patterns, parts = pattern.split("/"), path.split("/")
    current = [False] * (len(parts) + 1)
    current[0] = True
    for item in patterns:
        next_states = [False] * (len(parts) + 1)
        if item == "**":
            next_states[0] = current[0]
            for index in range(1, len(parts) + 1):
                next_states[index] = current[index] or next_states[index - 1]
        else:
            for index in range(1, len(parts) + 1):
                next_states[index] = current[index - 1] and fnmatch.fnmatchcase(parts[index - 1], item)
        current = next_states
    return current[-1]


def _glob_matches(pattern: str, relative: str) -> bool:
    normalized = pattern.lstrip("/")
    return any(
        _path_glob(item, relative)
        or "/" not in item and _path_glob(item, relative.rsplit("/", 1)[-1])
        for item in _glob_alternatives(normalized)
    )


def _read_rules(
    path: Path, base: str, cancelled: Callable[[], bool] = lambda: False,
    deadline: float | None = None,
) -> list[IgnoreRule]:
    try:
        # Descriptor-relative NOFOLLOW/NONBLOCK also rejects swapped links and FIFOs.
        path = path.absolute()
        data = _read_candidate(Path(path.anchor), path, MAX_IGNORE_BYTES + 1)
        if data is None:
            return []
        if len(data) > MAX_IGNORE_BYTES:
            raise ValueError("ignore rules exceed the search limit")
        lines = data.decode("utf-8").splitlines()
    except (OSError, UnicodeError):
        return []
    rules = []
    for line in lines:
        if cancelled() or deadline is not None and time.monotonic() > deadline:
            raise InterruptedError("SEARCH_CANCELLED") if cancelled() else TimeoutError("SEARCH_TIMEOUT")
        rule = line.strip()
        if not rule or rule.startswith("#"):
            continue
        if rule.startswith(r"\#"):
            rule = rule[1:]
            rules.append((base, rule, False))
            continue
        if rule.startswith(r"\!"):
            rules.append((base, rule[1:], False))
            continue
        negated = rule.startswith("!")
        if negated:
            rule = rule[1:]
        rules.append((base, rule, negated))
    return rules


def _base_rules(root: Path, cancelled: Callable[[], bool], deadline: float) -> list[IgnoreRule]:
    rules = _read_rules(root / ".loomignore", "", cancelled, deadline)
    data_dir = os.environ.get("LOOM_DATA_DIR")
    global_ignore = Path(data_dir) / "ignore" if data_dir else Path.home() / ".loom" / "ignore"
    return rules + _read_rules(global_ignore, "", cancelled, deadline)


def _matches_rule(relative: str, base: str, pattern: str, is_dir: bool) -> bool:
    if base:
        if not relative.startswith(base + "/"):
            return False
        relative = relative[len(base) + 1:]
    directory_only = pattern.endswith("/")
    anchored = pattern.startswith("/")
    pattern = pattern.strip("/")
    if not pattern or not relative:
        return False
    parts = relative.split("/")
    if "/" not in pattern and not anchored:
        return any(
            (not directory_only or index < len(parts) - 1 or is_dir)
            and fnmatch.fnmatchcase(part, pattern)
            for index, part in enumerate(parts)
        )
    for index in range(1, len(parts) + 1):
        if directory_only and index == len(parts) and not is_dir:
            continue
        if _path_glob(pattern, "/".join(parts[:index])):
            return True
    return False


def _ignored(relative: str, rules: list[IgnoreRule], is_dir: bool = False) -> bool:
    ignored = False
    for base, pattern, negate in rules:
        if _matches_rule(relative, base, pattern, is_dir):
            ignored = not negate
    return ignored


def _protected(path: Path, protected_paths: set[Path]) -> bool:
    return any(path == protected or protected in path.parents for protected in protected_paths)


def _open_root(root: Path) -> int:
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open(root.anchor, flags)
    try:
        for part in root.parts[1:]:
            child = os.open(part, flags, dir_fd=directory)
            os.close(directory)
            directory = child
        return directory
    except BaseException:
        os.close(directory)
        raise


def _open_directory(root: Path, parts: tuple[str, ...]) -> int:
    directory = _open_root(root)
    try:
        for part in parts:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            os.close(directory)
            directory = child
        return directory
    except BaseException:
        os.close(directory)
        raise


def _read_candidate(root: Path, path: Path, max_bytes: int) -> bytes | None:
    parts = path.relative_to(root).parts
    if not parts:
        return None
    directory = _open_directory(root, parts[:-1])
    try:
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                return None
            return stream.read(max_bytes)
    finally:
        os.close(directory)


def _candidates(
    root: Path,
    start: Path,
    scoped: bool,
    tool: str,
    cancelled: Callable[[], bool],
    deadline: float,
    protected_paths: set[Path],
) -> tuple[list[tuple[float, Path]], bool]:
    limit = MAX_GLOB_CANDIDATES if tool == "Glob" else MAX_CANDIDATES
    rules = [] if scoped else _base_rules(root, cancelled, deadline)
    start_parts = start.relative_to(root).parts
    pending: list[tuple[tuple[str, ...], tuple[str, ...], list[IgnoreRule]]] = [(start_parts, (), rules)]
    candidates: list[tuple[float, Path]] = []
    capped = False
    visited_directories = 0
    while pending:
        if cancelled():
            raise InterruptedError("SEARCH_CANCELLED")
        if time.monotonic() > deadline:
            raise TimeoutError("SEARCH_TIMEOUT")
        root_parts, search_parts, inherited_rules = pending.pop()
        base = root.joinpath(*root_parts)
        relative_base = Path(*search_parts).as_posix() if search_parts else ""
        active_rules = inherited_rules + _read_rules(
            base / ".gitignore", relative_base, cancelled, deadline,
        )
        try:
            directory = _open_directory(root, root_parts)
        except OSError:
            continue
        try:
            with os.scandir(directory) as entries:
                for entry in entries:
                    if cancelled():
                        raise InterruptedError("SEARCH_CANCELLED")
                    if time.monotonic() > deadline:
                        raise TimeoutError("SEARCH_TIMEOUT")
                    name = entry.name
                    child_root_parts = root_parts + (name,)
                    child_search_parts = search_parts + (name,)
                    relative = Path(*child_search_parts).as_posix()
                    child = root.joinpath(*child_root_parts)
                    if _protected(child, protected_paths):
                        continue
                    if entry.is_symlink():
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        if _sensitive(child):
                            continue
                        if not scoped and name in DEFAULT_IGNORES:
                            continue
                        if _ignored(relative, active_rules, is_dir=True):
                            continue
                        visited_directories += 1
                        if visited_directories > MAX_CANDIDATES:
                            capped = True
                            break
                        pending.append((child_root_parts, child_search_parts, active_rules))
                        continue
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    if _sensitive(child):
                        continue
                    if not scoped and (name in DEFAULT_IGNORE_FILES or name.endswith(DEFAULT_IGNORE_SUFFIXES)):
                        continue
                    if _ignored(relative, active_rules):
                        continue
                    info = entry.stat(follow_symlinks=False)
                    if not stat.S_ISREG(info.st_mode):
                        continue
                    if len(candidates) == limit:
                        capped = True
                        break
                    candidates.append((info.st_mtime, child))
        finally:
            os.close(directory)
        if capped:
            break
    candidates.sort(key=lambda item: (-item[0], item[1].as_posix()))
    return candidates, capped


def _result_size(result: dict) -> int:
    payload = {"status": "succeeded", "content": [], **result}
    return len(json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def _encoded_item_bytes(value: object) -> int:
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


_GLOB_BASE_BYTES = _result_size({"matches": [], "count": 0, "truncated": True}) + 8
_GREP_CONTENT_BASE_BYTES = _result_size({"matches": [], "count": 0, "files": 0, "truncated": True, "tags": {}}) + 16
_GREP_FILES_BASE_BYTES = _result_size({"files": [], "count": 0, "truncated": True, "tags": {}}) + 16
_GREP_COUNT_BASE_BYTES = _result_size({"counts": [], "count": 0, "truncated": True, "tags": {}}) + 16


def search(
    root_path: str, tool: str, args: dict, cancelled: Callable[[], bool], protected_paths=(),
    record_snapshot: Callable[[Path, bytes, set[int]], None] | None = None,
) -> dict:
    root = Path(root_path).resolve(strict=True)
    raw_path = args.get("path")
    if raw_path is not None and (not isinstance(raw_path, str) or not raw_path.strip() or "\x00" in raw_path):
        raise ValueError("path must be a non-empty string")
    scoped = raw_path is not None
    start = (root / raw_path).resolve(strict=True) if scoped else root
    if start != root and root not in start.parents:
        raise PermissionError("search path escapes the session project")
    if not start.is_dir() and not (tool == "Grep" and start.is_file()):
        raise ValueError("path must be a directory" if tool == "Glob" else "path must be a file or directory")
    if _sensitive(start):
        raise PermissionError("path is blocked by workspace security policy")
    deadline = time.monotonic() + MAX_SEARCH_SECONDS
    protected = {Path(path).resolve() for path in protected_paths}
    if _protected(start, protected):
        raise PermissionError("path is a protected Host path")
    if start.is_file():
        candidates, candidates_capped = [(start.stat().st_mtime, start)], False
    else:
        candidates, candidates_capped = _candidates(
            root, start, scoped, tool, cancelled, deadline, protected,
        )

    pattern = args.get("pattern", "**/*" if tool == "Glob" else "")
    if tool == "Glob" and not isinstance(pattern, str):
        pattern = "**/*"
    if not isinstance(pattern, str) or len(pattern) > 4096:
        raise ValueError("pattern must be a string of at most 4096 characters")
    if tool == "Glob":
        limit = args.get("limit", 100)
        limit = min(limit, 1000) if type(limit) is int and limit > 0 else 100
        glob_matches: list[str] = []
        matches_bytes = _GLOB_BASE_BYTES
        truncated = candidates_capped
        for _, path in candidates:
            if cancelled():
                raise InterruptedError("SEARCH_CANCELLED")
            if time.monotonic() > deadline:
                raise TimeoutError("SEARCH_TIMEOUT")
            relative_to_start = path.relative_to(start).as_posix()
            if not _glob_matches(pattern, relative_to_start):
                continue
            if len(glob_matches) >= limit:
                truncated = True
                break
            relative = path.relative_to(root).as_posix()
            delta_bytes = _encoded_item_bytes(relative) + 1
            if matches_bytes + delta_bytes + 64 > MAX_RESULT_BYTES:
                candidate = {"matches": glob_matches + [relative], "count": len(glob_matches) + 1, "truncated": truncated}
                if _result_size(candidate) > MAX_RESULT_BYTES:
                    truncated = True
                    break
            matches_bytes += delta_bytes
            glob_matches.append(relative)
        result = {"matches": glob_matches, "count": len(glob_matches), "truncated": truncated}
        if truncated:
            result["notice"] = "more files match; raise limit (max 1000) or narrow pattern/path"
        return result

    if not pattern:
        raise ValueError("pattern required")
    try:
        matcher = regex.compile(pattern, regex.IGNORECASE if args.get("caseInsensitive") is True else 0)
    except regex.error as error:
        raise ValueError("invalid regular expression") from error
    include = args.get("include")
    if not isinstance(include, str) or not include.strip():
        include = None
    mode = args.get("outputMode", "content")
    if mode in ("files_with_matches", "files-with-matches"):
        mode = "filesWithMatches"
    if mode not in ("content", "filesWithMatches", "count"):
        raise ValueError("unsupported outputMode")
    head = args.get("headLimit", 200)
    head = min(head, MAX_LINES) if type(head) is int and head > 0 else 200
    matches: list[dict] = []
    files: list[str] = []
    seen_files: set[str] = set()
    counts: list[dict] = []
    tags: dict[str, str] = {}
    approx_bytes = (
        _GREP_CONTENT_BASE_BYTES
        if mode == "content"
        else (_GREP_FILES_BASE_BYTES if mode == "filesWithMatches" else _GREP_COUNT_BASE_BYTES)
    )
    tags_unavailable = False
    total_count = 0
    consumed = 0
    clipped_lines = 0
    scanned_lines = 0
    truncated = candidates_capped
    result_limited = False
    for _, path in candidates:
        if cancelled():
            raise InterruptedError("SEARCH_CANCELLED")
        if time.monotonic() > deadline:
            raise TimeoutError("SEARCH_TIMEOUT")
        relative_start = path.name if start.is_file() else path.relative_to(start).as_posix()
        if include and not _glob_matches(include, relative_start):
            continue
        if path.suffix.lower() in BINARY_SUFFIXES:
            continue
        remaining = MAX_BYTES - consumed
        if remaining <= 0:
            truncated = True
            break
        try:
            data = _read_candidate(root, path, remaining + 1)
        except OSError:
            continue
        if data is None or b"\0" in data:
            continue
        sample = data[:4096]
        if sum(byte < 9 or 13 < byte < 32 for byte in sample) * 10 > len(sample) * 3:
            continue
        file_truncated = len(data) > remaining
        consumed += min(len(data), remaining)
        text = data[:remaining].decode("utf-8", errors="replace")
        file_matches = 0
        relative = path.relative_to(root).as_posix()
        file_tag = None
        if not file_truncated and "\r" not in text.replace("\r\n", ""):
            try:
                file_tag = tag_of_bytes(data)
            except UnicodeDecodeError:
                pass
        tag_delta = (
            _encoded_item_bytes(relative) + 1 + _encoded_item_bytes(file_tag) + 1
            if file_tag and relative not in tags
            else 0
        )
        seen: set[int] = set()
        for number, line in enumerate(split_lines(text)[0], 1):
            line = line.removesuffix("\r")
            if scanned_lines >= MAX_LINES:
                truncated = True
                result_limited = True
                break
            if cancelled():
                raise InterruptedError("SEARCH_CANCELLED")
            if time.monotonic() > deadline:
                raise TimeoutError("SEARCH_TIMEOUT")
            scanned_lines += 1
            clipped = line[:MAX_LINE_CHARS]
            try:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("SEARCH_TIMEOUT")
                matched = matcher.search(clipped, timeout=min(remaining, MAX_REGEX_SECONDS))
            except TimeoutError as error:
                if cancelled():
                    raise InterruptedError("SEARCH_CANCELLED") from error
                raise TimeoutError("SEARCH_TIMEOUT") from error
            if not matched:
                continue
            file_matches += 1
            if len(clipped) < len(line):
                clipped_lines += 1
            if mode == "content":
                if len(matches) >= head:
                    truncated = True
                    result_limited = True
                    break
                entry = {"path": relative, "line": number, "text": clipped}
                entry_bytes = _encoded_item_bytes(entry) + 1
                pending_tag = tag_delta if relative not in tags else 0
                if approx_bytes + entry_bytes + pending_tag + 128 > MAX_RESULT_BYTES:
                    next_matches = matches + [entry]
                    next_files = files if relative in seen_files else files + [relative]
                    next_tags = tags | ({relative: file_tag} if file_tag else {})
                    candidate = {
                        "matches": next_matches, "count": len(next_matches), "files": len(next_files),
                        "truncated": truncated, "tags": next_tags,
                    }
                    if _result_size(candidate) > MAX_RESULT_BYTES:
                        truncated = True
                        result_limited = True
                        break
                matches.append(entry)
                if relative not in seen_files:
                    seen_files.add(relative)
                    files.append(relative)
                if file_tag and relative not in tags:
                    tags[relative] = file_tag
                    approx_bytes += tag_delta
                approx_bytes += entry_bytes
                if len(clipped) == len(line):
                    seen.add(number)
            elif mode == "filesWithMatches":
                if relative not in seen_files:
                    if len(files) >= head:
                        truncated = True
                        result_limited = True
                        break
                    entry_bytes = _encoded_item_bytes(relative) + 1
                    pending_tag = tag_delta if relative not in tags else 0
                    if approx_bytes + entry_bytes + pending_tag + 128 > MAX_RESULT_BYTES:
                        next_tags = tags | ({relative: file_tag} if file_tag else {})
                        candidate_files = files + [relative]
                        candidate = {
                            "files": candidate_files, "count": len(candidate_files),
                            "truncated": truncated, "tags": next_tags,
                        }
                        if _result_size(candidate) > MAX_RESULT_BYTES:
                            truncated = True
                            result_limited = True
                            break
                    seen_files.add(relative)
                    files.append(relative)
                    if file_tag and relative not in tags:
                        tags[relative] = file_tag
                        approx_bytes += tag_delta
                    approx_bytes += entry_bytes
                break
        if mode == "count" and file_matches:
            if len(counts) >= head:
                truncated = True
                break
            entry = {"path": relative, "count": file_matches}
            entry_bytes = _encoded_item_bytes(entry) + 1
            pending_tag = tag_delta if relative not in tags else 0
            if approx_bytes + entry_bytes + pending_tag + 128 > MAX_RESULT_BYTES:
                next_tags = tags | ({relative: file_tag} if file_tag else {})
                next_counts = counts + [entry]
                candidate = {
                    "counts": next_counts, "count": total_count + file_matches,
                    "truncated": truncated, "tags": next_tags,
                }
                if _result_size(candidate) > MAX_RESULT_BYTES:
                    truncated = True
                    break
            counts.append(entry)
            total_count += file_matches
            if file_tag and relative not in tags:
                tags[relative] = file_tag
                approx_bytes += tag_delta
            approx_bytes += entry_bytes
        if relative in tags and record_snapshot is not None:
            record_snapshot(path, data, seen)
        if file_matches and file_tag is None:
            tags_unavailable = True
        if result_limited:
            break
        if file_truncated:
            truncated = True
            break

    if mode == "content":
        result = {"matches": matches, "count": len(matches), "files": len(files)}
    elif mode == "filesWithMatches":
        result = {"files": files, "count": len(files)}
    else:
        result = {"counts": counts, "count": total_count}
    result["truncated"] = truncated
    result["tags"] = tags
    if truncated or clipped_lines or tags_unavailable:
        notices = []
        if truncated:
            notices.append("results are truncated; narrow path/include or raise headLimit")
        if clipped_lines:
            notices.append(f"{clipped_lines} matching line(s) longer than {MAX_LINE_CHARS} characters were cut")
        if tags_unavailable:
            notices.append("some files have no complete editable snapshot within the byte budget; Read before Edit")
        result["notice"] = "; ".join(notices)
    return result
