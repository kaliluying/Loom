import hashlib
import json
import multiprocessing
import os

import pytest

from pi_host import workspace_search
from pi_host.store import HostStore


def setup_search(tmp_path):
    project = tmp_path / "project"
    project.mkdir()
    (project / "a.py").write_text("Needle one\nother\n")
    (project / "b.py").write_text("needle two\n")
    (project / ".env").write_text("secret")
    (project / ".env.example").write_text("documented config\n")
    (project / "credentials.json").write_text("credential")
    (project / ".npmrc").write_text("//registry.example/:_authToken=secret\n")
    (project / "private.pem").write_text("private key")
    (project / "dist").mkdir()
    (project / "dist" / "ignored.py").write_text("Needle hidden\n")
    store = HostStore(tmp_path / "host.sqlite")
    session = store.create_session(str(project), "search")
    turn = store.begin_turn(session["id"], runtime_generation=1, owner="electron-main")
    scope = dict(turn_id=turn["id"], runtime_generation=1, owner="electron-main",
                 lease_token=turn["lease_token"], principal="agent-runtime")
    grant = store.grant_capability(session["id"], str(project), "read", "workspace.read")
    return store, project, session["id"], grant["id"], scope


def run_search(store, session, scope, tool="Grep", args=None, key="search", **kwargs):
    return store.execute_search(session, tool, key, args or {"pattern": "needle"}, key, **(scope | kwargs))


def audit_events(store, session):
    return [
        json.loads(event["payload_json"])
        for event in store.snapshot(session, 0)["events"]
        if event["type"] == "audit.read"
    ]


def test_glob_grep_ignore_audit_idempotency_and_conflict(tmp_path, monkeypatch):
    data_dir = tmp_path / "user-data"
    data_dir.mkdir()
    (data_dir / "ignore").write_text("global.py\n")
    monkeypatch.setenv("PI_DESKTOP_DATA_DIR", str(data_dir))
    store, project, session, _, scope = setup_search(tmp_path)
    (project / "global.py").write_text("Needle globally ignored\n")
    (project / ".pi-desktopignore").write_text("ignored.py\n")
    (project / "ignored.py").write_text("Needle ignored by workspace rules\n")
    os.utime(project / "a.py", (100, 100))
    os.utime(project / "b.py", (200, 200))
    try:
        glob = run_search(store, session, scope, "Glob", {"pattern": "*.py"}, "glob")
        assert glob["matches"] == ["b.py", "a.py"]
        result = run_search(store, session, scope, args={"pattern": "needle", "caseInsensitive": True})
        assert result["matches"] == [
            {"path": "b.py", "line": 1, "text": "needle two"},
            {"path": "a.py", "line": 1, "text": "Needle one"},
        ]
        assert "ignored.py" not in glob["matches"]
        assert run_search(store, session, scope, args={"pattern": "needle", "caseInsensitive": True}) == result
        with pytest.raises(RuntimeError, match="IDEMPOTENCY_CONFLICT"):
            run_search(store, session, scope, args={"pattern": "other"})
        events = audit_events(store, session)
        assert any(event["toolName"] == "Grep" and event["outcome"] == "succeeded" for event in events)
        assert any(event.get("reason") == "idempotency_conflict" for event in events)
        assert all("needle" not in json.dumps(event).lower() for event in events)
    finally:
        store.close()


def test_search_patterns_ignore_precedence_and_explicit_scope(tmp_path, monkeypatch):
    data_dir = tmp_path / "user-data"
    data_dir.mkdir()
    (data_dir / "ignore").write_text("global.py\n")
    monkeypatch.setenv("PI_DESKTOP_DATA_DIR", str(data_dir))
    store, project, session, _, scope = setup_search(tmp_path)
    source = project / "src"
    (source / "nested").mkdir(parents=True)
    (source / "same.py").write_text("Needle root\n")
    (source / "nested" / "same.py").write_text("Needle nested\n")
    (project / "literal").mkdir()
    (project / "literal" / "!keep.py").write_text("Needle literal\n")
    (project / "b.py").write_text("Needle negated\n")
    (project / "global.py").write_text("Needle global\n")
    (project / ".pi-desktopignore").write_text("*.py\n!b.py\n\\!keep.py\n")
    (project / ".gitignore").write_text("src/nested/ignored.py\n")
    (source / "nested" / "ignored.py").write_text("Needle gitignored\n")
    try:
        scoped_pattern = run_search(
            store, session, scope, "Glob", {"pattern": "*.py", "path": "src"}, "path-pattern",
        )
        assert scoped_pattern["matches"] == ["src/nested/ignored.py", "src/nested/same.py", "src/same.py"]
        unscoped = run_search(store, session, scope, "Glob", {"pattern": "**/*.py"}, "ignore-rules")
        assert "b.py" in unscoped["matches"]
        assert "global.py" not in unscoped["matches"]
        assert "literal/!keep.py" not in unscoped["matches"]
        assert "src/nested/ignored.py" not in unscoped["matches"]
        scoped = run_search(store, session, scope, "Glob", {"pattern": "*.py", "path": "dist"}, "scoped")
        assert scoped["matches"] == ["dist/ignored.py"]
        scoped_grep = run_search(store, session, scope, args={"pattern": "Needle", "path": "dist"}, key="scoped-grep")
        assert scoped_grep["matches"] == [{"path": "dist/ignored.py", "line": 1, "text": "Needle hidden"}]
    finally:
        store.close()


