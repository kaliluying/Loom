from __future__ import annotations

from pathlib import Path

import pytest

from pi_host.store import HostStore


@pytest.fixture
def store(tmp_path: Path) -> HostStore:
    """A closed-on-teardown store at host.sqlite."""
    db = tmp_path / "host.sqlite"
    opened = HostStore(db)
    yield opened
    opened.close()
