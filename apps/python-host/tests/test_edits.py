import hashlib
import os
from pathlib import Path

import pytest

from pi_host.store import HostStore


def setup_edit(tmp_path: Path):
    project = tmp_path / "project"
    project.mkdir()
    target = project / "fixture.txt"
    target.write_text("one\ntwo\nthree\n", encoding="utf-8")
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(project), "edit")
    turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
    scope = dict(
        turn_id=turn["id"], runtime_generation=1, owner="electron-main",
        lease_token=turn["lease_token"], principal="agent-runtime",
    )
    return store, project, session["id"], scope


def read_snapshot(store: HostStore, project: Path, session: str):
    store.grant_capability(session, str(project), "read", "workspace.read")
    result = store.execute_read(session, "read", {"path": "fixture.txt"}, "read")
    return result["tag"]


def edit(store: HostStore, session: str, scope: dict, *, args: dict, key: str = "edit", **kwargs):
    return store.execute_edit(session, key, args, key, **(scope | kwargs))


def grant_edit(store: HostStore, project: Path, session: str):
    return store.grant_capability(session, str(project), "edit", "workspace.edit")


def test_line_anchored_edit_requires_its_own_capability_and_persists_tag(tmp_path: Path):
    store, project, session, scope = setup_edit(tmp_path)
    try:
        tag = read_snapshot(store, project, session)
        args = {"path": "fixture.txt", "tag": tag, "ops": "PUT 2.=2:\n+TWO\n"}
        with pytest.raises(PermissionError, match="workspace.edit"):
            edit(store, session, scope, args=args)
        grant_edit(store, project, session)
        result = edit(store, session, scope, args=args)
        assert result["status"] == "succeeded"
        assert result["tag"]
        assert result["header"] == f"[fixture.txt#{result['tag']}]"
        assert (project / "fixture.txt").read_text() == "one\nTWO\nthree\n"
        assert result["sha256"] == hashlib.sha256((project / "fixture.txt").read_bytes()).hexdigest()
    finally:
        store.close()

@pytest.mark.parametrize(
    ("old", "new", "code"),
    [("missing", "replacement", "EDIT_LEGACY_MATCH_FAILED"),
     ("o", "O", "EDIT_LEGACY_MATCH_FAILED"),
     ("two", "two", "EDIT_NO_CHANGE")],
)
def test_legacy_edit_preserves_match_errors(tmp_path: Path, old: str, new: str, code: str):
    store, project, session, scope = setup_edit(tmp_path)
    grant_edit(store, project, session)
    try:
        result = edit(store, session, scope, args={"path": "fixture.txt", "old_string": old, "new_string": new})
        assert result["status"] == "failed"
        assert result["errorCode"] == code
        assert (project / "fixture.txt").read_text() == "one\ntwo\nthree\n"
    finally:
        store.close()


def test_stale_tag_conflicts_but_identical_retry_survives_restart(tmp_path: Path):
    store, project, session, scope = setup_edit(tmp_path)
    grant_edit(store, project, session)
    try:
        tag = read_snapshot(store, project, session)
        args = {"path": "fixture.txt", "tag": tag, "ops": "PUT 2.=2:\n+TWO\n"}
        (project / "fixture.txt").write_text("one\nuser change\nthree\n", encoding="utf-8")
        conflict = edit(store, session, scope, args=args)
        assert conflict["status"] == "failed"
        assert conflict["errorCode"] == "EDIT_TAG_MISMATCH"
        assert (project / "fixture.txt").read_text() == "one\nuser change\nthree\n"
        store.close()
        reopened = HostStore(tmp_path / "host.sqlite")
        try:
            assert edit(reopened, session, scope, args=args) == conflict
            assert (project / "fixture.txt").read_text() == "one\nuser change\nthree\n"
        finally:
            reopened.close()
    except BaseException:
        store.close()
        raise


def test_stale_tag_is_allowed_for_head_or_tail_insert_only(tmp_path: Path):
    store, project, session, scope = setup_edit(tmp_path)
    grant_edit(store, project, session)
    try:
        tag = read_snapshot(store, project, session)
        (project / "fixture.txt").write_text("user\nchanged\n", encoding="utf-8")
        result = edit(
            store, session, scope,
            args={"path": "fixture.txt", "tag": tag, "ops": "PUT >$:\n+tail\n"},
        )
        assert result["status"] == "succeeded"
        assert (project / "fixture.txt").read_text() == "user\nchanged\ntail\n"
    finally:
        store.close()


