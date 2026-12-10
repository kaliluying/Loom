# pyright: reportAttributeAccessIssue=none
"""Isolated worktrees: creation, status, setup, and cleanup.

A session that writes needs somewhere to write that is not the user's
checkout. That lifecycle is self-contained, so it lives here; HostStore
mixes the class in, and the worktree RPCs keep their call sites.
"""

import os
import shutil
import signal
import sqlite3
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any


WORKTREE_BRANCH_NAMESPACE = "loom"
WORKTREE_SETUP_LOG_LIMIT = 16 * 1024
class WorktreeError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class WorktreeMixin:
    """Worktree lifecycle of one Host store."""

    @classmethod
    def _probe_worktree(cls, project_root: str) -> dict[str, str | bool]:
        project = Path(project_root).expanduser().resolve(strict=True)
        if not project.is_dir():
            raise WorktreeError("WORKTREE_NOT_GIT", "the project is not a directory")
        version = cls._git(project, ["--version"])
        if version.returncode:
            raise WorktreeError("WORKTREE_GIT_MISSING", "git was not found")
        inside = cls._git(project, ["rev-parse", "--is-inside-work-tree"])
        if inside.returncode or inside.stdout.strip() != "true":
            raise WorktreeError("WORKTREE_NOT_GIT", "the project is not inside a git working tree")
        if cls._git(project, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).returncode:
            raise WorktreeError("WORKTREE_NO_COMMITS", "the repository has no commits yet")
        head = cls._git(project, ["symbolic-ref", "--quiet", "HEAD"])
        prefix = "refs/heads/"
        if head.returncode or not head.stdout.strip().startswith(prefix):
            raise WorktreeError("WORKTREE_DETACHED_HEAD", "the project is on a detached HEAD")
        branch = head.stdout.strip()[len(prefix):]
        if cls._git(project, ["show-ref", "--verify", "--quiet", f"refs/heads/{WORKTREE_BRANCH_NAMESPACE}"]).returncode == 0:
            raise WorktreeError(
                "WORKTREE_BRANCH_NAMESPACE_TAKEN",
                f"a branch named `{WORKTREE_BRANCH_NAMESPACE}` already exists",
            )
        toplevel = Path(cls._git_required(project, ["rev-parse", "--show-toplevel"])).resolve()
        raw_prefix = cls._git_required(project, ["rev-parse", "--show-prefix"])
        raw_common = cls._git_required(project, ["rev-parse", "--git-common-dir"])
        common = (project / raw_common).resolve() if not Path(raw_common).is_absolute() else Path(raw_common).resolve()
        return {
            "toplevel": str(toplevel),
            "prefix": raw_prefix,
            "commonDir": str(common),
            "branch": branch,
        }

    def _worktree_row(self, session_id: str) -> sqlite3.Row | None:
        with self._lock:
            return self._connection.execute(
                "SELECT * FROM worktrees WHERE session_id = ? AND delegation_id IS NULL", (session_id,)
            ).fetchone()

    @staticmethod
    def _worktree_summary(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "branch": row["branch"],
            "status": row["status"],
            "setupStatus": row["setup_status"] or "none",
        }

    def _worktree_for_session(self, session_id: str) -> dict[str, Any] | None:
        row = self._worktree_row(session_id)
        return self._worktree_summary(row) if row else None

    def _copy_worktree_includes(self, source: Path, target: Path) -> None:
        include_file = source / ".worktreeinclude"
        if not include_file.is_file():
            return
        for raw in include_file.read_text(encoding="utf-8").splitlines():
            relative = raw.strip()
            if not relative or relative.startswith("#"):
                continue
            candidate = Path(relative)
            if candidate.is_absolute() or ".." in candidate.parts:
                raise WorktreeError("WORKTREE_INCLUDE_INVALID", f"invalid .worktreeinclude path: {relative}")
            source_path = (source / candidate).resolve()
            if source_path != source and source not in source_path.parents:
                raise WorktreeError("WORKTREE_INCLUDE_INVALID", f"invalid .worktreeinclude path: {relative}")
            if not source_path.exists():
                continue
            target_path = target / candidate
            if source_path.is_dir():
                shutil.copytree(source_path, target_path, symlinks=True, dirs_exist_ok=True)
            else:
                target_path.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source_path, target_path, follow_symlinks=False)

    def _worktree_setup_command(self, project_root: str) -> str | None:
        with self._lock:
            row = self._connection.execute(
                "SELECT command FROM worktree_setup_commands WHERE project_path = ?", (project_root,)
            ).fetchone()
            return str(row["command"]) if row else None

    @staticmethod
    def _terminate_process_group(process: subprocess.Popen[str]) -> None:
        if process.poll() is not None:
            return
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except (OSError, ProcessLookupError):
            process.kill()

    def _close_worktree_setups(self) -> None:
        with self._background_lock:
            processes = list(self._worktree_setup_procs.values())
            threads = list(self._worktree_setup_threads)
        for process in processes:
            self._terminate_process_group(process)
        for thread in threads:
            thread.join(timeout=2.0)

    def _run_worktree_setup(self, row_id: str, root: Path, project_root: str, command: str) -> None:
        thread = threading.current_thread()
        process: subprocess.Popen[str] | None = None
        try:
            with self._background_lock:
                if getattr(self, "_closed", False):
                    return
                process = subprocess.Popen(
                    ["/bin/sh", "-lc", command],
                    cwd=root,
                    text=True,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    start_new_session=True,
                    env={**os.environ, "PI_PROJECT_ROOT": project_root, "PI_WORKTREE_ROOT": str(root)},
                )
                self._worktree_setup_procs[row_id] = process
            try:
                stdout, stderr = process.communicate(timeout=30 * 60)
                log = ((stdout or "") + ("\n" if stderr else "") + (stderr or ""))[-WORKTREE_SETUP_LOG_LIMIT:]
                status = "ok" if process.returncode == 0 else "failed"
            except subprocess.TimeoutExpired:
                self._terminate_process_group(process)
                stdout, stderr = process.communicate()
                log = (((stdout or "") + ("\n" if stderr else "") + (stderr or "")) or "worktree setup timed out")[
                    -WORKTREE_SETUP_LOG_LIMIT:
                ]
                status = "failed"
        except (OSError, subprocess.SubprocessError) as error:
            log = str(error)[-WORKTREE_SETUP_LOG_LIMIT:]
            status = "failed"
        finally:
            with self._background_lock:
                if process is not None:
                    self._worktree_setup_procs.pop(row_id, None)
                self._worktree_setup_threads.discard(thread)
        with self._lock:
            if getattr(self, "_closed", False):
                return
            try:
                with self._connection:
                    self._connection.execute(
                        "UPDATE worktrees SET setup_status = ?, setup_log = ?, updated_at = ? WHERE id = ?",
                        (status, log, self._now_ms(), row_id),
                    )
            except sqlite3.ProgrammingError:
                # Store closed concurrently during shutdown.
                return

    def _create_worktree(self, session_id: str, project_root: str) -> sqlite3.Row:
        info = self._probe_worktree(project_root)
        project = Path(project_root).resolve()
        name = "".join(char for char in session_id if char.isascii() and char.isalnum())[:12]
        root = self._data_dir / "worktrees" / self._repo_key(str(info["toplevel"])) / name
        branch = f"{WORKTREE_BRANCH_NAMESPACE}/{name}"
        if root.exists():
            raise WorktreeError("WORKTREE_PATH_EXISTS", f"{root} already exists")
        if self._git(project, ["show-ref", "--verify", "--quiet", f"refs/heads/{branch}"]).returncode == 0:
            raise WorktreeError("WORKTREE_PATH_EXISTS", f"branch `{branch}` already exists")
        root.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        port = self._connection.execute(
            "SELECT COALESCE(MAX(port_base), 40990) + 10 FROM worktrees"
        ).fetchone()[0]
        now = self._now_ms()
        row_id = self._id("worktree")
        self._connection.execute(
            """INSERT INTO worktrees(
                id, session_id, delegation_id, path, common_dir, prefix, branch,
                owner_branch, status, setup_status, port_base, created_at, updated_at
            ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'creating', 'none', ?, ?, ?)""",
            (row_id, session_id, str(root), info["commonDir"], info["prefix"], branch, info["branch"], port, now, now),
        )
        try:
            self._git_required(project, ["worktree", "add", "-q", "-b", branch, str(root), str(info["branch"])])
            self._git_required(root, ["worktree", "lock", "--reason", f"loom session {session_id}", str(root)])
            self._copy_worktree_includes(Path(str(info["toplevel"])), root)
            command = self._worktree_setup_command(str(project))
            self._connection.execute(
                "UPDATE worktrees SET status = 'active', setup_status = ?, updated_at = ? WHERE id = ?",
                ("running" if command else "none", self._now_ms(), row_id),
            )
            row = self._connection.execute("SELECT * FROM worktrees WHERE id = ?", (row_id,)).fetchone()
            if command:
                setup_thread = threading.Thread(
                    target=self._run_worktree_setup,
                    args=(row_id, root, str(project), command),
                    daemon=True,
                )
                with self._background_lock:
                    self._worktree_setup_threads.add(setup_thread)
                setup_thread.start()
            return row
        except Exception:
            try:
                self._git(project, ["worktree", "remove", "--force", str(root)])
            finally:
                if root.is_dir() and not root.is_symlink():
                    shutil.rmtree(root, ignore_errors=True)
                if self._git(project, ["show-ref", "--verify", "--quiet", f"refs/heads/{branch}"]).returncode == 0:
                    self._git(project, ["branch", "-D", branch])
                self._connection.execute("DELETE FROM worktrees WHERE id = ?", (row_id,))
            raise

    def _remove_worktree(
        self, row: sqlite3.Row, session_id: str, project_root: str | None = None
    ) -> bool:
        project = Path(
            project_root
            if project_root is not None
            else self.get_session(session_id, include_deleted=True)["project_root"]
        )
        root = Path(row["path"])
        managed_root = (self._data_dir / "worktrees").resolve()
        candidate = root.parent.resolve() / root.name if root.is_symlink() else root.resolve()
        if managed_root not in candidate.parents:
            raise WorktreeError("WORKTREE_PATH_INVALID", f"refusing to remove unmanaged path: {root}")
        git_ready = (
            project.is_absolute()
            and project.is_dir()
            and self._git(project, ["rev-parse", "--git-dir"]).returncode == 0
        )
        pruned = False
        if root.is_symlink() or (root.exists() and not root.is_dir()):
            root.unlink()
            pruned = True
        elif root.is_dir():
            if git_ready:
                self._git(project, ["worktree", "unlock", str(root)])
                self._git_required(project, ["worktree", "remove", "--force", str(root)])
            else:
                shutil.rmtree(root)
                pruned = True
        else:
            pruned = True
        if git_ready:
            if not root.is_dir():
                self._git(project, ["worktree", "unlock", str(root)])
            if pruned:
                self._git(project, ["worktree", "prune"])
            branch = self._git(project, ["show-ref", "--verify", "--quiet", f"refs/heads/{row['branch']}"])
            if branch.returncode == 0:
                self._git_required(project, ["branch", "-D", row["branch"]])
            elif branch.returncode != 1:
                raise WorktreeError(
                    "WORKTREE_GIT_FAILED",
                    (branch.stderr or branch.stdout).strip() or "git show-ref failed",
                )
            with self._lock, self._connection:
                self._connection.execute("DELETE FROM worktrees WHERE id = ?", (row["id"],))
            return True
        with self._lock, self._connection:
            self._connection.execute("UPDATE worktrees SET port_base = NULL WHERE id = ?", (row["id"],))
        return False

    @staticmethod
    def _worktree_project_path(row: sqlite3.Row) -> Path:
        common = Path(row["common_dir"])
        return common.parent if common.name == ".git" else common

    def _recover_orphaned_worktrees(self) -> None:
        rows = self._connection.execute(
            "SELECT * FROM worktrees WHERE session_id IS NULL AND delegation_id IS NULL"
        ).fetchall()
        for row in rows:
            root_existed = Path(row["path"]).exists()
            try:
                cleaned = self._remove_worktree(row, "", str(self._worktree_project_path(row)))
            except Exception as error:
                if root_existed:
                    print(f"worktree cleanup deferred for {row['id']}: {error}", file=sys.stderr)
            else:
                if not cleaned and root_existed:
                    print(f"worktree cleanup deferred for {row['id']}: git repository is unavailable", file=sys.stderr)

    def _worktree_status(self, row: sqlite3.Row) -> str:
        root = Path(row["path"])
        if not root.is_dir() or root.is_symlink():
            raise WorktreeError("WORKTREE_MISSING", "the isolated worktree folder no longer exists")
        result = self._git(root, ["status", "--porcelain"])
        if result.returncode:
            detail = (result.stderr or result.stdout).strip()
            raise WorktreeError("WORKTREE_GIT_FAILED", detail or "git status failed")
        return result.stdout.rstrip("\n")

    def _set_worktree_status(self, row_id: str, status: str) -> None:
        with self._lock, self._connection:
            self._connection.execute(
                "UPDATE worktrees SET status = ?, updated_at = ? WHERE id = ?",
                (status, self._now_ms(), row_id),
            )

    def worktree_summary(self, session_id: str) -> dict[str, Any] | None:
        with self._lock:
            return self._worktree_for_session(session_id)