def test_search_outputs_include_and_line_limit(tmp_path):
    store, project, session, _, scope = setup_search(tmp_path)
    (project / "a.py").write_text("Needle first\nNeedle second\n")
    (project / "b.py").write_text("Needle third\n")
    (project / "lines.txt").write_text("Needle line\n" * 4_001)
    try:
        included = run_search(
            store, session, scope, args={"pattern": "Needle", "include": "*.py", "outputMode": "filesWithMatches"},
            key="include-files",
        )
        assert set(included["files"]) == {"a.py", "b.py"}
        assert included["count"] == 2
        counts = run_search(
            store, session, scope, args={"pattern": "Needle", "path": "lines.txt", "outputMode": "count"},
            key="count-limit",
        )
        assert counts["counts"] == [{"path": "lines.txt", "count": workspace_search.MAX_LINES}]
        assert counts["count"] == workspace_search.MAX_LINES
        assert counts["truncated"] is True
    finally:
        store.close()


def test_search_security_empty_modes_budget_and_cancel(tmp_path):
    store, project, session, _, scope = setup_search(tmp_path)
    outside = tmp_path / "outside.txt"
    outside.write_text("Needle outside")
    outside_dir = tmp_path / "outside-dir"
    outside_dir.mkdir()
    (outside_dir / "private-name.py").write_text("Needle outside directory")
    (project / "escape").symlink_to(outside)
    (project / "escape-dir").symlink_to(outside_dir, target_is_directory=True)
    (project / ".git").mkdir()
    (project / ".git" / "objects").mkdir()
    (project / ".git" / "objects" / "secret").write_text("Needle object")
    try:
        assert run_search(store, session, scope, args={"pattern": "absent"})["count"] == 0
        assert run_search(store, session, scope, args={"pattern": "needle", "caseInsensitive": True,
                        "outputMode": "filesWithMatches"}, key="files")["files"]
        for args in (
            {"pattern": "needle", "path": "../outside.txt"},
            {"pattern": "needle", "path": "escape"},
            {"pattern": "needle", "path": "escape-dir"},
            {"pattern": "needle", "path": ".env"},
            {"pattern": "needle", "path": "credentials.json"},
            {"pattern": "needle", "path": ".npmrc"},
            {"pattern": "needle", "path": "private.pem"},
            {"pattern": "needle", "path": ".git/objects"},
        ):
            with pytest.raises((PermissionError, ValueError)):
                run_search(store, session, scope, args=args, key=f"deny-{len(audit_events(store, session))}")
        all_paths = run_search(store, session, scope, "Glob", {"pattern": "**/*"}, "safe-glob")["matches"]
        assert "escape" not in all_paths and "escape-dir/private-name.py" not in all_paths
        assert not any(path.startswith(".git/objects/") for path in all_paths)
        assert ".env.example" in all_paths

        checks = 0

        def cancel_during_walk():
            nonlocal checks
            checks += 1
            return checks > 2

        with pytest.raises(InterruptedError):
            run_search(store, session, scope, key="cancel", cancelled=cancel_during_walk)
        assert any(event["outcome"] == "cancelled" for event in audit_events(store, session))

        (project / "big.txt").write_text(("Needle xxxxxxxxx\n" * 20_000))
        large = run_search(store, session, scope, args={"pattern": "needle", "caseInsensitive": True}, key="large")
        assert large["truncated"]
        assert len(json.dumps(large).encode()) < 160 * 1024
        expected_hash = hashlib.sha256(json.dumps(
            {key: value for key, value in large.items() if key not in {"sha256", "eventRevision"}},
            sort_keys=True, separators=(",", ":"), ensure_ascii=False,
        ).encode()).hexdigest()
        assert large["sha256"] == expected_hash
    finally:
        store.close()


