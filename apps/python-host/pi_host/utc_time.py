from __future__ import annotations

from datetime import datetime, timezone


def utc_now_iso() -> str:
    """Current UTC time as an ISO string ending in Z."""
    return utc_iso(datetime.now(timezone.utc))


def utc_iso(value: datetime) -> str:
    """An aware datetime as an ISO string ending in Z."""
    return value.isoformat().replace("+00:00", "Z")
