import json

import pytest

from agent_host.v1 import host_pb2
from pi_host.session_history import (
    MAX_SESSION_WINDOW_BYTES,
    TRUNCATED,
    _cap_text,
    _encode_display_message,
    project_session_window,
)


def row(message):
    return {"message_json": json.dumps(message)}


def message(index, **extra):
    return {"id": f"m{index}", "role": "assistant", "content": f"text {index}", **extra}


def test_cap_text_keeps_short_text_and_marker_fits_the_limit():
    assert _cap_text("short", 32) == "short"
    capped = _cap_text("x" * 200, 40)
    assert len(capped) == 40
    assert capped.endswith(TRUNCATED)
    # A limit narrower than the marker still returns a valid, bounded string.
    tiny = _cap_text("x" * 200, len(TRUNCATED) - 3)
    assert len(tiny) == len(TRUNCATED) - 3
    assert TRUNCATED.startswith(tiny)


def test_encode_without_limit_keeps_every_field():
    payload = message(1, toolResult={"stdout": "y" * 500})
    assert json.loads(_encode_display_message(payload, None)) == payload


def test_oversized_tool_result_becomes_a_preview_that_is_still_json():
    payload = message(1, toolResult={"stdout": "y" * 500})
    encoded = _encode_display_message(payload, 64)
    decoded = json.loads(encoded)
    assert decoded["id"] == "m1"
    assert decoded["role"] == "assistant"
    assert isinstance(decoded["toolResult"], str)
    assert len(decoded["toolResult"]) < len(json.dumps({"stdout": "y" * 500}))


def test_focused_user_text_survives_the_limit():
    payload = {"id": "m1", "role": "user", "content": "u" * 400}
    assert json.loads(_encode_display_message(payload, 32, focused=True))["content"] == "u" * 400
    assert json.loads(_encode_display_message(payload, 32))["content"].endswith(TRUNCATED)


def test_window_pages_from_both_sides_around_the_focus():
    response = host_pb2.Session()
    focus = message(1)
    window = (0, 3, 1, focus, [row(message(0))], [row(message(2))], None)
    project_session_window(response, window, None, [])
    assert [json.loads(raw)["id"] for raw in response.messages_json] == ["m0", "m1", "m2"]
    assert (response.message_start, response.message_end, response.message_count) == (0, 3, 3)
    assert not response.has_more_before and not response.has_more_after


def test_window_drops_a_row_that_does_not_fit_and_reports_more_before():
    response = host_pb2.Session()
    focus = {"id": "m1", "role": "assistant", "content": "z" * (MAX_SESSION_WINDOW_BYTES // 2)}
    left = {"id": "m0", "role": "user", "content": "z" * MAX_SESSION_WINDOW_BYTES}
    window = (0, 3, 1, focus, [row(left)], [], None)
    project_session_window(response, window, None, [])
    assert [json.loads(raw)["id"] for raw in response.messages_json] == ["m1"]
    assert response.ByteSize() <= MAX_SESSION_WINDOW_BYTES
    assert response.message_start == 1 and response.has_more_before
    assert response.message_end == 2 and response.has_more_after


def test_focus_beyond_the_response_limit_raises_instead_of_truncating():
    response = host_pb2.Session()
    huge = {"id": "m0", "role": "user", "content": "w" * (MAX_SESSION_WINDOW_BYTES + 1)}
    with pytest.raises(OverflowError):
        project_session_window(response, (0, 1, 0, huge, [], [], None), None, [])


def test_compactions_keep_their_order_and_are_capped_by_the_content_limit():
    response = host_pb2.Session()
    newest, older = {"summary": "newest"}, {"summary": "older"}
    project_session_window(response, (0, 0, 0, None, [], [], None), None, [newest, older])
    assert [json.loads(raw)["summary"] for raw in response.compactions_json] == ["newest", "older"]

    capped = host_pb2.Session()
    project_session_window(
        capped,
        (0, 0, 0, None, [], [], None),
        16,
        [{"summary": "s" * 256}, {"summary": "s" * 256}],
    )
    summaries = [json.loads(raw)["summary"] for raw in capped.compactions_json]
    assert summaries and all(len(summary) == 16 for summary in summaries)


def test_diagnostics_survive_within_limit_and_drop_when_oversized():
    diag = [{"kind": "cache_miss", "missedTokens": 24000, "missedCost": 0.15, "idleMs": 360000, "modelChanged": False}]
    within = json.loads(_encode_display_message(message(1, diagnostics=diag), 512))
    assert within["diagnostics"] == diag

    oversized = json.loads(_encode_display_message(message(2, diagnostics=[{"kind": "reasoning_drop", "source": "provider", "count": 1, "reasons": ["x" * 200]}]), 64))
    assert "diagnostics" not in oversized
