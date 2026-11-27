import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

import pytest

from pi_host.store import SCHEMA_VERSION, HostStore


def _open(tmp_path: Path) -> HostStore:
    return HostStore(tmp_path / "host.sqlite")


def _started_session(store: HostStore, tmp_path: Path) -> tuple[str, str]:
    project = tmp_path / "project"
    project.mkdir(exist_ok=True)
    session = store.create_session(str(project), "Alpha session")
    turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
    return session["id"], turn["id"]


def _null_search_text_rows(store: HostStore) -> int:
    return store._connection.execute(
        "SELECT COUNT(*) FROM turn_messages WHERE search_text IS NULL"
    ).fetchone()[0]


def test_appended_messages_are_searchable(tmp_path: Path) -> None:
    store = _open(tmp_path)
    session_id, turn_id = _started_session(store, tmp_path)
    store.append_message(
        session_id,
        {"id": "m1", "role": "user", "content": "The Needle Phrase lives here", "createdAt": "2026-01-02T03:04:05+00:00"},
        turn_id,
    )
    store.append_message(
        session_id,
        {"id": "m2", "role": "assistant", "content": [{"type": "text", "text": "second part"}], "createdAt": "2026-01-02T03:04:06+00:00"},
        turn_id,
    )

    result = store.search_sessions("NEEDLE phrase")

    assert [hit["session"]["id"] for hit in result["hits"]] == [session_id]
    hit = result["hits"][0]
    assert hit["metadataMatch"] is False
    assert hit["messageCount"] == 1
    assert hit["matches"][0]["messageId"] == "m1"
    assert "Needle Phrase" in hit["matches"][0]["snippet"]
    assert hit["matches"][0]["createdAt"] == "2026-01-02T03:04:05+00:00"
    assert _null_search_text_rows(store) == 0


def test_finalizing_a_streaming_message_refreshes_the_match_text(tmp_path: Path) -> None:
    store = _open(tmp_path)
    session_id, turn_id = _started_session(store, tmp_path)
    store.append_message(session_id, {"id": "m1", "role": "assistant", "content": "draft words", "status": "streaming"}, turn_id)
    store.append_message(session_id, {"id": "m1", "role": "assistant", "content": "final answer text"}, turn_id)

    assert store.search_sessions("draft words")["hits"] == []
    hits = store.search_sessions("final answer")["hits"]
    assert [hit["session"]["id"] for hit in hits] == [session_id]
    assert hits[0]["matches"][0]["messageId"] == "m1"
    assert _null_search_text_rows(store) == 0


def test_imported_messages_are_searchable(tmp_path: Path) -> None:
    store = _open(tmp_path)
    project = tmp_path / "imported-project"
    project.mkdir()
    store._desktop_rpc(
        "session.import",
        {
            "session": {"id": "imported-1", "title": "Imported", "projectPath": str(project)},
            "messages": [
                {"id": "i1", "role": "user", "content": "imported needle"},
                {"id": "i2", "role": "assistant", "content": [{"type": "text", "text": "nothing here"}]},
            ],
        },
    )

    hits = store.search_sessions("imported needle")["hits"]

    assert [hit["session"]["id"] for hit in hits] == ["imported-1"]
    assert hits[0]["messageCount"] == 1
    assert _null_search_text_rows(store) == 0


def test_search_text_backfills_when_an_older_database_upgrades(tmp_path: Path) -> None:
    store = _open(tmp_path)
    session_id, turn_id = _started_session(store, tmp_path)
    store.append_message(session_id, {"id": "m1", "role": "user", "content": "Existing Needle"}, turn_id)
    store.close()

    with sqlite3.connect(tmp_path / "host.sqlite") as connection:
        connection.execute("ALTER TABLE turn_messages DROP COLUMN search_text")
        connection.execute(f"PRAGMA user_version = {SCHEMA_VERSION - 1}")
        connection.commit()

    reopened = HostStore(tmp_path / "host.sqlite")
    try:
        assert reopened._connection.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION
        assert _null_search_text_rows(reopened) == 0
        hits = reopened.search_sessions("existing needle")["hits"]
        assert [hit["session"]["id"] for hit in hits] == [session_id]
        assert hits[0]["matches"][0]["messageId"] == "m1"
    finally:
        reopened.close()


def test_rewriting_a_transcript_keeps_the_match_text_in_step(tmp_path: Path) -> None:
    store = _open(tmp_path)
    session_id, turn_id = _started_session(store, tmp_path)
    store.append_message(session_id, {"id": "m1", "role": "user", "content": "original needle"}, turn_id)

    store._rewrite_session_messages(
        session_id,
        [{"id": "m1", "role": "user", "content": "replaced needle"}],
    )

    assert store.search_sessions("original needle")["hits"] == []
    assert [hit["session"]["id"] for hit in store.search_sessions("replaced needle")["hits"]] == [session_id]
    assert json.loads(
        store._connection.execute("SELECT message_json FROM turn_messages").fetchone()[0]
    )["content"] == "replaced needle"


def _reference_search(messages, query, session_created_at_ms):
    """The pre-index behaviour: scan every stored message with a Python substring test."""
    matching = []
    for message in messages:
        content = message.get("content", "")
        if isinstance(content, str):
            text = content
        elif isinstance(content, list):
            text = " ".join(
                part.get("text", "") for part in content if isinstance(part, dict) and "text" in part
            )
        else:
            text = ""
        pos = text.lower().find(query.lower())
        if pos < 0:
            continue
        budget = 180
        start = max(0, pos - budget // 3)
        end = min(len(text), max(start + budget, pos + len(query)))
        matching.append(
            {
                "messageId": str(message.get("id", "")),
                "role": message.get("role", ""),
                "createdAt": message.get("createdAt")
                or datetime.fromtimestamp(session_created_at_ms / 1000.0, timezone.utc).isoformat(),
                "snippet": f"{'…' if start > 0 else ''}{text[start:end]}{'…' if end < len(text) else ''}",
            }
        )
    return matching


@pytest.mark.parametrize("query", ["needle", "NEEDLE", "填充", "alphabet", "…", "x"])
def test_results_match_the_per_message_scan(tmp_path: Path, query: str) -> None:
    store = _open(tmp_path)
    session_id, turn_id = _started_session(store, tmp_path)
    stored = []
    for index, content in enumerate(
        [
            "the needle is here",
            ["first part ", {"type": "text", "text": "second 填充 part"}],
            "a longer body " + "alphabet " * 40 + "tail needle",
            {"unexpected": "shape"},
            "ünïcode NEEDLE",
        ]
    ):
        message = {"id": f"m{index}", "role": "assistant", "content": content}
        store.append_message(session_id, message, turn_id)
        stored.append(message)

    session = store.get_session(session_id)
    expected = _reference_search(stored, query, session["created_at_ms"])
    hits = store.search_sessions(query)["hits"]

    if not expected and query.lower() not in session["title"].lower():
        assert hits == []
        return
    assert len(hits) == 1
    assert hits[0]["messageCount"] == len(expected)
    assert hits[0]["matches"] == expected[:2]
