from __future__ import annotations

import difflib
import hashlib
import json
import uuid
from pathlib import Path
from typing import Any

MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024
MAX_DIFF_BYTES = 512 * 1024
MAX_DIFF_LINES = 4000
CONTEXT_LINES = 3


def _hash(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def _safe_component(value: str) -> bool:
    return bool(value) and all(char.isascii() and (char.isalnum() or char in "-_") for char in value)


def _snapshot_dir(data_dir: Path, session_id: str, snapshot_id: str) -> Path:
    if not _safe_component(session_id) or not _safe_component(snapshot_id):
        raise ValueError("invalid review snapshot identity")
    return data_dir / "review-changes" / session_id / snapshot_id


def _diff(before: bytes, after: bytes) -> tuple[bool, bool, int, int, list[dict[str, Any]]]:
    if b"\0" in before or b"\0" in after:
        return True, False, 0, 0, []
    try:
        old = before.decode("utf-8").splitlines()
        new = after.decode("utf-8").splitlines()
    except UnicodeDecodeError:
        return True, False, 0, 0, []
    if len(before) > MAX_DIFF_BYTES or len(after) > MAX_DIFF_BYTES or len(old) > MAX_DIFF_LINES or len(new) > MAX_DIFF_LINES:
        return False, True, 0, 0, []
    matcher = difflib.SequenceMatcher(a=old, b=new)
    additions = sum(j2 - j1 for tag, _, _, j1, j2 in matcher.get_opcodes() if tag in {"replace", "insert"})
    deletions = sum(i2 - i1 for tag, i1, i2, _, _ in matcher.get_opcodes() if tag in {"replace", "delete"})
    hunks: list[dict[str, Any]] = []
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            continue
        start_old = max(0, i1 - CONTEXT_LINES)
        end_old = min(len(old), i2 + CONTEXT_LINES)
        start_new = max(0, j1 - CONTEXT_LINES)
        end_new = min(len(new), j2 + CONTEXT_LINES)
        lines: list[dict[str, str]] = []
        for line in old[start_old:i1]:
            lines.append({"type": "context", "text": line})
        for line in old[i1:i2]:
            lines.append({"type": "del", "text": line})
        for line in new[j1:j2]:
            lines.append({"type": "add", "text": line})
        for line in new[j2:end_new]:
            lines.append({"type": "context", "text": line})
        hunks.append({
            "header": f"@@ -{start_old + 1},{end_old - start_old} +{start_new + 1},{end_new - start_new} @@",
            "lines": lines,
        })
    return False, False, additions, deletions, hunks


def record_change(
    data_dir: Path,
    session_id: str,
    message_id: str,
    path: str,
    operation: str,
    before_exists: bool,
    before: bytes | None,
    after_exists: bool,
    after: bytes | None,
) -> dict[str, Any]:
    snapshot_id = str(uuid.uuid4())
    directory = _snapshot_dir(data_dir, session_id, snapshot_id)
    directory.mkdir(parents=True, exist_ok=False)
    before_copied = before_exists and before is not None and len(before) <= MAX_SNAPSHOT_BYTES
    if before_copied and before is not None:
        (directory / "before").write_bytes(before)
    before_hash = _hash(before) if before_exists and before is not None else None
    after_hash = _hash(after) if after_exists and after is not None else None
    binary, truncated, additions, deletions, hunks = _diff(before or b"", after or b"")
    status = "added" if not before_exists and after_exists else "deleted" if before_exists and not after_exists else "modified"
    reversible = before_copied if before_exists else after_exists
    meta = {
        "version": 1, "sessionId": session_id, "messageId": message_id, "path": path,
        "operation": operation.lower(), "beforeExists": before_exists, "beforeHash": before_hash,
        "afterExists": after_exists, "afterHash": after_hash, "reversible": reversible, "state": "active",
    }
    temp = directory / "meta.json.tmp"
    temp.write_text(json.dumps(meta, sort_keys=True, indent=2))
    temp.rename(directory / "meta.json")
    return {
        "version": 1, "snapshotId": snapshot_id, "messageId": message_id, "path": path,
        "operation": operation.lower(), "status": status, "state": "active",
        "additions": additions, "deletions": deletions, "hunks": hunks,
        "binary": binary, "truncated": truncated, "reversible": reversible,
    }


def rollback_change(data_dir: Path, session_id: str, snapshot_id: str, workspace_root: Path) -> dict[str, str]:
    directory = _snapshot_dir(data_dir, session_id, snapshot_id)
    meta = json.loads((directory / "meta.json").read_text())
    if meta.get("sessionId") != session_id:
        raise ValueError("review snapshot does not belong to this session")
    result = {"snapshotId": snapshot_id, "messageId": str(meta.get("messageId", "")), "path": str(meta.get("path", ""))}
    if meta.get("state") == "rolledBack":
        return {"status": "alreadyRolledBack", **result}
    if not meta.get("reversible"):
        return {"status": "unavailable", **result}
    raw_path = Path(str(meta.get("path", "")))
    if raw_path.is_absolute() or not raw_path.parts or ".." in raw_path.parts:
        return {"status": "unavailable", **result}
    target = (workspace_root / raw_path).resolve()
    root = workspace_root.resolve()
    if target != root and root not in target.parents:
        return {"status": "unavailable", **result}
    current_exists = target.is_file()
    current = target.read_bytes() if current_exists else None
    if meta.get("afterExists"):
        if not current_exists or _hash(current or b"") != meta.get("afterHash"):
            return {"status": "conflict", **result}
    elif current_exists:
        return {"status": "conflict", **result}
    if meta.get("beforeExists"):
        before_path = directory / "before"
        if not before_path.is_file() or before_path.stat().st_size > MAX_SNAPSHOT_BYTES:
            return {"status": "unavailable", **result}
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(before_path.read_bytes())
    elif current_exists:
        target.unlink()
    meta["state"] = "rolledBack"
    temp = directory / "meta.json.tmp"
    temp.write_text(json.dumps(meta, sort_keys=True, indent=2))
    temp.rename(directory / "meta.json")
    return {"status": "rolledBack", **result}
