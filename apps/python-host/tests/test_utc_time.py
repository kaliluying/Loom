from datetime import datetime, timedelta, timezone

import pytest

from pi_host.utc_time import utc_iso


def test_utc_iso_uses_z_suffix():
    value = datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone.utc)
    assert utc_iso(value) == "2026-01-02T03:04:05Z"


def test_utc_iso_rejects_other_offsets():
    value = datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone(timedelta(hours=8)))
    with pytest.raises(ValueError, match="UTC"):
        utc_iso(value)