def test_edit_can_remove_or_move_without_overwriting_destination(tmp_path: Path):
    store, project, session, scope = setup_edit(tmp_path)
    grant_edit(store, project, session)
    try:
        tag = read_snapshot(store, project, session)
        moved = edit(
            store, session, scope,
            args={"path": "fixture.txt", "tag": tag, "ops": "MV moved.txt\n"},
            key="move",
        )
        assert moved["status"] == "succeeded"
        assert not (project / "fixture.txt").exists()
        assert (project / "moved.txt").read_text() == "one\ntwo\nthree\n"
        tag = store.execute_read(session, "read-moved", {"path": "moved.txt"}, "read-moved")["tag"]
        deleted = edit(
            store, session, scope,
            args={"path": "moved.txt", "tag": tag, "ops": "REM\n"},
            key="remove",
        )
        assert deleted["status"] == "succeeded"
        assert not (project / "moved.txt").exists()
    finally:
        store.close()


def test_cancel_before_replace_does_not_touch_file(tmp_path: Path):
    store, project, session, scope = setup_edit(tmp_path)
    grant_edit(store, project, session)
    try:
        tag = read_snapshot(store, project, session)
        result = edit(
            store, session, scope,
            args={"path": "fixture.txt", "tag": tag, "ops": "PUT >$:\n+tail\n"},
            cancelled=lambda: True,
        )
        assert result["status"] == "cancelled"
        assert result["errorCode"] == "TOOL_ABORTED"
        assert (project / "fixture.txt").read_text() == "one\ntwo\nthree\n"
    finally:
        store.close()


def test_named_register_survives_edit_calls(tmp_path: Path):
    store, project, session, scope = setup_edit(tmp_path)
    grant_edit(store, project, session)
    try:
        tag = read_snapshot(store, project, session)
        cut = edit(store, session, scope, args={
            "path": "fixture.txt", "tag": tag, "ops": "CUT 2.=2 @saved\n",
        }, key="cut")
        assert cut["status"] == "succeeded"
        pasted = edit(store, session, scope, args={
            "path": "fixture.txt", "tag": cut["tag"], "ops": "PUT >$ @saved\n",
        }, key="paste")
        assert pasted["status"] == "succeeded"
        assert (project / "fixture.txt").read_text() == "one\nthree\ntwo\n"
    finally:
        store.close()


def test_edit_rejects_anchors_not_seen_in_the_session(tmp_path: Path):
    store, project, session, scope = setup_edit(tmp_path)
    grant_edit(store, project, session)
    try:
        tag = read_snapshot(store, project, session)
        store._connection.execute(
            "UPDATE workspace_snapshots SET seen_lines_json = ? WHERE session_id = ? AND tag = ?",
            ("[1]", session, tag),
        )
        store._connection.commit()
        result = edit(store, session, scope, args={
            "path": "fixture.txt", "tag": tag, "ops": "PUT 2.=2:\n+TWO\n",
        })
        assert result["status"] == "failed"
        assert result["errorCode"] == "EDIT_LINES_UNSEEN"
        assert (project / "fixture.txt").read_text() == "one\ntwo\nthree\n"
    finally:
        store.close()


def test_utf16_edit_preserves_encoding_and_legacy_match_semantics(tmp_path: Path):
    project = tmp_path / "project"
    project.mkdir()
    target = project / "fixture.txt"
    target.write_bytes(b"\xff\xfe" + "aaa\n".encode("utf-16-le"))
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(project), "edit")
    turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
    scope = dict(turn_id=turn["id"], runtime_generation=1, owner="electron-main",
                 lease_token=turn["lease_token"], principal="agent-runtime")
    grant_edit(store, project, session["id"])
    try:
        result = edit(store, session["id"], scope,
                      args={"path": "fixture.txt", "old_string": "aa", "new_string": "bb"})
        assert result["status"] == "succeeded"
        assert target.read_bytes().startswith(b"\xff\xfe")
        assert target.read_bytes()[2:].decode("utf-16-le") == "bba\n"
    finally:
        store.close()


@pytest.mark.parametrize("path", ["../outside.txt", ".env", ".git/config", "alias"])
def test_edit_path_policy_rejects_unsafe_targets(tmp_path: Path, path: str):
    store, project, session, scope = setup_edit(tmp_path)
    grant_edit(store, project, session)
    outside = tmp_path / "outside.txt"
    outside.write_text("outside", encoding="utf-8")
    (project / "alias").symlink_to(outside)
    try:
        if path in {"../outside.txt", ".env", ".git/config"}:
            with pytest.raises(PermissionError, match="WORKSPACE_PATH_DENIED"):
                edit(store, session, scope, args={"path": path, "old_string": "x", "new_string": "y"}, key=path)
        else:
            with pytest.raises((OSError, ValueError)):
                edit(store, session, scope, args={"path": path, "old_string": "x", "new_string": "y"}, key=path)
        assert outside.read_text() == "outside"
    finally:
        store.close()
