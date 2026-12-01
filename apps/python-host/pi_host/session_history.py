"""Display-only history projection within grpc-js's receive limit."""
from collections import deque
import json

from agent_host.v1 import host_pb2

MAX_SESSION_WINDOW_BYTES = 4 * 1024 * 1024
TRUNCATED = "… [truncated]"


def encode_json(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def _cap_text(text, limit):
    if len(text) <= limit:
        return text
    return text[:max(0, limit - len(TRUNCATED))] + TRUNCATED[:limit]


def _encode_display_message(message, limit, *, focused=False):
    if limit is None:
        return encode_json(message)
    message = dict(message)
    preserve_text = focused and message.get("role") in {"user", "assistant"}
    # Keep stable identities and small structured values intact. Oversized
    # opaque tool payloads become a text preview, not an invalid partial JSON value.
    for key in ("content", "thinking", "command"):
        if isinstance(message.get(key), str) and not preserve_text:
            message[key] = _cap_text(message[key], limit)
    for key in ("toolArgs", "toolResult", "modelSystem", "hostedSearch", "error", "attachments",
                "sessionMessage", "voiceOrigin", "usage", "turnUsage", "planHistory", "skillMentions",
                "diagnostics"):
        value = message.get(key)
        if value is not None:
            encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
            if isinstance(value, str):
                message[key] = _cap_text(value, limit)
            elif len(encoded) > limit:
                if key in {"toolArgs", "toolResult"}:
                    message[key] = _cap_text(encoded, limit)
                elif key == "error" and isinstance(value, dict):
                    message[key] = {
                        **{name: value[name] for name in ("code", "retriable") if name in value},
                        "message": _cap_text(str(value.get("message", "")), limit),
                    }
                else:
                    del message[key]
    return encode_json(message)


def project_session_window(response, window, content_limit, compactions):
    _, count, pivot, focus, left, right, parent = window
    response.message_count = count
    # Reserve the largest possible cursor encodings up front. Each repeated
    # message's protobuf size includes its tag, length and escaped JSON bytes.
    response.message_start = response.message_end = count
    response.has_more_before = response.has_more_after = False
    if parent is not None:
        response.navigation_parent_json = _encode_display_message(parent, content_limit)
    remaining = MAX_SESSION_WINDOW_BYTES - response.ByteSize()
    messages = deque()
    start = end = pivot

    def take(message, *, focused=False, prepend=False):
        nonlocal remaining
        encoded = _encode_display_message(message, content_limit, focused=focused)
        size = host_pb2.Session(messages_json=[encoded]).ByteSize()
        if size > remaining:
            return False
        remaining -= size
        (messages.appendleft if prepend else messages.append)(encoded)
        return True

    if remaining < 0 or (focus is not None and not take(focus, focused=True)):
        raise OverflowError("Session history focus or metadata exceeds the gRPC response limit")
    if focus is not None:
        end += 1
    sides = [(iter(left), True), (iter(right), False)] if focus is not None else [(iter(left), True)]
    while sides:
        next_sides = []
        for rows, prepend in sides:
            row = next(rows, None)
            if row is None:
                continue
            if not take(json.loads(row["message_json"]), prepend=prepend):
                if not messages:
                    raise OverflowError("Session history row exceeds the gRPC response limit")
                continue
            if prepend:
                start -= 1
            else:
                end += 1
            next_sides.append((rows, prepend))
        sides = next_sides
    response.messages_json.extend(messages)
    # Display checkpoints carry no retained model tail; don't let historical
    # checkpoints crowd out the selected transcript page.
    checkpoints = []
    for record in reversed(compactions):
        if content_limit is not None:
            record = {**record, "summary": _cap_text(record["summary"], content_limit)}
        encoded = encode_json(record)
        size = host_pb2.Session(compactions_json=[encoded]).ByteSize()
        if size > remaining:
            break
        checkpoints.append(encoded)
        remaining -= size
    response.compactions_json.extend(reversed(checkpoints))
    response.message_start, response.message_end = start, end
    response.has_more_before, response.has_more_after = start > 0, end < count
    return response
