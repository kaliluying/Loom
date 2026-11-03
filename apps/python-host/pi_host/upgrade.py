from __future__ import annotations

import fcntl
import hashlib
import json
import os
import shutil
import sqlite3
import time
import contextlib
from pathlib import Path
from typing import Any, Callable

SUPPORTED_RUST_VERSIONS = set(range(7, 28))  # Rust schemas v7 through v27
PYTHON_SCHEMA_VERSION = 17


def is_rust_database(version: int, tables: set[str], conn: sqlite3.Connection | None = None) -> tuple[bool, int]:
    """Check if the given database has a Rust Host schema layout."""
    if "projects" in tables:
        return True, version
    if conn is not None and "sessions" in tables:
        try:
            cols = {row[1] for row in conn.execute("PRAGMA table_info(sessions)")}
            if "project_id" in cols:
                return True, version
        except Exception:
            pass
    return False, version


def migration_backup_path(db_path: Path, version: int) -> Path:
    return db_path.with_name(f"{db_path.name}.rust-v{version}.bak")


def verify_migration_backup(backup_path: Path, expected_version: int) -> None:
    if not backup_path.exists():
        raise RuntimeError(f"migration backup {backup_path} does not exist")
    conn = sqlite3.connect(backup_path)
    try:
        version = conn.execute("PRAGMA user_version").fetchone()[0]
        if version != expected_version:
            raise RuntimeError(
                f"migration backup version mismatch: got {version}, expected {expected_version}"
            )
        integrity = conn.execute("PRAGMA integrity_check").fetchone()[0]
        if integrity != "ok":
            raise RuntimeError(f"migration backup integrity check failed: {integrity}")
    finally:
        conn.close()


def create_migration_backup(conn: sqlite3.Connection, db_path: Path, version: int) -> Path:
    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    backup_path = migration_backup_path(db_path, version)
    tmp_path = backup_path.with_name(f"{backup_path.name}.tmp")
    if tmp_path.exists():
        tmp_path.unlink()
    shutil.copy2(db_path, tmp_path)
    verify_migration_backup(tmp_path, version)
    if backup_path.exists():
        backup_path.unlink()
    tmp_path.rename(backup_path)
    return backup_path


def restore_from_backup(db_path: Path, backup_path: Path) -> None:
    if not backup_path.exists():
        raise RuntimeError(f"cannot restore: backup {backup_path} does not exist")
    for suffix in ("-wal", "-shm"):
        wal_file = Path(f"{db_path}{suffix}")
        if wal_file.exists():
            wal_file.unlink()
    shutil.copy2(backup_path, db_path)


