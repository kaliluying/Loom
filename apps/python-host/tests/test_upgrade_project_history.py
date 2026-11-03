import json
import shutil
import sqlite3
import pytest
from pathlib import Path
from pi_host.store import HostStore
from pi_host.upgrade import (
    DatabaseLock,
    SUPPORTED_RUST_VERSIONS,
    PYTHON_SCHEMA_VERSION,
    is_rust_database,
    upgrade_rust_database,
)


def create_mock_rust_v27_database(root: Path) -> Path:
    db_path = root / "loom.sqlite"
    sessions_dir = root / "sessions"
    sessions_dir.mkdir(parents=True, exist_ok=True)

    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        PRAGMA user_version = 27;

        CREATE TABLE projects (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            path TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            created_at TEXT NOT NULL,
            last_opened_at TEXT NOT NULL,
            pinned INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            project_id INTEGER REFERENCES projects(id),
            title TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT,
            mode TEXT NOT NULL DEFAULT 'agent',
            permission_mode TEXT NOT NULL DEFAULT 'inherit'
        );

        CREATE TABLE turns (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES sessions(id),
            status TEXT NOT NULL,
            started_at TEXT NOT NULL,
            ended_at TEXT,
            error_code TEXT,
            usage_json TEXT
        );

        CREATE TABLE messages (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES sessions(id),
            turn_id TEXT,
            role TEXT NOT NULL,
            text TEXT,
            tool_name TEXT,
            is_error INTEGER NOT NULL DEFAULT 0,
            seq INTEGER NOT NULL,
            created_at TEXT NOT NULL
        );

        CREATE TABLE plan_approvals (
            request_id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES sessions(id),
            turn_id TEXT NOT NULL,
            tool_call_id TEXT NOT NULL UNIQUE,
            kind TEXT NOT NULL DEFAULT 'plan',
            plan_json TEXT NOT NULL,
            title TEXT,
            question TEXT,
            status TEXT NOT NULL,
            action TEXT,
            target_permission_mode TEXT,
            feedback TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            expires_at INTEGER,
            resolved_at INTEGER,
            error_code TEXT,
            version INTEGER NOT NULL DEFAULT 1
        );

        CREATE TABLE scheduled_tasks (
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

        CREATE TABLE task_runs (
            id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL,
            session_id TEXT,
            status TEXT NOT NULL,
            error_code TEXT,
            started_at INTEGER NOT NULL,
            ended_at INTEGER
        );
        """
    )

    # Insert representative data
    project_path = str(root / "my_project")
    conn.execute(
        "INSERT INTO projects (id, path, name, created_at, last_opened_at, pinned) VALUES (1, ?, 'My Project', '2026-10-20T10:00:00Z', '2026-10-25T12:00:00Z', 1)",
        (project_path,),
    )
    conn.execute(
        "INSERT INTO sessions (id, project_id, title, created_at, updated_at, deleted_at, mode, permission_mode) VALUES ('sess_1', 1, 'Test Session', '2026-10-20T10:05:00Z', '2026-10-25T12:30:00Z', NULL, 'agent', 'inherit')"
    )
    conn.execute(
        "INSERT INTO turns (id, session_id, status, started_at, ended_at, error_code, usage_json) VALUES ('turn_1', 'sess_1', 'completed', '2026-10-20T10:06:00Z', '2026-10-20T10:07:00Z', NULL, '{\"total_tokens\": 100}')"
    )
    conn.execute(
        "INSERT INTO turns (id, session_id, status, started_at, ended_at, error_code, usage_json) VALUES ('turn_running', 'sess_1', 'running', '2026-10-25T12:20:00Z', NULL, NULL, NULL)"
    )
    conn.execute(
        "INSERT INTO messages (id, session_id, turn_id, role, text, tool_name, is_error, seq, created_at) VALUES ('msg_1', 'sess_1', 'turn_1', 'user', 'Hello Rust', NULL, 0, 1, '2026-10-20T10:06:01Z')"
    )
    conn.execute(
        "INSERT INTO messages (id, session_id, turn_id, role, text, tool_name, is_error, seq, created_at) VALUES ('msg_2', 'sess_1', 'turn_1', 'assistant', 'Hello from assistant', NULL, 0, 2, '2026-10-20T10:06:05Z')"
    )
    conn.execute(
        "INSERT INTO plan_approvals (request_id, session_id, turn_id, tool_call_id, kind, plan_json, title, question, status, created_at, updated_at, version) VALUES ('req_1', 'sess_1', 'turn_running', 'tc_1', 'plan', '{\"steps\": [\"step 1\"]}', 'Plan Title', 'Approve?', 'pending', 1700000000, 1700000000, 1)"
    )
    conn.execute(
        "INSERT INTO scheduled_tasks (id, title, prompt, cadence, enabled, project_id, config_json, last_run_at, created_at, updated_at) VALUES ('sched_1', 'Daily Check', 'Run check', 'daily', 1, 1, '{}', NULL, 1700000000, 1700000000)"
    )
    conn.execute(
        "INSERT INTO task_runs (id, task_id, session_id, status, error_code, started_at, ended_at) VALUES ('run_1', 'sched_1', 'sess_1', 'running', NULL, 1700001000, NULL)"
    )
    conn.commit()
    conn.close()

    # Create jsonl transcript for sess_1
    jsonl_path = sessions_dir / "sess_1.jsonl"
    with open(jsonl_path, "w", encoding="utf-8") as f:
        msg1 = {
            "type": "message",
            "message": {
                "id": "msg_1",
                "role": "user",
                "blocks": [{"type": "text", "text": "Hello Rust from JSONL"}],
                "created_at": "2026-10-20T10:06:01Z",
                "meta": {"turnId": "turn_1"},
            },
        }
        comp = {
            "type": "compaction",
            "compaction": {
                "id": "comp_1",
                "summary": "Compacted history summary",
                "firstKeptMessageId": "msg_1",
                "throughMessageId": "msg_1",
                "tokensBefore": 500,
                "createdAt": "2026-10-20T10:07:00Z",
                "modelId": "gpt-4o",
                "providerId": "openai",
            },
        }
        f.write(json.dumps(msg1) + "\n")
        f.write(json.dumps(comp) + "\n")

    return db_path


def test_reject_unknown_schema(tmp_path: Path):
    db_path = tmp_path / "unknown.sqlite"
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA user_version = 99")
    conn.execute("CREATE TABLE projects (id INTEGER PRIMARY KEY)")
    conn.commit()
    conn.close()

    with pytest.raises(ValueError, match="unsupported database schema version: 99"):
        HostStore(db_path)


def test_reject_non_rust_unknown_database(tmp_path: Path):
    db_path = tmp_path / "non_rust.sqlite"
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA user_version = 27")
    conn.execute("CREATE TABLE foo (id INTEGER PRIMARY KEY)")
    conn.commit()
    conn.close()

    with pytest.raises(ValueError, match="database is not a supported Python Host schema"):
        HostStore(db_path)


def test_upgrade_supported_rust_database(tmp_path: Path):
    db_path = create_mock_rust_v27_database(tmp_path)
    summary = upgrade_rust_database(db_path)

    assert summary["sourceVersion"] == 27
    assert summary["projects"]["count"] == 1
    assert summary["sessions"]["count"] == 1
    assert summary["messages"]["count"] >= 1
    assert summary["compactions"]["count"] == 1
    assert summary["turns"]["count"] >= 2
    assert summary["status"] == "complete"

    # Verify backup exists and is valid
    backup_file = Path(summary["backupPath"])
    assert backup_file.exists()
    b_conn = sqlite3.connect(backup_file)
    assert b_conn.execute("PRAGMA user_version").fetchone()[0] == 27
    b_conn.close()

    # Verify target SQLite state
    conn = sqlite3.connect(db_path)
    assert conn.execute("PRAGMA user_version").fetchone()[0] == PYTHON_SCHEMA_VERSION

    # Check project group
    pg = conn.execute("SELECT * FROM project_groups").fetchone()
    assert pg is not None
    assert pg[0] == "group_1"
    assert pg[1] == "My Project"

    # Check session
    sess = conn.execute("SELECT * FROM sessions WHERE id = 'sess_1'").fetchone()
    assert sess is not None
    assert sess[2] == "Test Session"
    assert sess[3] == "active"

    # Check turns: running converted to aborted
    t_running = conn.execute("SELECT status, error_code FROM turns WHERE id = 'turn_running'").fetchone()
    assert t_running[0] == "aborted"
    assert t_running[1] == "TURN_ABORTED"

    # Check plan approval: pending converted to interrupted
    pa = conn.execute("SELECT status, error_code FROM plan_approvals WHERE request_id = 'req_1'").fetchone()
    assert pa[0] == "interrupted"
    assert pa[1] == "PLAN_APPROVAL_INTERRUPTED"

    # Check scheduled tasks & task runs
    tr = conn.execute("SELECT status FROM task_runs WHERE id = 'run_1'").fetchone()
    assert tr[0] == "aborted"

    # Check compaction
    comp = conn.execute("SELECT summary, tokens_before FROM session_compactions WHERE id = 'comp_1'").fetchone()
    assert comp[0] == "Compacted history summary"
    assert comp[1] == 500

    conn.close()

    # Reopening with HostStore succeeds directly
    store = HostStore(db_path)
    try:
        assert store.get_session("sess_1") is not None
    finally:
        store.close()


def test_upgrade_reads_legacy_transcripts_from_original_data_dir(tmp_path: Path, monkeypatch):
    source_db = create_mock_rust_v27_database(tmp_path)
    target_dir = tmp_path / "python-host"
    target_dir.mkdir()
    target_db = target_dir / "host.sqlite"
    shutil.copy2(source_db, target_db)

    monkeypatch.setenv("PI_DESKTOP_LEGACY_SESSIONS_DIR", str(tmp_path / "sessions"))
    store = HostStore(target_db)
    try:
        assert store.get_session("sess_1") is not None
    finally:
        store.close()

    conn = sqlite3.connect(target_db)
    try:
        rows = conn.execute(
            "SELECT message_json FROM turn_messages ORDER BY sequence"
        ).fetchall()
        messages = [json.loads(row[0]) for row in rows]
        assert any(message.get("content") == "Hello Rust from JSONL" for message in messages)
        assert not any(message.get("content") == "Hello Rust" for message in messages)
        compaction = conn.execute(
            "SELECT summary FROM session_compactions WHERE id = 'comp_1'"
        ).fetchone()
        assert compaction[0] == "Compacted history summary"
    finally:
        conn.close()
def test_migration_fault_injection_and_rollback(tmp_path: Path):
    stages = ["PROJECTS", "SESSIONS", "TURNS", "TRANSCRIPTS", "CONTEXT", "EXECUTIONS", "FINALIZE"]

    for stage in stages:
        for when in ("before", "after"):
            sub_root = tmp_path / f"fault_{stage}_{when}"
            sub_root.mkdir()
            db_path = create_mock_rust_v27_database(sub_root)

            def injector(s, w):
                if s == stage and w == when:
                    raise RuntimeError(f"injected fault at {stage} {when}")

            with pytest.raises(RuntimeError, match="injected fault"):
                upgrade_rust_database(db_path, fault_injector=injector)

            # Assert database was restored to exact original Rust v27 state
            conn = sqlite3.connect(db_path)
            assert conn.execute("PRAGMA user_version").fetchone()[0] == 27
            assert conn.execute("SELECT COUNT(*) FROM projects").fetchone()[0] == 1
            assert conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0] == 1
            assert conn.execute("SELECT status FROM turns WHERE id = 'turn_running'").fetchone()[0] == "running"
            conn.close()


def test_concurrent_upgrade_lock_conflict(tmp_path: Path):
    db_path = create_mock_rust_v27_database(tmp_path)
    lock_path = db_path.with_name(f"{db_path.name}.lock")

    with DatabaseLock(lock_path):
        # When lock is held, attempting another lock acquisition fails with BlockingIOError
        other_lock = DatabaseLock(lock_path)
        with pytest.raises(BlockingIOError):
            other_lock.acquire()

        # upgrade_rust_database should also fail with BlockingIOError
        with pytest.raises(BlockingIOError):
            upgrade_rust_database(db_path)