def test_search_retry_recovers_only_the_same_completed_call_without_readmission(tmp_path, monkeypatch):
    store, project, session, grant_id, scope = setup_search(tmp_path)
    try:
        completed = run_search(store, session, scope, key="committed")
        store.revoke_capability(session, str(project), grant_id)
        def no_second_search(*args, **kwargs):
            raise AssertionError("a committed retry must not search the workspace again")

        monkeypatch.setattr("pi_host.tool_execution.search_workspace", no_second_search)
        assert run_search(store, session, scope, key="committed") == completed
        with pytest.raises(PermissionError):
            run_search(store, session, scope, key="revoked")
        with pytest.raises(RuntimeError, match="IDEMPOTENCY_CONFLICT"):
            run_search(store, session, scope, key="committed", owner="wrong-owner")
        with pytest.raises(PermissionError):
            run_search(store, session, scope, key="committed", principal="electron-main")
        assert run_search(store, session, scope, key="committed", cancelled=lambda: True) == completed
        store.close()
        store = HostStore(tmp_path / "host.sqlite")
        assert run_search(store, session, scope, key="committed") == completed
        events = audit_events(store, session)
        assert any(event.get("reason") == "permission_denied" and event["decision"] == "denied" for event in events)
        assert all("wrong-owner" not in json.dumps(event) for event in events)
    finally:
        store.close()


def test_search_regex_timeout_is_bounded_and_audited(tmp_path, monkeypatch):
    store, project, session, _, scope = setup_search(tmp_path)
    target = project / "pathological.txt"
    target.write_text("a" * 12_000 + "!\n")
    monkeypatch.setattr(workspace_search, "MAX_SEARCH_SECONDS", 0.005)
    try:
        with pytest.raises(TimeoutError, match="SEARCH_TIMEOUT"):
            run_search(
                store, session, scope,
                args={"pattern": "^(a+)+$", "path": "pathological.txt"}, key="regex-timeout",
            )
        assert any(event["reason"] == "search_timeout" and event["outcome"] == "failed"
                   for event in audit_events(store, session))
    finally:
        store.close()


def test_search_cancellation_interrupts_an_active_regex_match(tmp_path, monkeypatch):
    store, project, session, _, scope = setup_search(tmp_path)
    cancelled = False

    class CancelOnSearch:
        def search(self, *_args, **_kwargs):
            nonlocal cancelled
            cancelled = True
            raise TimeoutError

    monkeypatch.setattr(workspace_search.regex, "compile", lambda *_args, **_kwargs: CancelOnSearch())
    try:
        with pytest.raises(InterruptedError, match="SEARCH_CANCELLED"):
            run_search(store, session, scope, key="cancel-regex", cancelled=lambda: cancelled)
        assert any(event.get("reason") == "cancelled" and event["outcome"] == "cancelled"
                   for event in audit_events(store, session))
    finally:
        store.close()


def test_oversized_ignore_file_is_bounded(tmp_path, monkeypatch):
    store, project, session, _, scope = setup_search(tmp_path)
    (project / "visible.py").write_text("Needle visible\n")
    (project / ".pi-desktopignore").write_text("visible.py\n" + "#" * 64)
    monkeypatch.setattr(workspace_search, "MAX_IGNORE_BYTES", 8)
    try:
        with pytest.raises(ValueError, match="ignore rules exceed"):
            run_search(store, session, scope, "Glob", {"pattern": "*.py"}, "large-ignore")
    finally:
        store.close()


def _search_with_ignore_pipe(project, completed):
    workspace_search.search(str(project), "Glob", {"pattern": "*.py"}, lambda: False)
    completed.set()


@pytest.mark.parametrize("name", [".gitignore", ".pi-desktopignore", "user/ignore"])
def test_search_skips_ignore_fifo_without_blocking(tmp_path, name, monkeypatch):
    (tmp_path / "visible.py").write_text("Needle\n")
    (tmp_path / name).parent.mkdir(exist_ok=True)
    monkeypatch.setenv("PI_DESKTOP_DATA_DIR", str(tmp_path / "user"))
    os.mkfifo(tmp_path / name)
    context = multiprocessing.get_context("spawn")
    completed = context.Event()
    process = context.Process(target=_search_with_ignore_pipe, args=(tmp_path, completed))
    process.start()
    try:
        assert completed.wait(3), "search blocked while opening an ignore FIFO"
    finally:
        process.terminate()
        process.join(3)
        if process.is_alive():
            process.kill()
            process.join(3)


def test_ignore_swap_to_symlink_is_never_followed(tmp_path, monkeypatch):
    (tmp_path / "visible.py").write_text("Needle\n")
    rules = tmp_path / ".pi-desktopignore"
    rules.write_text("")
    outside = tmp_path.parent / f"{tmp_path.name}-outside-ignore"
    outside.write_text("*.py\n")
    real_open = os.open

    def swap_before_open(path, flags, *args, **kwargs):
        if path == rules.name:
            rules.unlink()
            rules.symlink_to(outside)
        return real_open(path, flags, *args, **kwargs)

    monkeypatch.setattr(os, "open", swap_before_open)
    result = workspace_search.search(str(tmp_path), "Glob", {"pattern": "*.py"}, lambda: False)
    assert result["matches"] == ["visible.py"]