class DatabaseLock:
    def __init__(self, lock_path: Path) -> None:
        self.lock_path = lock_path
        self._fd: int | None = None

    def acquire(self) -> None:
        self.lock_path.parent.mkdir(parents=True, exist_ok=True)
        self._fd = os.open(str(self.lock_path), os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(self._fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except (BlockingIOError, OSError) as exc:
            os.close(self._fd)
            self._fd = None
            raise BlockingIOError("database is locked by another process") from exc

    def release(self) -> None:
        if self._fd is not None:
            try:
                fcntl.flock(self._fd, fcntl.LOCK_UN)
            finally:
                os.close(self._fd)
                self._fd = None

    def __enter__(self) -> DatabaseLock:
        self.acquire()
        return self

    def __exit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> None:
        self.release()


def _normalize_timestamp_ms(val: Any) -> int:
    if val is None:
        return int(time.time() * 1000)
    if isinstance(val, (int, float)):
        if val < 10_000_000_000:
            return int(val * 1000)
        return int(val)
    if isinstance(val, str):
        try:
            import datetime
            iso = val.replace("Z", "+00:00")
            dt = datetime.datetime.fromisoformat(iso)
            return int(dt.timestamp() * 1000)
        except Exception:
            return int(time.time() * 1000)
    return int(time.time() * 1000)


def upgrade_rust_database(
    db_path: Path | str,
    *,
    acquire_lock: bool = True,
    sessions_dir: Path | str | None = None,
    fault_injector: Callable[[str, str], None] | None = None,
) -> dict[str, Any]:
    """
    Upgrades an isolated copy of a supported Rust database to the Python Host schema.
    Acquires exclusive lock, creates/verifies backup, tracks resumable checkpoints,
    and supports rollback on fault injection.
    """
    db_path = Path(db_path).resolve()
    lock_path = db_path.with_name(f"{db_path.name}.lock")
    lock_ctx = DatabaseLock(lock_path) if acquire_lock else contextlib.nullcontext()

    with lock_ctx:
        # Check for incomplete migration first
        conn = sqlite3.connect(db_path)
        conn.row_factory = sqlite3.Row
        try:
            tables = {
                row[0]
                for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
                )
            }
            if "migration_checkpoints" in tables:
                last_checkpoint = conn.execute(
                    "SELECT backup_path, completed FROM migration_checkpoints ORDER BY updated_at_ms DESC LIMIT 1"
                ).fetchone()
                if last_checkpoint and not last_checkpoint["completed"]:
                    backup_to_restore = Path(last_checkpoint["backup_path"])
                    if backup_to_restore.exists():
                        conn.close()
                        restore_from_backup(db_path, backup_to_restore)
                        conn = sqlite3.connect(db_path)
                        conn.row_factory = sqlite3.Row

            version = conn.execute("PRAGMA user_version").fetchone()[0]
            tables = {
                row[0]
                for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
                )
            }

            # Reject unknown schemas before any writes
            if version not in SUPPORTED_RUST_VERSIONS:
                raise ValueError(f"unsupported database schema version: {version}")
            if "projects" not in tables and "sessions" not in tables:
                raise ValueError("database is not a supported Rust database schema")

            if fault_injector:
                fault_injector("backup", "before")

            backup_path = create_migration_backup(conn, db_path, version)

            if fault_injector:
                fault_injector("backup", "after")

            # Checkpoint table
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS migration_checkpoints (
                    migration_id TEXT PRIMARY KEY,
                    stage TEXT NOT NULL,
                    source_version INTEGER NOT NULL,
                    backup_path TEXT NOT NULL,
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL,
                    completed INTEGER NOT NULL DEFAULT 0
                )
                """
            )
            now_ms = int(time.time() * 1000)
            migration_id = f"rust_upgrade_v{version}_{now_ms}"
            conn.execute(
                "INSERT OR REPLACE INTO migration_checkpoints VALUES (?, 'START', ?, ?, ?, ?, 0)",
                (migration_id, version, str(backup_path), now_ms, now_ms),
            )
            conn.commit()

            # Read source inventory
            projects_rows = conn.execute("SELECT * FROM projects").fetchall() if "projects" in tables else []
            sessions_rows = conn.execute("SELECT * FROM sessions").fetchall() if "sessions" in tables else []
            turns_rows = conn.execute("SELECT * FROM turns").fetchall() if "turns" in tables else []
            messages_rows = conn.execute("SELECT * FROM messages ORDER BY seq ASC").fetchall() if "messages" in tables else []
            plan_rows = conn.execute("SELECT * FROM plan_approvals").fetchall() if "plan_approvals" in tables else []
            task_rows = conn.execute("SELECT * FROM scheduled_tasks").fetchall() if "scheduled_tasks" in tables else []
            run_rows = conn.execute("SELECT * FROM task_runs").fetchall() if "task_runs" in tables else []
            kv_rows = conn.execute("SELECT * FROM kv").fetchall() if "kv" in tables else []
            providers_rows = conn.execute("SELECT * FROM providers").fetchall() if "providers" in tables else []
            models_rows = conn.execute("SELECT * FROM models").fetchall() if "models" in tables else []
            secrets_meta_rows = conn.execute("SELECT * FROM secrets_meta").fetchall() if "secrets_meta" in tables else []
            mcp_rows = conn.execute("SELECT * FROM mcp_servers").fetchall() if "mcp_servers" in tables else []
            credentials_rows = conn.execute("SELECT * FROM credentials").fetchall() if "credentials" in tables else []
            todo_rows = conn.execute("SELECT * FROM session_todo ORDER BY session_id, position").fetchall() if "session_todo" in tables else []
            notification_rows = conn.execute("SELECT * FROM notifications ORDER BY created_at ASC").fetchall() if "notifications" in tables else []
            worktree_rows = conn.execute("SELECT * FROM worktrees").fetchall() if "worktrees" in tables else []

            project_by_id = {row["id"]: row for row in projects_rows}

            # Read transcript files and compactions
            sessions_dir = Path(sessions_dir) if sessions_dir is not None else db_path.parent / "sessions"
            session_transcripts: dict[str, list[dict[str, Any]]] = {}
            session_compactions: dict[str, list[dict[str, Any]]] = {}

            if sessions_dir.is_dir():
                for s_row in sessions_rows:
                    s_id = s_row["id"]
                    jsonl_file = sessions_dir / f"{s_id}.jsonl"
                    if jsonl_file.is_file():
                        msgs = []
                        comps = []
                        try:
                            with open(jsonl_file, "r", encoding="utf-8") as f:
                                for line in f:
                                    line = line.strip()
                                    if not line:
                                        continue
                                    try:
                                        obj = json.loads(line)
                                    except Exception:
                                        continue
                                    if obj.get("type") == "message" and "message" in obj:
                                        raw_msg = obj["message"]
                                        blocks = raw_msg.get("blocks", [])
                                        meta = raw_msg.get("meta", {}) or {}
                                        content = ""
                                        thinking = None
                                        if raw_msg.get("role") == "tool":
                                            tool_call_block = next((b for b in blocks if b.get("type") == "tool_call"), {})
                                            content = tool_call_block.get("text", "")
                                        else:
                                            text_parts = [b.get("text", "") for b in blocks if b.get("type") == "text"]
                                            content = "".join(text_parts)
                                            thinking_parts = [b.get("text", "") for b in blocks if b.get("type") == "thinking"]
                                            if thinking_parts:
                                                thinking = "".join(thinking_parts)

                                        msg = {
                                            "id": raw_msg.get("id"),
                                            "role": raw_msg.get("role"),
                                            "content": content,
                                            "createdAt": raw_msg.get("createdAt") or raw_msg.get("created_at"),
                                            "status": meta.get("status", "complete"),
                                            "isError": bool(raw_msg.get("isError") or raw_msg.get("is_error")),
                                        }
                                        if raw_msg.get("toolName") or raw_msg.get("tool_name"):
                                            msg["toolName"] = raw_msg.get("toolName") or raw_msg.get("tool_name")
                                        if thinking:
                                            msg["thinking"] = thinking
                                        if meta.get("modelId"):
                                            msg["modelId"] = meta["modelId"]
                                        if meta.get("providerId"):
                                            msg["providerId"] = meta["providerId"]
                                        if meta.get("usage"):
                                            msg["usage"] = meta["usage"]
                                        if meta.get("turnId"):
                                            msg["turnId"] = meta["turnId"]
                                        msgs.append(msg)
                                    elif obj.get("type") == "compaction" and "compaction" in obj:
                                        comps.append(obj["compaction"])
                            session_transcripts[s_id] = msgs
                            session_compactions[s_id] = comps
                        except Exception:
                            pass

            # Fallback messages from SQLite messages table if not in jsonl
            for m_row in messages_rows:
                s_id = m_row["session_id"]
                if s_id not in session_transcripts:
                    session_transcripts[s_id] = []
                if not any(m["id"] == m_row["id"] for m in session_transcripts[s_id]):
                    msg = {
                        "id": m_row["id"],
                        "role": m_row["role"],
                        "content": m_row["text"] or "",
                        "createdAt": str(m_row["created_at"]),
                        "status": "complete",
                        "isError": bool(m_row["is_error"]),
                        "turnId": m_row["turn_id"],
                    }
                    if m_row["tool_name"]:
                        msg["toolName"] = m_row["tool_name"]
                    session_transcripts[s_id].append(msg)

            # --- Stage: PROJECTS ---
            if fault_injector:
                fault_injector("PROJECTS", "before")

            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS project_groups (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    primary_path TEXT NOT NULL,
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL,
                    pinned INTEGER NOT NULL DEFAULT 0,
                    last_opened_at_ms INTEGER NOT NULL,
                    detached_paths_json TEXT NOT NULL DEFAULT '[]'
                );
                CREATE TABLE IF NOT EXISTS project_group_roots (
                    group_id TEXT NOT NULL REFERENCES project_groups(id) ON DELETE CASCADE,
                    path TEXT NOT NULL,
                    name TEXT NOT NULL,
                    position INTEGER NOT NULL,
                    PRIMARY KEY (group_id, path),
                    UNIQUE (group_id, position)
                );
                CREATE TABLE IF NOT EXISTS project_group_settings (
                    group_id TEXT PRIMARY KEY REFERENCES project_groups(id) ON DELETE CASCADE,
                    memory_json TEXT NOT NULL,
                    instructions TEXT NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS project_group_session_roots (
                    path TEXT PRIMARY KEY
                );
                """
            )
            for p in projects_rows:
                p_path = str(Path(p["path"]).expanduser().resolve(strict=False))
                group_id = f"group_{p['id']}"
                created_ms = _normalize_timestamp_ms(p["created_at"])
                last_opened_ms = _normalize_timestamp_ms(p["last_opened_at"])
                conn.execute(
                    """
                    INSERT OR REPLACE INTO project_groups
                    (id, name, primary_path, created_at_ms, updated_at_ms, pinned, last_opened_at_ms, detached_paths_json)
                    VALUES (?, ?, ?, ?, ?, ?, ?, '[]')
                    """,
                    (group_id, p["name"], p_path, created_ms, last_opened_ms, int(bool(p["pinned"])), last_opened_ms),
                )
                conn.execute(
                    """
                    INSERT OR REPLACE INTO project_group_roots (group_id, path, name, position)
                    VALUES (?, ?, ?, 0)
                    """,
                    (group_id, p_path, p["name"]),
                )
                conn.execute(
                    """
                    INSERT OR REPLACE INTO project_group_settings (group_id, memory_json, instructions, updated_at_ms)
                    VALUES (?, ?, '', ?)
                    """,
                    (group_id, json.dumps({"content": "", "entries": [], "updatedAt": 0}), last_opened_ms),
                )
                conn.execute(
                    "INSERT OR IGNORE INTO project_group_session_roots (path) VALUES (?)",
                    (p_path,),
                )

            conn.execute(
                "UPDATE migration_checkpoints SET stage = 'PROJECTS', updated_at_ms = ? WHERE migration_id = ?",
                (int(time.time() * 1000), migration_id),
            )
            conn.commit()

            if fault_injector:
                fault_injector("PROJECTS", "after")

            # --- Stage: SESSIONS ---
            if fault_injector:
                fault_injector("SESSIONS", "before")

            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS sessions_py (
                    id TEXT PRIMARY KEY,
                    project_root TEXT NOT NULL,
                    title TEXT NOT NULL,
                    status TEXT NOT NULL,
                    mode TEXT NOT NULL DEFAULT 'agent',
                    permission_mode TEXT NOT NULL DEFAULT 'inherit',
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL,
                    deleted_at_ms INTEGER DEFAULT NULL
                );
                """
            )
            for s in sessions_rows:
                s_id = s["id"]
                p_id = s["project_id"]
                if p_id and p_id in project_by_id:
                    project_root = str(Path(project_by_id[p_id]["path"]).expanduser().resolve(strict=False))
                else:
                    project_root = str(db_path.parent)

                deleted_at = s["deleted_at"] if "deleted_at" in s.keys() else None
                status = "deleted" if deleted_at else "active"
                mode = s["mode"] if "mode" in s.keys() and s["mode"] else "agent"
                perm_mode = s["permission_mode"] if "permission_mode" in s.keys() and s["permission_mode"] else "inherit"
                c_ms = _normalize_timestamp_ms(s["created_at"])
                u_ms = _normalize_timestamp_ms(s["updated_at"])
                d_ms = _normalize_timestamp_ms(deleted_at) if deleted_at else None

                conn.execute(
                    """
                    INSERT OR REPLACE INTO sessions_py
                    (id, project_root, title, status, mode, permission_mode, created_at_ms, updated_at_ms, deleted_at_ms)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (s_id, project_root, s["title"] or "Untitled session", status, mode, perm_mode, c_ms, u_ms, d_ms),
                )

            conn.execute(
                "UPDATE migration_checkpoints SET stage = 'SESSIONS', updated_at_ms = ? WHERE migration_id = ?",
                (int(time.time() * 1000), migration_id),
            )
            conn.commit()

            if fault_injector:
                fault_injector("SESSIONS", "after")

            # Preserve isolated-session registry rows before the Rust tables
            # are replaced. The directories and branches remain user data.
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS worktrees_py (
                    id TEXT PRIMARY KEY,
                    session_id TEXT REFERENCES sessions_py(id) ON DELETE SET NULL,
                    delegation_id TEXT,
                    path TEXT NOT NULL UNIQUE,
                    common_dir TEXT NOT NULL,
                    prefix TEXT NOT NULL DEFAULT '',
                    branch TEXT NOT NULL,
                    owner_branch TEXT NOT NULL,
                    status TEXT NOT NULL,
                    setup_status TEXT,
                    setup_log TEXT,
                    port_base INTEGER,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE UNIQUE INDEX IF NOT EXISTS idx_worktrees_py_session_delegation
                    ON worktrees_py(session_id, IFNULL(delegation_id, '')) WHERE session_id IS NOT NULL;
                CREATE TABLE IF NOT EXISTS worktree_setup_commands_py (
                    project_path TEXT PRIMARY KEY,
                    command TEXT NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                );
                """
            )
            for worktree in worktree_rows:
                columns = set(worktree.keys())
                session_id = worktree["session_id"] if "session_id" in columns else None
                if session_id is not None and not any(row["id"] == session_id for row in sessions_rows):
                    session_id = None
                status = worktree["status"] if "status" in columns else "active"
                if status not in {"creating", "active", "conflict", "merged", "missing"}:
                    status = "missing"
                setup_status = worktree["setup_status"] if "setup_status" in columns else None
                if setup_status not in {None, "none", "running", "ok", "failed"}:
                    setup_status = None
                conn.execute(
                    """INSERT OR REPLACE INTO worktrees_py(
                        id, session_id, delegation_id, path, common_dir, prefix, branch,
                        owner_branch, status, setup_status, setup_log, port_base, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        worktree["id"], session_id, worktree["delegation_id"] if "delegation_id" in columns else None,
                        worktree["path"], worktree["common_dir"], worktree["prefix"] if "prefix" in columns else "",
                        worktree["branch"], worktree["owner_branch"], status, setup_status,
                        worktree["setup_log"] if "setup_log" in columns else None,
                        worktree["port_base"] if "port_base" in columns else None,
                        _normalize_timestamp_ms(worktree["created_at"] if "created_at" in columns else None),
                        _normalize_timestamp_ms(worktree["updated_at"] if "updated_at" in columns else None),
                    ),
                )
            for project in projects_rows:
                if "worktree_setup_command" in project.keys() and project["worktree_setup_command"]:
                    conn.execute(
                        "INSERT OR REPLACE INTO worktree_setup_commands_py(project_path, command, updated_at_ms) VALUES (?, ?, ?)",
                        (str(Path(project["path"]).expanduser().resolve(strict=False)), str(project["worktree_setup_command"]), now_ms),
                    )
            conn.commit()

            # --- Stage: TURNS ---
            if fault_injector:
                fault_injector("TURNS", "before")

            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS turns_py (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL REFERENCES sessions_py(id),
                    task_id TEXT,
                    runtime_generation INTEGER NOT NULL,
                    owner TEXT NOT NULL,
                    lease_token TEXT NOT NULL UNIQUE,
                    lease_expires_at_ms INTEGER NOT NULL,
                    status TEXT NOT NULL,
                    proposal_hash TEXT,
                    result_json TEXT,
                    usage_json TEXT,
                    notification_json TEXT,
                    error_code TEXT,
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS turn_usage (
                    turn_id TEXT PRIMARY KEY REFERENCES turns_py(id),
                    usage_json TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS turn_notifications (
                    turn_id TEXT PRIMARY KEY REFERENCES turns_py(id),
                    notification_json TEXT NOT NULL,
                    read_at INTEGER
                );
                """
            )
            migrated_turns = set()
            for t in turns_rows:
                t_id = t["id"]
                s_id = t["session_id"]
                status = "aborted" if t["status"] == "running" else t["status"]
                err = "TURN_ABORTED" if t["status"] == "running" else (t["error_code"] or "")
                s_ms = _normalize_timestamp_ms(t["started_at"])
                e_ms = _normalize_timestamp_ms(t["ended_at"] or t["started_at"])
                usage_json = t["usage_json"] if "usage_json" in t.keys() and t["usage_json"] else None
                lease_tok = f"migrated_{t_id}"

                conn.execute(
                    """
                    INSERT OR REPLACE INTO turns_py
                    (id, session_id, task_id, runtime_generation, owner, lease_token, lease_expires_at_ms,
                     status, proposal_hash, result_json, usage_json, notification_json, error_code,
                     created_at_ms, updated_at_ms)
                    VALUES (?, ?, '', 1, 'electron-main', ?, 0, ?, NULL, NULL, ?, NULL, ?, ?, ?)
                    """,
                    (t_id, s_id, lease_tok, status, usage_json, err, s_ms, e_ms),
                )
                if usage_json:
                    conn.execute("INSERT OR REPLACE INTO turn_usage VALUES (?, ?)", (t_id, usage_json))
                if "notification_json" in t.keys() and t["notification_json"]:
                    conn.execute(
                        "INSERT OR REPLACE INTO turn_notifications(turn_id, notification_json) VALUES (?, ?)",
                        (t_id, t["notification_json"]),
                    )
                migrated_turns.add(t_id)

            # Ensure every session with messages has at least one turn
            for s_id, msgs in session_transcripts.items():
                if msgs and not any(t["session_id"] == s_id for t in turns_rows):
                    synthetic_turn_id = f"turn_migrated_{s_id}"
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO turns_py
                        (id, session_id, task_id, runtime_generation, owner, lease_token, lease_expires_at_ms,
                         status, created_at_ms, updated_at_ms)
                        VALUES (?, ?, '', 1, 'electron-main', ?, 0, 'completed', ?, ?)
                        """,
                        (synthetic_turn_id, s_id, f"migrated_{synthetic_turn_id}", now_ms, now_ms),
                    )
                    migrated_turns.add(synthetic_turn_id)

            conn.execute(
                "UPDATE migration_checkpoints SET stage = 'TURNS', updated_at_ms = ? WHERE migration_id = ?",
                (int(time.time() * 1000), migration_id),
            )
            conn.commit()

            if fault_injector:
                fault_injector("TURNS", "after")

            # --- Stage: TRANSCRIPTS ---
            if fault_injector:
                fault_injector("TRANSCRIPTS", "before")

            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS turn_messages (
                    turn_id TEXT NOT NULL REFERENCES turns_py(id),
                    sequence INTEGER NOT NULL,
                    message_json TEXT NOT NULL,
                    PRIMARY KEY (turn_id, sequence)
                );
                """
            )
            for s_id, msgs in session_transcripts.items():
                default_turn = f"turn_migrated_{s_id}" if f"turn_migrated_{s_id}" in migrated_turns else None
                if not default_turn:
                    session_turn_rows = conn.execute(
                        "SELECT id FROM turns_py WHERE session_id = ? ORDER BY created_at_ms ASC LIMIT 1",
                        (s_id,),
                    ).fetchall()
                    if session_turn_rows:
                        default_turn = session_turn_rows[0][0]
                    else:
                        default_turn = f"turn_migrated_{s_id}"
                        conn.execute(
                            """
                            INSERT OR IGNORE INTO turns_py
                            (id, session_id, task_id, runtime_generation, owner, lease_token, lease_expires_at_ms,
                             status, created_at_ms, updated_at_ms)
                            VALUES (?, ?, '', 1, 'electron-main', ?, 0, 'completed', ?, ?)
                            """,
                            (default_turn, s_id, f"migrated_{default_turn}", now_ms, now_ms),
                        )

                turn_seq: dict[str, int] = {}
                for msg in msgs:
                    target_turn = msg.get("turnId") if msg.get("turnId") in migrated_turns else default_turn
                    seq = turn_seq.get(target_turn, 0)
                    turn_seq[target_turn] = seq + 1
                    conn.execute(
                        "INSERT OR REPLACE INTO turn_messages(turn_id, sequence, message_json) VALUES (?, ?, ?)",
                        (target_turn, seq, json.dumps(msg, sort_keys=True, separators=(",", ":"))),
                    )

            conn.execute(
                "UPDATE migration_checkpoints SET stage = 'TRANSCRIPTS', updated_at_ms = ? WHERE migration_id = ?",
                (int(time.time() * 1000), migration_id),
            )
            conn.commit()

            if fault_injector:
                fault_injector("TRANSCRIPTS", "after")

            # --- Stage: CONTEXT ---
            if fault_injector:
                fault_injector("CONTEXT", "before")

            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS session_compactions (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL REFERENCES sessions_py(id) ON DELETE CASCADE,
                    summary TEXT NOT NULL,
                    first_kept_message_id TEXT,
                    through_message_id TEXT NOT NULL,
                    tokens_before INTEGER NOT NULL,
                    usage_json TEXT,
                    retained_tail_json TEXT,
                    details_json TEXT,
                    provider_id TEXT,
                    model_id TEXT,
                    created_at_ms INTEGER NOT NULL,
                    sequence INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_session_compactions_session ON session_compactions(session_id, sequence);
                """
            )
            for s_id, comps in session_compactions.items():
                for seq, c in enumerate(comps):
                    c_id = c.get("id") or f"comp_{s_id}_{seq}"
                    usage_j = json.dumps(c["usage"]) if c.get("usage") else None
                    tail_j = json.dumps(c["retainedTail"] or c.get("retained_tail")) if (c.get("retainedTail") or c.get("retained_tail")) else None
                    det_j = json.dumps(c["details"]) if c.get("details") else None
                    c_ms = _normalize_timestamp_ms(c.get("createdAt") or c.get("created_at"))

                    conn.execute(
                        """
                        INSERT OR REPLACE INTO session_compactions
                        (id, session_id, summary, first_kept_message_id, through_message_id, tokens_before,
                         usage_json, retained_tail_json, details_json, provider_id, model_id, created_at_ms, sequence)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            c_id, s_id, c.get("summary", ""),
                            c.get("firstKeptMessageId") or c.get("first_kept_message_id"),
                            c.get("throughMessageId") or c.get("through_message_id") or "",
                            int(c.get("tokensBefore") or c.get("tokens_before") or 0),
                            usage_j, tail_j, det_j,
                            c.get("providerId") or c.get("provider_id"),
                            c.get("modelId") or c.get("model_id"),
                            c_ms, seq,
                        ),
                    )

            conn.execute(
                "UPDATE migration_checkpoints SET stage = 'CONTEXT', updated_at_ms = ? WHERE migration_id = ?",
                (int(time.time() * 1000), migration_id),
            )
            conn.commit()

            if fault_injector:
                fault_injector("CONTEXT", "after")

            # --- Stage: EXECUTIONS ---
            if fault_injector:
                fault_injector("EXECUTIONS", "before")

            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS plan_approvals_py (
                    request_id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL REFERENCES sessions_py(id) ON DELETE CASCADE,
                    turn_id TEXT NOT NULL,
                    tool_call_id TEXT NOT NULL UNIQUE,
                    kind TEXT NOT NULL DEFAULT 'plan' CHECK (kind IN ('plan', 'goal')),
                    plan_json TEXT NOT NULL,
                    title TEXT NOT NULL DEFAULT '',
                    question TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL,
                    action TEXT,
                    target_permission_mode TEXT,
                    feedback TEXT,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    expires_at INTEGER,
                    resolved_at INTEGER,
                    error_code TEXT,
                    artifact_relative_path TEXT,
                    artifact_sha256 TEXT,
                    artifact_size_bytes INTEGER,
                    version INTEGER NOT NULL DEFAULT 1,
                    execution_id TEXT UNIQUE,
                    execution_state TEXT
                );
                CREATE TABLE IF NOT EXISTS scheduled_tasks_py (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    prompt TEXT NOT NULL,
                    cadence TEXT NOT NULL DEFAULT 'manual',
                    enabled INTEGER NOT NULL DEFAULT 1,
                    project_id INTEGER,
                    config_json TEXT NOT NULL DEFAULT '{}',
                    last_run_at INTEGER,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS task_runs_py (
                    id TEXT PRIMARY KEY,
                    task_id TEXT NOT NULL,
                    session_id TEXT,
                    status TEXT NOT NULL DEFAULT 'running',
                    error_code TEXT,
                    started_at INTEGER NOT NULL,
                    ended_at INTEGER
                );
                """
            )
            for p in plan_rows:
                status = "interrupted" if p["status"] == "pending" else p["status"]
                err = "PLAN_APPROVAL_INTERRUPTED" if p["status"] == "pending" else p["error_code"]
                conn.execute(
                    """
                    INSERT OR REPLACE INTO plan_approvals_py
                    (request_id, session_id, turn_id, tool_call_id, kind, plan_json, title, question,
                     status, action, target_permission_mode, feedback, created_at, updated_at,
                     expires_at, resolved_at, error_code, version)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        p["request_id"], p["session_id"], p["turn_id"], p["tool_call_id"],
                        p["kind"] if "kind" in p.keys() else "plan",
                        p["plan_json"], p["title"] or "", p["question"] or "",
                        status, p["action"], p["target_permission_mode"], p["feedback"],
                        p["created_at"], p["updated_at"], p["expires_at"],
                        p["resolved_at"] or now_ms, err, p["version"],
                    ),
                )

            for t in task_rows:
                conn.execute(
                    """
                    INSERT OR REPLACE INTO scheduled_tasks_py
                    (id, title, prompt, cadence, enabled, project_id, config_json, last_run_at, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        t["id"], t["title"], t["prompt"], t["cadence"], t["enabled"],
                        t["project_id"], t["config_json"], t["last_run_at"], t["created_at"], t["updated_at"],
                    ),
                )

            for r in run_rows:
                status = "aborted" if r["status"] == "running" else r["status"]
                conn.execute(
                    """
                    INSERT OR REPLACE INTO task_runs_py
                    (id, task_id, session_id, status, error_code, started_at, ended_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (r["id"], r["task_id"], r["session_id"], status, r["error_code"], r["started_at"], r["ended_at"]),
                )

            conn.execute(
                "UPDATE migration_checkpoints SET stage = 'EXECUTIONS', updated_at_ms = ? WHERE migration_id = ?",
                (int(time.time() * 1000), migration_id),
            )
            conn.commit()

            if fault_injector:
                fault_injector("EXECUTIONS", "after")

            # --- Stage: SETTINGS ---
            if fault_injector:
                fault_injector("SETTINGS", "before")

            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS kv_py (
                    ns TEXT NOT NULL,
                    key TEXT NOT NULL,
                    value_json TEXT NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (ns, key)
                );
                """
            )
            for k in kv_rows:
                conn.execute(
                    "INSERT OR REPLACE INTO kv_py (ns, key, value_json, updated_at) VALUES (?, ?, ?, ?)",
                    (k["ns"], k["key"], k["value_json"], k["updated_at"]),
                )

            conn.execute(
                "UPDATE migration_checkpoints SET stage = 'SETTINGS', updated_at_ms = ? WHERE migration_id = ?",
                (int(time.time() * 1000), migration_id),
            )
            conn.commit()

            if fault_injector:
                fault_injector("SETTINGS", "after")

            # --- Stage: PROVIDERS ---
            if fault_injector:
                fault_injector("PROVIDERS", "before")

            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS providers_py (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    vendor_key TEXT NOT NULL DEFAULT 'custom',
                    base_url TEXT,
                    api_style TEXT,
                    auth_kind TEXT NOT NULL DEFAULT 'api_key_and_base_url',
                    secret_ref TEXT,
                    models_json TEXT NOT NULL DEFAULT '[]',
                    default_model_id TEXT,
                    config_json TEXT NOT NULL DEFAULT '{}',
                    enabled INTEGER NOT NULL DEFAULT 1,
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                );
                """
            )

            models_by_provider: dict[str, list[dict[str, Any]]] = {}
            for m in models_rows:
                pid = m["provider_id"]
                if pid not in models_by_provider:
                    models_by_provider[pid] = []
                caps = []
                if "capabilities_json" in m.keys() and m["capabilities_json"]:
                    try:
                        caps = json.loads(m["capabilities_json"])
                    except Exception:
                        caps = []
                models_by_provider[pid].append({
                    "id": m["model_id"],
                    "name": m["display_name"],
                    "contextWindow": m["context_window"] if "context_window" in m.keys() else None,
                    "maxOutputTokens": m["max_output_tokens"] if "max_output_tokens" in m.keys() else None,
                    "capabilities": caps,
                })

            for p in providers_rows:
                p_id = p["id"]
                p_models = models_by_provider.get(p_id, [])
                if not p_models and "config_json" in p.keys() and p["config_json"]:
                    try:
                        cfg = json.loads(p["config_json"])
                        if isinstance(cfg.get("models"), list):
                            p_models = cfg["models"]
                    except Exception:
                        pass
                models_j = json.dumps(p_models, sort_keys=True, separators=(",", ":"))
                v_key = p["vendor_key"] if "vendor_key" in p.keys() and p["vendor_key"] else "custom"
                b_url = p["base_url"] if "base_url" in p.keys() and p["base_url"] else ""
                api_st = p["api_style"] if "api_style" in p.keys() and p["api_style"] else (
                    p["protocol"] if "protocol" in p.keys() and p["protocol"] else "openai_compatible"
                )
                a_kind = p["auth_kind"] if "auth_kind" in p.keys() and p["auth_kind"] else "api_key_and_base_url"
                s_ref = p["secret_ref"] if "secret_ref" in p.keys() and p["secret_ref"] else (
                    f"secret:provider:{p_id}:api_key" if a_kind != "none" else ""
                )
                def_model = p["default_model_id"] if "default_model_id" in p.keys() and p["default_model_id"] else (
                    p_models[0]["id"] if p_models else ""
                )
                cfg_j = p["config_json"] if "config_json" in p.keys() and p["config_json"] else "{}"
                en = int(bool(p["enabled"])) if "enabled" in p.keys() else 1
                c_ms = _normalize_timestamp_ms(p["created_at"]) if "created_at" in p.keys() else now_ms
                u_ms = _normalize_timestamp_ms(p["updated_at"]) if "updated_at" in p.keys() else now_ms

                conn.execute(
                    """
                    INSERT OR REPLACE INTO providers_py
                    (id, name, vendor_key, base_url, api_style, auth_kind, secret_ref, models_json,
                     default_model_id, config_json, enabled, created_at_ms, updated_at_ms)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (p_id, p["name"], v_key, b_url, api_st, a_kind, s_ref, models_j, def_model, cfg_j, en, c_ms, u_ms),
                )

            conn.execute(
                "UPDATE migration_checkpoints SET stage = 'PROVIDERS', updated_at_ms = ? WHERE migration_id = ?",
                (int(time.time() * 1000), migration_id),
            )
            conn.commit()

            if fault_injector:
                fault_injector("PROVIDERS", "after")

            # --- Stage: EXTENSIONS ---
            if fault_injector:
                fault_injector("EXTENSIONS", "before")

            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS credentials_py (
                    id TEXT PRIMARY KEY,
                    credential_type TEXT NOT NULL DEFAULT 'user',
                    purpose TEXT NOT NULL,
                    secret_ref TEXT NOT NULL,
                    description TEXT NOT NULL DEFAULT '',
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS mcp_servers_py (
                    id TEXT PRIMARY KEY,
                    label TEXT NOT NULL,
                    transport TEXT NOT NULL,
                    command TEXT NOT NULL DEFAULT '',
                    args_json TEXT NOT NULL DEFAULT '[]',
                    env_json TEXT NOT NULL DEFAULT '{}',
                    url TEXT NOT NULL DEFAULT '',
                    headers_json TEXT NOT NULL DEFAULT '{}',
                    timeout_seconds INTEGER NOT NULL DEFAULT 0,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    scope_json TEXT NOT NULL DEFAULT '{}',
                    description TEXT NOT NULL DEFAULT '',
                    level TEXT NOT NULL DEFAULT 'global',
                    project_path TEXT NOT NULL DEFAULT '',
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                );
                """
            )

            # Migrate credentials from secrets_meta (non-provider)
            for sm in secrets_meta_rows:
                owner_kind = sm["owner_kind"] if "owner_kind" in sm.keys() and sm["owner_kind"] else "user"
                if owner_kind != "provider":
                    cred_id = sm["owner_id"] if "owner_id" in sm.keys() and sm["owner_id"] else sm["secret_ref"]
                    cred_type = owner_kind
                    purpose = sm["kind"] if "kind" in sm.keys() and sm["kind"] else "default"
                    s_ref = sm["secret_ref"]
                    desc = f"Migrated {owner_kind} credential"
                    up_ms = _normalize_timestamp_ms(sm["updated_at"]) if "updated_at" in sm.keys() else now_ms
                    conn.execute(
                        """
                        INSERT OR REPLACE INTO credentials_py
                        (id, credential_type, purpose, secret_ref, description, created_at_ms, updated_at_ms)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                        """,
                        (cred_id, cred_type, purpose, s_ref, desc, up_ms, up_ms),
                    )

            # Retain pre-existing credentials
            for c in credentials_rows:
                conn.execute(
                    """
                    INSERT OR REPLACE INTO credentials_py
                    (id, credential_type, purpose, secret_ref, description, created_at_ms, updated_at_ms)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (c["id"], c["credential_type"], c["purpose"], c["secret_ref"], c["description"], c["created_at_ms"], c["updated_at_ms"]),
                )

            # Discover and migrate MCP Servers
            enabled_map: dict[str, bool] = {}
            mcp_state_path = db_path.parent / "agent-capabilities" / "mcp.json"
            if mcp_state_path.is_file():
                try:
                    data = json.loads(mcp_state_path.read_text(encoding="utf-8"))
                    for k, v in data.get("values", {}).items():
                        if isinstance(k, str) and k.startswith("{"):
                            try:
                                sk = json.loads(k)
                                if "id" in sk:
                                    enabled_map[sk["id"]] = bool(v)
                            except Exception:
                                pass
                        elif isinstance(k, str):
                            enabled_map[k] = bool(v)
                except Exception:
                    pass

            def insert_mcp_server(
                server_id: str,
                label: str,
                transport: str,
                command: str = "",
                args: list[str] | None = None,
                env: dict[str, str] | None = None,
                url: str = "",
                headers: dict[str, str] | None = None,
                timeout_seconds: int = 0,
                enabled: bool | None = None,
                description: str = "",
                level: str = "global",
                project_path: str = "",
                created_ms: int = now_ms,
                updated_ms: int = now_ms,
            ):
                if not server_id:
                    return
                if enabled is None:
                    enabled = enabled_map.get(server_id, True)
                args_json = json.dumps(args or [], separators=(",", ":"))
                env_json = json.dumps(env or {}, separators=(",", ":"))
                headers_json = json.dumps(headers or {}, separators=(",", ":"))
                conn.execute(
                    """
                    INSERT OR REPLACE INTO mcp_servers_py
                    (id, label, transport, command, args_json, env_json, url, headers_json,
                     timeout_seconds, enabled, scope_json, description, level, project_path,
                     created_at_ms, updated_at_ms)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?)
                    """,
                    (
                        server_id,
                        label or server_id,
                        transport or "stdio",
                        command or "",
                        args_json,
                        env_json,
                        url or "",
                        headers_json,
                        int(timeout_seconds or 0),
                        1 if enabled else 0,
                        description or "",
                        level or "global",
                        project_path or "",
                        created_ms,
                        updated_ms,
                    ),
                )

            # Pre-existing mcp_servers table rows
            for r in mcp_rows:
                insert_mcp_server(
                    server_id=r["id"],
                    label=r["label"],
                    transport=r["transport"],
                    command=r["command"],
                    args=json.loads(r["args_json"]) if "args_json" in r.keys() and r["args_json"] else [],
                    env=json.loads(r["env_json"]) if "env_json" in r.keys() and r["env_json"] else {},
                    url=r["url"] if "url" in r.keys() else "",
                    headers=json.loads(r["headers_json"]) if "headers_json" in r.keys() and r["headers_json"] else {},
                    timeout_seconds=r["timeout_seconds"] if "timeout_seconds" in r.keys() else 0,
                    enabled=bool(r["enabled"]) if "enabled" in r.keys() else None,
                    description=r["description"] if "description" in r.keys() else "",
                    level=r["level"] if "level" in r.keys() else "global",
                    project_path=r["project_path"] if "project_path" in r.keys() else "",
                    created_ms=r["created_at_ms"] if "created_at_ms" in r.keys() else now_ms,
                    updated_ms=r["updated_at_ms"] if "updated_at_ms" in r.keys() else now_ms,
                )

            # Scan for MCP server config files
            search_dirs = [
                (db_path.parent / ".agents" / "servers", "global", ""),
                (db_path.parent / "servers", "global", ""),
            ]
            for p in projects_rows:
                if "path" in p.keys() and p["path"]:
                    search_dirs.append((Path(p["path"]) / ".agents" / "servers", "project", p["path"]))

            for s_dir, s_level, s_proj in search_dirs:
                if s_dir.is_dir():
                    for f in s_dir.glob("*.json"):
                        try:
                            content = json.loads(f.read_text(encoding="utf-8"))
                            s_id = content.get("id") or f.stem
                            insert_mcp_server(
                                server_id=s_id,
                                label=content.get("label") or s_id,
                                transport=content.get("transport") or ("http" if content.get("url") else "stdio"),
                                command=content.get("command") or "",
                                args=content.get("args") or [],
                                env=content.get("env") or {},
                                url=content.get("url") or "",
                                headers=content.get("headers") or {},
                                timeout_seconds=content.get("timeoutSeconds") or content.get("timeout_seconds") or 0,
                                enabled=enabled_map.get(s_id, True),
                                description=content.get("description") or "",
                                level=s_level,
                                project_path=s_proj,
                            )
                        except Exception:
                            # Corrupted or unparseable input handled gracefully
                            pass

            # Also check plugin-contributed MCP servers from plugins/registry.json
            plugin_registry_path = db_path.parent / "plugins" / "registry.json"
            if plugin_registry_path.is_file():
                try:
                    plugins_data = json.loads(plugin_registry_path.read_text(encoding="utf-8"))
                    if isinstance(plugins_data, list):
                        for pl in plugins_data:
                            mcp_contribs = pl.get("mcpServers") or pl.get("contributes", {}).get("mcpServers") or []
                            if isinstance(mcp_contribs, list):
                                for ms in mcp_contribs:
                                    ms_id = ms.get("id")
                                    if ms_id:
                                        insert_mcp_server(
                                            server_id=ms_id,
                                            label=ms.get("label") or ms_id,
                                            transport=ms.get("transport") or ("http" if ms.get("url") else "stdio"),
                                            command=ms.get("command") or "",
                                            args=ms.get("args") or [],
                                            env=ms.get("env") or {},
                                            url=ms.get("url") or "",
                                            headers=ms.get("headers") or {},
                                            timeout_seconds=ms.get("timeoutSeconds") or 0,
                                            enabled=bool(pl.get("enabled", True)),
                                            description=ms.get("description") or f"Contributed by {pl.get('id', 'plugin')}",
                                            level="global",
                                        )
                except Exception:
                    pass

            conn.execute(
                "UPDATE migration_checkpoints SET stage = 'EXTENSIONS', updated_at_ms = ? WHERE migration_id = ?",
                (int(time.time() * 1000), migration_id),
            )
            conn.commit()

            if fault_injector:
                fault_injector("EXTENSIONS", "after")

            # --- Stage: FINALIZE ---
            if fault_injector:
                fault_injector("FINALIZE", "before")

            # Drop old tables and rename new tables into final names
            conn.executescript(
                """
                PRAGMA foreign_keys = OFF;
                DROP TABLE IF EXISTS messages_fts;
                DROP TABLE IF EXISTS messages;
                DROP TABLE IF EXISTS turn_queue;
                DROP TABLE IF EXISTS notifications;
                DROP TABLE IF EXISTS session_import_origins;
                DROP TABLE IF EXISTS session_todo;
                DROP TABLE IF EXISTS message_revisions;
                DROP TABLE IF EXISTS secrets_meta;
                DROP TABLE IF EXISTS audit_log;
                DROP TABLE IF EXISTS worktrees;
                DROP TABLE IF EXISTS worktree_setup_commands;
                DROP TABLE IF EXISTS projects;
                DROP TABLE IF EXISTS models;
                -- Replace kv
                DROP TABLE IF EXISTS kv;
                ALTER TABLE kv_py RENAME TO kv;

                -- Replace providers
                DROP TABLE IF EXISTS providers;
                ALTER TABLE providers_py RENAME TO providers;

                -- Replace sessions
                DROP TABLE IF EXISTS sessions;
                ALTER TABLE sessions_py RENAME TO sessions;

                -- Replace isolated-session registry
                ALTER TABLE worktrees_py RENAME TO worktrees;
                ALTER TABLE worktree_setup_commands_py RENAME TO worktree_setup_commands;

                -- Replace turns
                DROP TABLE IF EXISTS turns;
                ALTER TABLE turns_py RENAME TO turns;

                -- Replace plan_approvals
                DROP TABLE IF EXISTS plan_approvals;
                ALTER TABLE plan_approvals_py RENAME TO plan_approvals;

                -- Replace scheduled_tasks
                DROP TABLE IF EXISTS scheduled_tasks;
                ALTER TABLE scheduled_tasks_py RENAME TO scheduled_tasks;

                -- Replace task_runs
                DROP TABLE IF EXISTS task_runs;
                ALTER TABLE task_runs_py RENAME TO task_runs;

                -- Replace credentials
                DROP TABLE IF EXISTS credentials;
                ALTER TABLE credentials_py RENAME TO credentials;

                -- Replace mcp_servers
                DROP TABLE IF EXISTS mcp_servers;
                ALTER TABLE mcp_servers_py RENAME TO mcp_servers;

                -- Standard Python Host support tables
                CREATE TABLE IF NOT EXISTS capability_grants (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL REFERENCES sessions(id),
                    project_root TEXT NOT NULL,
                    capability TEXT NOT NULL,
                    capability_class TEXT NOT NULL,
                    revoked INTEGER NOT NULL DEFAULT 0,
                    created_at_ms INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS events (
                    revision INTEGER PRIMARY KEY AUTOINCREMENT,
                    event_id TEXT NOT NULL UNIQUE,
                    type TEXT NOT NULL,
                    session_id TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    terminal INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS idempotency (
                    session_id TEXT NOT NULL,
                    idempotency_key TEXT NOT NULL,
                    request_hash TEXT NOT NULL,
                    result_json TEXT NOT NULL,
                    PRIMARY KEY (session_id, idempotency_key)
                );
                CREATE TABLE IF NOT EXISTS tasks (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL REFERENCES sessions(id),
                    turn_id TEXT NOT NULL REFERENCES turns(id),
                    parent_tool_call_id TEXT NOT NULL,
                    runtime_generation INTEGER NOT NULL,
                    owner TEXT NOT NULL,
                    lease_token TEXT NOT NULL UNIQUE,
                    lease_expires_at_ms INTEGER NOT NULL,
                    status TEXT NOT NULL,
                    report TEXT NOT NULL DEFAULT '',
                    error_code TEXT NOT NULL DEFAULT '',
                    proposal_hash TEXT,
                    UNIQUE(turn_id, parent_tool_call_id)
                );
                CREATE TABLE IF NOT EXISTS workspace_snapshots (
                    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                    path TEXT NOT NULL,
                    tag TEXT NOT NULL,
                    content BLOB NOT NULL,
                    sha256 TEXT NOT NULL,
                    seen_lines_json TEXT,
                    created_at_ms INTEGER NOT NULL,
                    PRIMARY KEY (session_id, path, tag)
                );
                -- credentials and mcp_servers replaced from staging above
                CREATE TABLE IF NOT EXISTS host_migrations (
                    migration_id TEXT PRIMARY KEY,
                    completed_at_ms INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS todo_snapshots (
                    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
                    revision INTEGER NOT NULL DEFAULT 0,
                    updated_at INTEGER NOT NULL DEFAULT 0,
                    todos_json TEXT NOT NULL DEFAULT '[]'
                );

                -- Indexes
                CREATE INDEX IF NOT EXISTS idx_sessions_deleted ON sessions(deleted_at_ms) WHERE deleted_at_ms IS NOT NULL;
                CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
                CREATE INDEX IF NOT EXISTS idx_plan_approvals_session ON plan_approvals(session_id, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_plan_approvals_pending ON plan_approvals(status, created_at DESC);
                CREATE UNIQUE INDEX IF NOT EXISTS idx_plan_approvals_one_pending_session ON plan_approvals(session_id) WHERE status = 'pending';
                CREATE INDEX IF NOT EXISTS idx_plan_approvals_execution_queue ON plan_approvals(execution_state, created_at DESC) WHERE execution_state IN ('queued', 'running');
                CREATE INDEX IF NOT EXISTS idx_task_runs ON task_runs(task_id, started_at DESC);
                CREATE UNIQUE INDEX IF NOT EXISTS idx_worktrees_session_delegation
                    ON worktrees(session_id, IFNULL(delegation_id, '')) WHERE session_id IS NOT NULL;
                CREATE UNIQUE INDEX IF NOT EXISTS idx_worktrees_port_base
                    ON worktrees(port_base) WHERE port_base IS NOT NULL;
                CREATE INDEX IF NOT EXISTS idx_worktrees_orphans
                    ON worktrees(updated_at) WHERE session_id IS NULL;

                PRAGMA foreign_keys = ON;
                """
            )

            # The old tables are replaced below, but their user-visible state
            # must be represented by Python-owned rows before they disappear.
            todos_by_session: dict[str, list[dict[str, Any]]] = {}
            for row in todo_rows:
                session_id = str(row["session_id"])
                todos_by_session.setdefault(session_id, []).append({
                    "content": str(row["content"]),
                    "status": str(row["status"]),
                    "priority": str(row["priority"] or "medium"),
                })
            for session_id, todos in todos_by_session.items():
                session = conn.execute(
                    "SELECT id FROM sessions WHERE id = ?",
                    (session_id,),
                ).fetchone()
                if session is None:
                    continue
                updated_at = max(
                    (_normalize_timestamp_ms(row["updated_at"]) for row in todo_rows if row["session_id"] == session_id),
                    default=0,
                )
                conn.execute(
                    "INSERT OR REPLACE INTO todo_snapshots(session_id, revision, updated_at, todos_json) VALUES (?, ?, ?, ?)",
                    (
                        session_id,
                        1,
                        updated_at,
                        json.dumps(todos, sort_keys=True, separators=(",", ":")),
                    ),
                )

            for row in notification_rows:
                turn_id = str(row["turn_id"] or "")
                if not turn_id or conn.execute("SELECT 1 FROM turns WHERE id = ?", (turn_id,)).fetchone() is None:
                    continue
                payload = {
                    "id": str(row["id"]),
                    "kind": str(row["kind"]),
                    "sessionId": str(row["session_id"]),
                    "sessionTitle": str(row["session_title"]),
                    "turnId": turn_id,
                    "errorCode": row["error_code"],
                    "createdAt": _normalize_timestamp_ms(row["created_at"]),
                }
                conn.execute(
                    "INSERT OR REPLACE INTO turn_notifications(turn_id, notification_json, read_at) VALUES (?, ?, ?)",
                    (turn_id, json.dumps(payload, sort_keys=True, separators=(",", ":")), row["read_at"]),
                )
            conn.execute(f"PRAGMA user_version = {PYTHON_SCHEMA_VERSION}")
            conn.execute(
                "INSERT OR REPLACE INTO host_migrations(migration_id, completed_at_ms) VALUES ('rust-db-upgrade-v1', ?)",
                (int(time.time() * 1000),),
            )
            conn.execute(
                "UPDATE migration_checkpoints SET stage = 'COMPLETE', completed = 1, updated_at_ms = ? WHERE migration_id = ?",
                (int(time.time() * 1000), migration_id),
            )
            conn.commit()

            if fault_injector:
                fault_injector("FINALIZE", "after")

            # Collect inventory verification
            migrated_projects = [
                row[0] for row in conn.execute("SELECT id FROM project_groups").fetchall()
            ]
            migrated_sessions = [
                row[0] for row in conn.execute("SELECT id FROM sessions").fetchall()
            ]
            migrated_providers = [
                row[0] for row in conn.execute("SELECT id FROM providers").fetchall()
            ]
            kv_count = conn.execute("SELECT COUNT(*) FROM kv").fetchone()[0]
            msg_count = conn.execute("SELECT COUNT(*) FROM turn_messages").fetchone()[0]
            comp_count = conn.execute("SELECT COUNT(*) FROM session_compactions").fetchone()[0]
            turn_count = conn.execute("SELECT COUNT(*) FROM turns").fetchone()[0]

            migrated_mcp = [
                row[0] for row in conn.execute("SELECT id FROM mcp_servers").fetchall()
            ]
            cred_count = conn.execute("SELECT COUNT(*) FROM credentials").fetchone()[0]

            return {
                "sourceVersion": version,
                "backupPath": str(backup_path),
                "projects": {"count": len(migrated_projects), "ids": migrated_projects},
                "sessions": {"count": len(migrated_sessions), "ids": migrated_sessions},
                "providers": {"count": len(migrated_providers), "ids": migrated_providers},
                "settings": {"count": kv_count},
                "mcpServers": {"count": len(migrated_mcp), "ids": migrated_mcp},
                "credentials": {"count": cred_count},
                "messages": {"count": msg_count},
                "compactions": {"count": comp_count},
                "turns": {"count": turn_count},
                "status": "complete",
            }
        except Exception:
            conn.close()
            # Explicit rollback contract: restore source database from verified backup
            if "backup_path" in locals() and backup_path.exists():
                restore_from_backup(db_path, backup_path)
            raise
        finally:
            try:
                conn.close()
            except Exception:
                pass
