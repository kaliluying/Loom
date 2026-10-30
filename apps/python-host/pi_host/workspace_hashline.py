from __future__ import annotations

import hashlib


def normalize_text(data: bytes) -> tuple[str, str, bool, bool | None]:
    """Return LF text, line ending, BOM state, and UTF-16 byte order."""
    utf16 = True if data.startswith(b"\xff\xfe") else False if data.startswith(b"\xfe\xff") else None
    if utf16 is not None:
        body = data[2:]
        if len(body) % 2:
            raise UnicodeDecodeError("utf-16", data, len(data) - 1, len(data), "odd byte count")
        text = body.decode("utf-16-le" if utf16 else "utf-16-be")
        bom = False
    else:
        bom = data.startswith(b"\xef\xbb\xbf")
        body = data[3:] if bom else data
        text = body.decode("utf-8")
    ending = "crlf" if text.count("\r\n") > text.count("\n") - text.count("\r\n") else "lf"
    return text.replace("\r\n", "\n").replace("\r", "\n"), ending, bom, utf16


def encode_text(text: str, ending: str, bom: bool, utf16: bool | None = None) -> bytes:
    body = text.replace("\n", "\r\n") if ending == "crlf" else text
    if utf16 is not None:
        return b"\xff\xfe" + body.encode("utf-16-le") if utf16 else b"\xfe\xff" + body.encode("utf-16-be")
    encoded = body.encode("utf-8")
    return b"\xef\xbb\xbf" + encoded if bom else encoded


def split_lines(text: str) -> tuple[list[str], bool]:
    trailing = text.endswith("\n")
    lines = text.split("\n")
    if trailing:
        lines.pop()
    return ([] if text == "" else lines), trailing


def join_lines(lines: list[str], trailing: bool) -> str:
    if not lines:
        return "\n" if trailing else ""
    return "\n".join(lines) + ("\n" if trailing else "")


def tag_of_text(text: str) -> str:
    normalized = "\n".join(line.rstrip(" \t\r") for line in text.split("\n"))
    digest = hashlib.sha256(normalized.encode("utf-8")).digest()
    return f"{int.from_bytes(digest[-2:], 'big'):04X}"


def tag_of_bytes(data: bytes) -> str:
    text, _, _, _ = normalize_text(data)
    return tag_of_text(text)


def section_header(path: str, tag: str) -> str:
    return f"[{path}#{tag}]"
