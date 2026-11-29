from __future__ import annotations


def workspace_tool_result(status: str, code: str, text: str) -> dict:
    """The tool result shape write, edit, and shell all return."""
    return {
        "status": status,
        "errorCode": code,
        "content": [{"kind": "text", "text": text}],
        "truncated": False,
        "sha256": "",
    }
