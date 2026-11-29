from __future__ import annotations

from datetime import datetime, timezone


def utc_now_iso() -> str:
    """Current UTC time as an ISO string ending in Z."""
    return utc_iso(datetime.now(timezone.utc))


def utc_iso(value: datetime) -> str:
    """A UTC datetime as an ISO string ending in Z."""
    if value.tzinfo != timezone.utc:
        raise ValueError("utc_iso requires a UTC datetime")
    return value.isoformat().replace("+00:00", "Z")