def test_search_prunes_protected_descendants_and_explicit_scope(tmp_path):
    store, project, session, _, scope = setup_search(tmp_path)
    protected = project / "private-artifacts"
    protected.mkdir()
    (protected / "other-session.txt").write_text("Needle private artifact\n")
    store._protected_paths += (protected,)
    try:
        assert "private-artifacts/other-session.txt" not in run_search(
            store, session, scope, "Glob", {"pattern": "**/*"}, "protected-glob",
        )["matches"]
        assert not any(row["path"].startswith("private-artifacts/") for row in run_search(
            store, session, scope, args={"pattern": "Needle"}, key="protected-grep",
        )["matches"])
        for path in ("private-artifacts", "private-artifacts/other-session.txt"):
            with pytest.raises(PermissionError, match="protected"):
                run_search(store, session, scope, args={"pattern": "Needle", "path": path}, key=path)
    finally:
        store.close()


def test_brace_globs_and_single_file_includes(tmp_path):
    store, project, session, _, scope = setup_search(tmp_path)
    (project / "code.ts").write_text("Needle typescript\n")
    try:
        assert set(run_search(store, session, scope, "Glob", {
            "pattern": "*.{py,ts}",
        }, "brace-glob")["matches"]) == {"a.py", "b.py", "code.ts"}
        assert run_search(store, session, scope, args={
            "path": "a.py", "include": "*.{py,ts}", "pattern": "Needle",
        }, key="single-include")["matches"] == [{"path": "a.py", "line": 1, "text": "Needle one"}]
    finally:
        store.close()


def test_grep_binary_detection_and_lf_line_numbers(tmp_path):
    store, project, session, _, scope = setup_search(tmp_path)
    (project / "control.txt").write_bytes(b"\x01" * 80 + b"Needle\n")
    (project / "unicode.py").write_text("first\u2028Needle\n")
    try:
        result = run_search(store, session, scope, args={"pattern": "Needle"}, key="text-lines")
        assert not any(row["path"] == "control.txt" for row in result["matches"])
        assert next(row for row in result["matches"] if row["path"] == "unicode.py") == {
            "path": "unicode.py", "line": 1, "text": "first\u2028Needle",
        }
    finally:
        store.close()


@pytest.mark.parametrize("mode", ["content", "filesWithMatches", "count"])
def test_grep_tags_preserve_edit_provenance(tmp_path, mode):
    from pi_host.workspace_hashline import tag_of_bytes

    store, project, session, _, scope = setup_search(tmp_path)
    try:
        result = run_search(store, session, scope, args={
            "path": "a.py", "pattern": "Needle", "outputMode": mode,
        }, key="provenance")
        tag = result["tags"]["a.py"]
        assert tag == tag_of_bytes((project / "a.py").read_bytes())
        store.grant_capability(session, str(project), "edit", "workspace.edit")
        unseen = store.execute_edit(session, "unseen", {
            "path": "a.py", "tag": tag, "ops": "PUT 2.=2:\n+changed\n",
        }, "unseen", **scope)
        assert unseen["errorCode"] == "EDIT_LINES_UNSEEN"
        if mode == "content":
            edited = store.execute_edit(session, "seen", {
                "path": "a.py", "tag": tag, "ops": "PUT 1.=1:\n+changed\n",
            }, "seen", **scope)
            assert edited["status"] == "succeeded"
            assert (project / "a.py").read_text() == "changed\nother\n"
        else:
            unseen = store.execute_edit(session, "not-displayed", {
                "path": "a.py", "tag": tag, "ops": "PUT 1.=1:\n+changed\n",
            }, "not-displayed", **scope)
            assert unseen["errorCode"] == "EDIT_LINES_UNSEEN"
    finally:
        store.close()


def test_grep_snapshots_fuse_only_full_displayed_lines(tmp_path):
    store, project, session, _, scope = setup_search(tmp_path)
    (project / "clipped.py").write_text("Needle " + "x" * workspace_search.MAX_LINE_CHARS + "\n")
    try:
        first = run_search(store, session, scope, args={"path": "a.py", "pattern": "Needle"}, key="line-one")
        run_search(store, session, scope, args={"path": "a.py", "pattern": "other"}, key="line-two")
        snapshot = store.workspace_snapshot(session, str(project / "a.py"), first["tags"]["a.py"])
        assert json.loads(snapshot["seen_lines_json"]) == [1, 2]
        clipped = run_search(store, session, scope, args={
            "path": "clipped.py", "pattern": "Needle",
        }, key="clipped")
        snapshot = store.workspace_snapshot(session, str(project / "clipped.py"), clipped["tags"]["clipped.py"])
        assert json.loads(snapshot["seen_lines_json"]) == []
        assert "were cut" in clipped["notice"]
    finally:
        store.close()
