# pyright: reportAttributeAccessIssue=none
"""Providers: their records, model catalog, and ordering.

A provider row holds where the desktop should send a turn, which models it
advertises, and what the user chose to pin. That is configuration, so it
lives here; HostStore mixes the class in and the RPC entry points are
unchanged.
"""

import json
import logging
import sqlite3
import uuid
from contextlib import contextmanager
from typing import Any

from .secrets import secret_ref_for_provider, secret_ref_for_provider_oauth


PROVIDER_SECRET_CLEANUP_NS = "internal.provider_secret_cleanup"
_LOG = logging.getLogger(__name__)


class ProviderMixin:
    """Provider configuration of one Host store."""

    def _queue_provider_secret_cleanup(self, *refs: str | None) -> None:
        self._connection.executemany(
            "INSERT OR IGNORE INTO kv (ns, key, value_json, updated_at) VALUES (?, ?, 'true', ?)",
            [(PROVIDER_SECRET_CLEANUP_NS, ref, self._now_ms()) for ref in refs if ref],
        )

    def _provider_secret_cleanup_pending(self, ref: str) -> bool:
        return self._connection.execute(
            "SELECT 1 FROM kv WHERE ns = ? AND key = ?", (PROVIDER_SECRET_CLEANUP_NS, ref),
        ).fetchone() is not None

    def _forget_provider_secret_cleanup(self, ref: str) -> None:
        self._connection.execute("DELETE FROM kv WHERE ns = ? AND key = ?", (PROVIDER_SECRET_CLEANUP_NS, ref))

    def _provider_api_key_reference(self, provider: dict[str, Any]) -> str | None:
        if provider.get("secret_ref"):
            return provider["secret_ref"]
        legacy_ref = secret_ref_for_provider(provider["id"])
        # A committed clear may still have a ciphertext awaiting cleanup.
        return None if self._provider_secret_cleanup_pending(legacy_ref) else legacy_ref

    def _recover_provider_secrets(self) -> None:
        with self._lock, self._connection:
            rows = self._connection.execute(
                "SELECT key, EXISTS(SELECT 1 FROM providers WHERE secret_ref = kv.key) AS in_use "
                "FROM kv WHERE ns = ?", (PROVIDER_SECRET_CLEANUP_NS,),
            ).fetchall()
            for ref, in_use in rows:
                if not in_use:
                    try:
                        self.secrets.delete(ref, durable=True)
                    except OSError:
                        _LOG.warning("Provider credential cleanup will be retried")
                        continue
                self._forget_provider_secret_cleanup(ref)

    @contextmanager
    def _provider_write(self):
        with self._lock:
            try:
                yield
            finally:
                try:
                    self._recover_provider_secrets()
                except sqlite3.Error:
                    _LOG.warning("Provider credential cleanup will be retried")

    def _stage_provider_secret(self, ref: str, value: str) -> None:
        # Persist the cleanup entry before the separate filesystem write.
        with self._connection:
            self._queue_provider_secret_cleanup(ref)
        self.secrets.set(ref, value, durable=True)

    def _provider_from_row(self, row: sqlite3.Row) -> dict[str, Any]:
        data = dict(row)
        data["enabled"] = bool(data.get("enabled", 1))
        auth_kind = data.get("auth_kind") or "api_key_and_base_url"
        secret_ref = data.get("secret_ref") or ""
        has_secret = False
        if auth_kind != "none" and secret_ref:
            try:
                has_secret = bool(self.secrets.has(secret_ref) and self.secrets.get(secret_ref))
            except Exception:
                has_secret = False
        data["has_secret"] = has_secret
        # A plugin OAuth row keeps its credential outside `secret_ref` (ADR 0259,
        # ADR 0320), so the row reports whether that signed-in credential exists.
        has_oauth = False
        if auth_kind == "oauth" and data.get("owner_plugin_id"):
            oauth_ref = secret_ref_for_provider_oauth(str(data.get("id") or ""))
            try:
                has_oauth = self.secrets.has(oauth_ref)
            except Exception:
                has_oauth = False
        data["has_oauth"] = has_oauth
        return data

    def list_providers(self, include_disabled: bool = False) -> list[dict[str, Any]]:
        with self._lock:
            query = "SELECT * FROM providers" if include_disabled else "SELECT * FROM providers WHERE enabled = 1"
            rows = self._connection.execute(query).fetchall()
            providers = [self._provider_from_row(r) for r in rows]
            saved_order = self.get_setting("providers.order", "app")
            ranks = {
                provider_id: index
                for index, provider_id in enumerate(saved_order or [])
                if isinstance(provider_id, str)
            }
            providers.sort(key=lambda provider: ranks.get(provider["id"], len(ranks) + int(provider.get("created_at_ms") or 0)))
            return providers

    def get_provider(self, id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._connection.execute("SELECT * FROM providers WHERE id = ?", (id,)).fetchone()
            return self._provider_from_row(row) if row else None

    def create_provider(
        self,
        *,
        id: str = "",
        name: str,
        vendor_key: str = "custom",
        base_url: str = "",
        api_style: str = "",
        auth_kind: str = "api_key_and_base_url",
        models_json: str = "[]",
        default_model_id: str = "",
        config_json: str = "{}",
        secret_value: str = "",
        enabled: bool = True,
    ) -> dict[str, Any]:
        name = name.strip()
        if not name:
            raise ValueError("name must not be empty")
        provider_id = id.strip() if id and id.strip() else self._id("provider")
        if len(provider_id) > 128:
            raise ValueError("provider id exceeds maximum length")
        now = self._now_ms()
        with self._provider_write():
            existing = self._connection.execute("SELECT 1 FROM providers WHERE id = ?", (provider_id,)).fetchone()
            if existing:
                raise ValueError("provider already exists")
            secret_ref = None
            if auth_kind != "none" and secret_value:
                secret_ref = secret_ref_for_provider(provider_id)
                self._stage_provider_secret(secret_ref, secret_value)
            with self._connection:
                self._connection.execute(
                    """
                    INSERT INTO providers (
                        id, name, vendor_key, base_url, api_style, auth_kind,
                        secret_ref, models_json, default_model_id, config_json,
                        enabled, created_at_ms, updated_at_ms
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        provider_id, name, vendor_key or "custom", base_url or "",
                        api_style or "", auth_kind or "api_key_and_base_url", secret_ref,
                        models_json or "[]", default_model_id or "", config_json or "{}",
                        1 if enabled else 0, now, now,
                    ),
                )
                if secret_ref:
                    self._forget_provider_secret_cleanup(secret_ref)
            row = self._connection.execute("SELECT * FROM providers WHERE id = ?", (provider_id,)).fetchone()
            return self._provider_from_row(row)

    @staticmethod
    def _configured_models(models_json: str | None) -> list[dict[str, Any]]:
        try:
            models = json.loads(models_json or "[]")
        except (TypeError, ValueError):
            return []
        if not isinstance(models, list):
            return []
        return [model for model in models if isinstance(model, dict) and str(model.get("id", "")).strip()]

    def _bound_model_ids(self, models_json: str | None, default_model_id: str | None) -> set[str]:
        ids = {str(model["id"]).strip().lower() for model in self._configured_models(models_json)}
        default = (default_model_id or "").strip().lower()
        if not ids and default:
            ids.add(default)
        return ids

    def update_provider(
        self,
        *,
        id: str,
        name: str | None = None,
        vendor_key: str | None = None,
        base_url: str | None = None,
        api_style: str | None = None,
        auth_kind: str | None = None,
        models_json: str | None = None,
        default_model_id: str | None = None,
        config_json: str | None = None,
        secret_value: str | None = None,
        enabled: bool | None = None,
    ) -> dict[str, Any]:
        with self._provider_write():
            row = self._connection.execute("SELECT * FROM providers WHERE id = ?", (id,)).fetchone()
            if not row:
                raise KeyError("provider not found")
            curr = dict(row)
            if curr.get("owner_plugin_id"):
                raise ValueError(
                    f"PROVIDER_OWNED_BY_PLUGIN: provider {id} is declared by plugin {curr['owner_plugin_id']}"
                )
            new_name = name.strip() if name is not None else curr["name"]
            if not new_name:
                raise ValueError("name must not be empty")
            new_vendor_key = vendor_key if vendor_key is not None else curr["vendor_key"]
            new_base_url = base_url if base_url is not None else curr["base_url"]
            new_api_style = api_style if api_style is not None else curr["api_style"]
            new_auth_kind = auth_kind if auth_kind is not None else curr["auth_kind"]
            new_models_json = models_json if models_json is not None else curr["models_json"]
            new_default_model_id = default_model_id if default_model_id is not None else curr["default_model_id"]
            new_config_json = config_json if config_json is not None else curr["config_json"]
            new_enabled = enabled if enabled is not None else bool(curr["enabled"])
            secret_ref = curr["secret_ref"]
            cleanup = []
            staged_ref = None
            if new_auth_kind == "none" or secret_value == "":
                cleanup = [secret_ref, secret_ref_for_provider(id)]
                if new_auth_kind == "none":
                    cleanup.append(secret_ref_for_provider_oauth(id))
                secret_ref = None
            elif secret_value is not None:
                cleanup = [secret_ref, secret_ref_for_provider(id)]
                secret_ref = f"{secret_ref_for_provider(id)}:{uuid.uuid4().hex}"
                self._stage_provider_secret(secret_ref, secret_value)
                staged_ref = secret_ref
            now = self._now_ms()
            with self._connection:
                self._queue_provider_secret_cleanup(*cleanup)
                self._connection.execute(
                    """
                    UPDATE providers SET
                        name = ?, vendor_key = ?, base_url = ?, api_style = ?,
                        auth_kind = ?, secret_ref = ?, models_json = ?, default_model_id = ?,
                        config_json = ?, enabled = ?, updated_at_ms = ?
                    WHERE id = ?
                    """,
                    (
                        new_name, new_vendor_key, new_base_url, new_api_style,
                        new_auth_kind, secret_ref, new_models_json, new_default_model_id,
                        new_config_json, 1 if new_enabled else 0, now, id,
                    ),
                )
                cache_key = f"models:{id}"
                if new_base_url != curr["base_url"] or new_api_style != curr["api_style"]:
                    self._connection.execute("DELETE FROM kv WHERE ns = 'provider_models' AND key = ?", (cache_key,))
                elif (new_models_json, new_default_model_id) != (curr["models_json"], curr["default_model_id"]):
                    old_ids = self._bound_model_ids(curr["models_json"], curr["default_model_id"])
                    new_ids = self._bound_model_ids(new_models_json, new_default_model_id)
                    removed = old_ids - new_ids
                    if removed:
                        cached = self.get_setting(cache_key, "provider_models")
                        if isinstance(cached, list):
                            kept = [model for model in cached if isinstance(model, dict)
                                    and str(model.get("modelId", "")).strip().lower() not in removed]
                            self._connection.execute(
                                "UPDATE kv SET value_json = ?, updated_at = ? WHERE ns = 'provider_models' AND key = ?",
                                (json.dumps(kept, separators=(",", ":")), self._clock(), cache_key),
                            )
                if staged_ref:
                    self._forget_provider_secret_cleanup(staged_ref)
            updated = self._connection.execute("SELECT * FROM providers WHERE id = ?", (id,)).fetchone()
            return self._provider_from_row(updated)

    def delete_provider(self, id: str) -> bool:
        with self._provider_write():
            with self._connection:
                row = self._connection.execute("SELECT * FROM providers WHERE id = ?", (id,)).fetchone()
                if not row:
                    return False
                if row["owner_plugin_id"]:
                    raise ValueError(
                        f"PROVIDER_OWNED_BY_PLUGIN: provider {id} is declared by plugin {row['owner_plugin_id']}"
                    )
                self._queue_provider_secret_cleanup(
                    row["secret_ref"], secret_ref_for_provider(id), secret_ref_for_provider_oauth(id),
                )
                self._connection.execute("DELETE FROM providers WHERE id = ?", (id,))
                self._connection.execute("DELETE FROM kv WHERE ns = 'provider_models' AND key = ?", (f"models:{id}",))
            return True

    def sync_plugin_providers(
        self,
        *,
        plugin_id: str,
        providers: list[dict[str, Any]],
        enabled: bool = True,
        delete_all: bool = False,
    ) -> list[dict[str, Any]]:
        """Materialize one plugin's `contributes.providers` as owned rows.

        The declaration is authoritative for the fields it owns; stored headers
        and the OAuth account stay untouched by a refresh.
        """
        plugin_id = (plugin_id or "").strip()
        if not plugin_id:
            raise ValueError("INVALID_ARGUMENT: pluginId is required")
        desired: dict[str, dict[str, Any]] = {}
        for item in providers:
            if not isinstance(item, dict):
                raise ValueError("INVALID_ARGUMENT: provider declaration is invalid")
            declaration_id = str(item.get("id") or "").strip()
            if not declaration_id or len(declaration_id) > 64:
                raise ValueError("INVALID_ARGUMENT: provider declaration id is invalid")
            row_id = f"plugin:{plugin_id}:{declaration_id}"
            if len(row_id) > 128:
                raise ValueError("INVALID_ARGUMENT: provider declaration id is too long")
            name = str(item.get("name") or "").strip()
            if not name:
                raise ValueError("INVALID_ARGUMENT: provider declaration name is required")
            try:
                models = json.loads(item.get("models_json") or "[]")
            except (TypeError, ValueError) as exc:
                raise ValueError("INVALID_ARGUMENT: provider declaration models are invalid") from exc
            if not isinstance(models, list) or not models:
                raise ValueError("INVALID_ARGUMENT: provider declaration needs at least one model")
            desired[row_id] = {
                "name": name,
                "vendor_key": str(item.get("vendor_key") or "custom"),
                "base_url": str(item.get("base_url") or ""),
                "api_style": str(item.get("api_style") or ""),
                "auth_kind": str(item.get("auth_kind") or "api_key_and_base_url"),
                "models_json": item.get("models_json") or "[]",
                "default_model_id": str(item.get("default_model_id") or ""),
                "config_json": item.get("config_json") or "{}",
            }
        now = self._now_ms()
        with self._provider_write():
            existing = {
                row["id"]: dict(row)
                for row in self._connection.execute(
                    "SELECT * FROM providers WHERE owner_plugin_id = ?", (plugin_id,)
                )
            }
            with self._connection:
                for row_id, row in existing.items():
                    if delete_all or row_id not in desired:
                        self._queue_provider_secret_cleanup(
                            row["secret_ref"],
                            secret_ref_for_provider(row_id),
                            secret_ref_for_provider_oauth(row_id),
                        )
                        self._connection.execute("DELETE FROM providers WHERE id = ?", (row_id,))
                        self._connection.execute(
                            "DELETE FROM kv WHERE ns = 'provider_models' AND key = ?",
                            (f"models:{row_id}",),
                        )
                if not delete_all:
                    for row_id, declaration in desired.items():
                        current = existing.get(row_id)
                        if current is None:
                            self._connection.execute(
                                """
                                INSERT INTO providers (
                                    id, name, vendor_key, base_url, api_style, auth_kind,
                                    secret_ref, models_json, default_model_id, config_json,
                                    enabled, owner_plugin_id, created_at_ms, updated_at_ms
                                ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
                                """,
                                (
                                    row_id, declaration["name"], declaration["vendor_key"],
                                    declaration["base_url"], declaration["api_style"],
                                    declaration["auth_kind"], declaration["models_json"],
                                    declaration["default_model_id"], declaration["config_json"],
                                    1 if enabled else 0, plugin_id, now, now,
                                ),
                            )
                            continue
                        self._connection.execute(
                            """
                            UPDATE providers SET
                                name = ?, vendor_key = ?, base_url = ?, api_style = ?,
                                auth_kind = ?, models_json = ?, default_model_id = ?,
                                config_json = ?, enabled = ?, updated_at_ms = ?
                            WHERE id = ?
                            """,
                            (
                                declaration["name"], declaration["vendor_key"],
                                declaration["base_url"], declaration["api_style"],
                                declaration["auth_kind"], declaration["models_json"],
                                declaration["default_model_id"], declaration["config_json"],
                                1 if enabled else 0, now, row_id,
                            ),
                        )
                        if (current["base_url"], current["api_style"]) != (
                            declaration["base_url"], declaration["api_style"]
                        ):
                            self._connection.execute(
                                "DELETE FROM kv WHERE ns = 'provider_models' AND key = ?",
                                (f"models:{row_id}",),
                            )
            rows = self._connection.execute(
                "SELECT * FROM providers WHERE owner_plugin_id = ? ORDER BY id ASC", (plugin_id,)
            ).fetchall()
            return [self._provider_from_row(row) for row in rows]

    def reorder_providers(self, *, id: str, target_id: str, placement: str) -> bool:
        if placement not in {"before", "after"}:
            raise ValueError("placement must be before or after")
        with self._lock, self._connection:
            ids = [row["id"] for row in self._connection.execute(
                "SELECT id FROM providers ORDER BY created_at_ms ASC, id ASC"
            )]
            saved = self.get_setting("providers.order", "app")
            if isinstance(saved, list):
                known = set(ids)
                ids = [value for value in saved if value in known] + [value for value in ids if value not in saved]
            try:
                source = ids.index(id)
                target = ids.index(target_id)
            except ValueError:
                return False
            if source == target:
                return True
            moved = ids.pop(source)
            destination = target + (1 if placement == "after" else 0)
            if source < destination:
                destination -= 1
            ids.insert(destination, moved)
            self.set_setting("providers.order", ids, "app")
            return True

    def list_provider_models(self, provider_id: str = "") -> list[dict[str, Any]]:
        providers = self.list_providers(include_disabled=True)
        selected = [p for p in providers if not provider_id or p["id"] == provider_id]
        result: list[dict[str, Any]] = []
        for provider in selected:
            for model in self._configured_models(provider.get("models_json")):
                result.append({
                    "providerId": provider["id"],
                    "modelId": str(model["id"]),
                    "displayName": str(model.get("name") or model.get("displayName") or model["id"]),
                    "source": "user",
                    "capabilities": model.get("capabilities", []),
                    "contextWindow": model.get("contextWindow"),
                    "discoveryState": None,
                })
            cached = self.get_setting(f"models:{provider['id']}", "provider_models")
            if isinstance(cached, list):
                result.extend(model for model in cached if isinstance(model, dict))
        return result

    def cache_provider_models(
        self, provider_id: str, models: list[dict[str, Any]], complete: bool, *,
        expected_base_url: str | None = None, expected_api_style: str | None = None,
    ) -> tuple[int, list[dict[str, Any]]]:
        normalized: list[dict[str, Any]] = []
        for model in models:
            if not isinstance(model, dict) or not str(model.get("modelId") or model.get("id") or "").strip():
                continue
            model_id = str(model.get("modelId") or model.get("id")).strip()
            normalized.append({
                "providerId": provider_id,
                "modelId": model_id,
                "displayName": str(model.get("displayName") or model.get("name") or model_id).strip() or model_id,
                "source": "discovered",
                "capabilities": model.get("capabilities", []),
                "contextWindow": model.get("contextWindow"),
                "discoveryState": "published",
            })
        with self._lock:
            provider = self.get_provider(provider_id)
            if provider is None:
                raise KeyError("provider not found")
            if expected_base_url is not None and expected_base_url != (provider["base_url"] or "").strip().rstrip("/"):
                return 0, []
            if expected_api_style is not None and expected_api_style != (provider["api_style"] or "chat_completions"):
                return 0, []
            current = self.get_setting(f"models:{provider_id}", "provider_models")
            current = [model for model in current if isinstance(model, dict)] if isinstance(current, list) else []
            by_id = {str(model.get("modelId", "")).strip().lower(): model for model in current}
            if complete and normalized:
                published_ids = {model["modelId"].lower() for model in normalized}
                configured_ids = self._bound_model_ids(provider["models_json"], provider["default_model_id"])
                for model_id in by_id.keys() - published_ids:
                    if model_id in configured_ids:
                        by_id[model_id]["discoveryState"] = "unlisted"
                    else:
                        del by_id[model_id]
            for model in normalized:
                by_id[model["modelId"].lower()] = model
            self.set_setting(f"models:{provider_id}", list(by_id.values()), "provider_models")
            return len(normalized), self.list_provider_models(provider_id)
