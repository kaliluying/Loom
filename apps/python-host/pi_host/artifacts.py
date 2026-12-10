from __future__ import annotations

import hashlib
import os
import re
import sqlite3
import stat
import uuid
from pathlib import Path
from typing import Callable

INLINE_READ_BYTES = 64 * 1024
MAX_ARTIFACT_BYTES = 1024 * 1024
MAX_ARTIFACT_CHUNK_BYTES = 64 * 1024
ARTIFACT_ID = re.compile(r"artifact_[0-9a-f]{32}")
PARTIAL_NAME = re.compile(r"\.partial-[0-9a-f]{32}")


class ArtifactStore:
    """Session-owned immutable Read snapshots, outside the project workspace."""

    def __init__(
        self,
        directory: Path,
        connection: sqlite3.Connection,
        *,
        legacy_directory: Path | None = None,
        ensure_schema: bool = True,
    ) -> None:
        directory.mkdir(mode=0o700, exist_ok=True)
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise PermissionError("Artifacts require an owner-only directory")
        self.directory = directory
        self.legacy_directory = legacy_directory if legacy_directory != directory else None
        self.connection = connection
        if ensure_schema:
            self.connection.execute(
                """CREATE TABLE IF NOT EXISTS artifacts (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL REFERENCES sessions(id),
                    principal TEXT NOT NULL,
                    tool_call_id TEXT NOT NULL,
                    size INTEGER NOT NULL,
                    sha256 TEXT NOT NULL,
                    media_type TEXT NOT NULL
                )"""
            )
            self.connection.execute(
                "CREATE INDEX IF NOT EXISTS idx_artifacts_session ON artifacts(session_id)"
            )
        # A crash can publish a file before its SQLite transaction commits.
        # Sweep only our unreferenced outputs; unrelated files stay untouched.
        known_ids: set[str] | None = None
        for path in directory.iterdir():
            incomplete = PARTIAL_NAME.fullmatch(path.name)
            is_artifact = bool(ARTIFACT_ID.fullmatch(path.name))
            if not incomplete and not is_artifact:
                continue
            if is_artifact and known_ids is None:
                known_ids = {
                    row[0] for row in connection.execute("SELECT id FROM artifacts")
                }
            orphan = is_artifact and known_ids is not None and path.name not in known_ids
            if (incomplete or orphan) and stat.S_ISREG(path.lstat().st_mode):
                path.unlink()

    def detach_session_artifacts(self, session_id: str) -> list[Path]:
        """Delete artifact rows and return the files to unlink after commit."""
        rows = self.connection.execute(
            "SELECT id FROM artifacts WHERE session_id = ?", (session_id,)
        ).fetchall()
        paths: list[Path] = []
        for row in rows:
            path = self.directory / row[0]
            if path.exists():
                paths.append(path)
            if self.legacy_directory:
                legacy_path = self.legacy_directory / row[0]
                if legacy_path.exists():
                    paths.append(legacy_path)
        self.connection.execute("DELETE FROM artifacts WHERE session_id = ?", (session_id,))
        return paths

    def put(
        self,
        session_id: str,
        tool_call_id: str,
        data: bytes,
        *,
        media_type: str = "",
        cancelled: Callable[[], bool] = lambda: False,
    ) -> dict:
        if len(data) > MAX_ARTIFACT_BYTES:
            raise ValueError("Artifact exceeds the Read byte limit")
        if cancelled():
            raise InterruptedError("ARTIFACT_CANCELLED")
        artifact_id = f"artifact_{uuid.uuid4().hex}"
        temporary = self.directory / f".partial-{uuid.uuid4().hex}"
        destination = self.directory / artifact_id
        try:
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, "wb") as output:
                for offset in range(0, len(data), MAX_ARTIFACT_CHUNK_BYTES):
                    if cancelled():
                        raise InterruptedError("ARTIFACT_CANCELLED")
                    output.write(data[offset:offset + MAX_ARTIFACT_CHUNK_BYTES])
                output.flush()
                os.fsync(output.fileno())
            if cancelled():
                raise InterruptedError("ARTIFACT_CANCELLED")
            os.link(temporary, destination)
            os.chmod(destination, 0o400)
            directory_fd = os.open(self.directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
            if not media_type:
                media_type = "text/plain; charset=utf-8"
                try:
                    data.decode("utf-8", errors="strict")
                    if b"\0" in data:
                        media_type = "application/octet-stream"
                except UnicodeDecodeError:
                    media_type = "application/octet-stream"
            result = {
                "id": artifact_id, "sessionId": session_id,
                "size": len(data), "sha256": hashlib.sha256(data).hexdigest(),
                "mediaType": media_type,
            }
            self.connection.execute(
                "INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?, ?)",
                (artifact_id, session_id, "electron-main", tool_call_id,
                 result["size"], result["sha256"], media_type),
            )
            return result
        except BaseException:
            destination.unlink(missing_ok=True)
            raise
        finally:
            temporary.unlink(missing_ok=True)

    def read(
        self, session_id: str, artifact_id: str, offset: int, length: int,
        *, principal: str = "electron-main",
        cancelled: Callable[[], bool] = lambda: False,
    ) -> dict:
        if principal != "electron-main":
            raise PermissionError("Artifact principal is not authorized")
        if not ARTIFACT_ID.fullmatch(artifact_id):
            raise ValueError("Invalid Artifact identity")
        if type(offset) is not int or offset < 0 or type(length) is not int or not 1 <= length <= MAX_ARTIFACT_CHUNK_BYTES:
            raise ValueError("Artifact range must be nonnegative and at most 65536 bytes")
        row = self.connection.execute(
            "SELECT * FROM artifacts WHERE id = ? AND session_id = ? AND principal = ?",
            (artifact_id, session_id, principal),
        ).fetchone()
        if row is None:
            raise PermissionError("Artifact is unavailable to this Session")
        if offset > row["size"]:
            raise ValueError("Artifact offset exceeds its size")
        try:
            fd = self._open_artifact(self.directory, artifact_id)
        except FileNotFoundError:
            if self.legacy_directory is None:
                raise
            fd = self._open_artifact(self.legacy_directory, artifact_id)
        with os.fdopen(fd, "rb") as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size != row["size"]:
                raise ValueError("Artifact content is corrupted")
            digest = hashlib.sha256()
            selected = bytearray()
            position = 0
            while True:
                if cancelled():
                    raise InterruptedError("ARTIFACT_CANCELLED")
                chunk = source.read(MAX_ARTIFACT_CHUNK_BYTES)
                if not chunk:
                    break
                digest.update(chunk)
                start = max(offset - position, 0)
                end = min(offset + length - position, len(chunk))
                if end > start:
                    selected.extend(chunk[start:end])
                position += len(chunk)
                if position > MAX_ARTIFACT_BYTES:
                    raise ValueError("Artifact content is corrupted")
            if position != row["size"] or digest.hexdigest() != row["sha256"]:
                raise ValueError("Artifact content is corrupted")
        return {
            "artifact": {"id": row["id"], "sessionId": row["session_id"],
                         "size": row["size"], "sha256": row["sha256"], "mediaType": row["media_type"]},
            "offset": offset, "data": bytes(selected),
            "eof": offset + len(selected) >= row["size"],
        }

    @staticmethod
    def _open_artifact(directory: Path, artifact_id: str) -> int:
        directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            info = os.fstat(directory_fd)
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise PermissionError("Artifacts require an owner-only directory")
            return os.open(artifact_id, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd)
        finally:
            os.close(directory_fd)


def needs_artifact(data: bytes) -> bool:
    if len(data) > INLINE_READ_BYTES or b"\0" in data:
        return True
    try:
        data.decode("utf-8", errors="strict")
    except UnicodeDecodeError:
        return True
    return False
