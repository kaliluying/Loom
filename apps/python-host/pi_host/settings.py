"""Settings and keyed state.

Settings are user preferences and keyed state is small per-feature data;
neither has a lifecycle of its own, but both are key/value rows the store
should not be carrying inline. HostStore mixes the class in.
"""

import json
import sqlite3
from typing import Any


class SettingMixin:
    """Settings and keyed state of one Host store."""

    def get_setting(self, key: str, ns: str = "app") -> Any:
        with self._lock:
            row = self._connection.execute(
                "SELECT value_json FROM kv WHERE ns = ? AND key = ?", (ns, key)
            ).fetchone()
            if row:
                try:
                    return json.loads(row[0])
                except (TypeError, ValueError, json.JSONDecodeError):
                    return None
            return None

    def set_setting(self, key: str, value: Any, ns: str = "app") -> None:
        with self._lock, self._connection:
            now = self._clock()
            self._connection.execute(
                """
                INSERT OR REPLACE INTO kv (ns, key, value_json, updated_at)
                VALUES (?, ?, ?, ?)
                """,
                (ns, key, json.dumps(value, separators=(",", ":"), allow_nan=False), now),
            )

    def update_setting(self, key: str, patch: dict[str, Any], ns: str = "app") -> dict[str, Any]:
        with self._lock, self._connection:
            row = self._connection.execute(
                "SELECT value_json FROM kv WHERE ns = ? AND key = ?", (ns, key)
            ).fetchone()
            try:
                current = json.loads(row[0]) if row else {}
            except (TypeError, ValueError) as error:
                raise ValueError("setting value is corrupt") from error
            if not isinstance(current, dict):
                raise ValueError("setting value is corrupt")
            current.update(patch)
            self._connection.execute(
                """
                INSERT OR REPLACE INTO kv (ns, key, value_json, updated_at)
                VALUES (?, ?, ?, ?)
                """,
                (ns, key, json.dumps(current, separators=(",", ":"), allow_nan=False), self._clock()),
            )
            return current

    def get_state(self, namespace: str, key: str) -> Any:
        return self.get_setting(key, namespace)

    def get_state_entry(self, namespace: str, key: str) -> tuple[bool, Any]:
        with self._lock:
            row = self._connection.execute(
                "SELECT value_json FROM kv WHERE ns = ? AND key = ?", (namespace, key)
            ).fetchone()
            if row is None:
                return False, None
            try:
                return True, json.loads(row[0])
            except (TypeError, ValueError, json.JSONDecodeError):
                return False, None

    def update_state(
        self, namespace: str, key: str, value: Any, *, merge_object: bool = False
    ) -> Any:
        if merge_object:
            if not isinstance(value, dict):
                raise ValueError("merged state must be an object")
            return self.update_setting(key, value, namespace)
        self.set_setting(key, value, namespace)
        return value

    def delete_state(self, namespace: str, key: str) -> bool:
        with self._lock, self._connection:
            cursor = self._connection.execute(
                "DELETE FROM kv WHERE ns = ? AND key = ?", (namespace, key)
            )
            return cursor.rowcount > 0
