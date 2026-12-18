# pyright: reportAttributeAccessIssue=none
"""Turn messages: appending, usage, and compaction.

A turn's messages are written while the agent streams and rewritten when
it settles, and each write keeps the search column, the usage totals, and
the compaction window in step. That is one concern, so it lives here;
HostStore mixes the class in.
"""

import json
import math
import sqlite3
from datetime import datetime, timezone
from typing import Any

from .utc_time import utc_iso


class TurnMessageMixin:
    """Message and usage writes of one Host store."""

    def _message_revision(self, session_id: str, root_user_id: str, index: int) -> sqlite3.Row:
        row = self._connection.execute(
            """SELECT * FROM message_revisions
               WHERE session_id = ? AND root_user_id = ? AND revision_index = ?""",
            (session_id, root_user_id, index),
        ).fetchone()
        if row is None:
            raise KeyError("message revision not found")
        return row

    def _usage_history(self, params: dict[str, Any]) -> dict[str, Any]:
        bucket = str(params.get("bucket") or "day")
        if bucket not in {"day", "week", "month"}:
            bucket = "day"
        with self._lock:
            rows = self._connection.execute(
                "SELECT updated_at_ms, usage_json FROM turns WHERE status = 'completed' ORDER BY updated_at_ms ASC"
            ).fetchall()
        totals = {"inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0, "reasoningTokens": 0, "turnCount": 0}
        grouped: dict[str, dict[str, Any]] = {}
        for row in rows:
            try:
                usage = json.loads(row["usage_json"] or "{}")
            except (TypeError, ValueError, json.JSONDecodeError):
                usage = {}
            if not isinstance(usage, dict):
                usage = {}
            if isinstance(usage.get("operations"), list):
                merged = {key: sum(int(item.get(key) or 0) for item in usage["operations"] if isinstance(item, dict)) for key in ("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens")}
            else:
                merged = {key: int(usage.get(key) or 0) for key in ("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens")}
            dt = datetime.fromtimestamp(row["updated_at_ms"] / 1000, timezone.utc)
            key = dt.strftime("%Y-%m") if bucket == "month" else (f"{dt.isocalendar().year}-W{dt.isocalendar().week:02d}" if bucket == "week" else dt.strftime("%Y-%m-%d"))
            item = grouped.setdefault(key, {"date": key, "timestamp": row["updated_at_ms"], **{name: 0 for name in merged}, "turnCount": 0})
            for name, value in merged.items():
                item[name] += value
                totals[name] += value
            item["turnCount"] += 1
            totals["turnCount"] += 1
        return {"bucket": bucket, "items": list(grouped.values()), "totals": totals}

    def append_compaction(
        self, session_id: str, compaction: dict[str, Any], idempotency_key: str = ""
    ) -> dict[str, Any]:
        if not isinstance(compaction, dict):
            raise ValueError("compaction must be an object")

        def field(camel: str, snake: str) -> Any:
            value = compaction.get(camel)
            return compaction.get(snake) if value is None else value

        def optional_string(value: Any) -> str | None:
            if value is None or value == "":
                return None
            if not isinstance(value, str):
                raise ValueError("invalid compaction string")
            return value.strip() or None

        request_hash = self._command_request_hash(
            idempotency_key,
            {"operation": "AppendCompaction", "sessionId": session_id, "compaction": compaction},
        )
        compaction_id = optional_string(compaction.get("id"))
        summary = optional_string(compaction.get("summary"))
        through_msg_id = optional_string(field("throughMessageId", "through_message_id"))
        tokens_before = field("tokensBefore", "tokens_before")
        if (
            not compaction_id
            or not summary
            or not through_msg_id
            or not isinstance(tokens_before, int)
            or isinstance(tokens_before, bool)
            or tokens_before < 0
            or tokens_before > 9_007_199_254_740_991
        ):
            raise ValueError("invalid compaction record")
        first_kept_str = optional_string(field("firstKeptMessageId", "first_kept_message_id"))
        usage = compaction.get("usage")
        retained_tail = field("retainedTail", "retained_tail")
        if retained_tail is not None and (
            not isinstance(retained_tail, list)
            or any(not isinstance(item, dict) or not isinstance(item.get("role"), str) for item in retained_tail)
        ):
            raise ValueError("retainedTail must contain message objects")
        details = compaction.get("details")
        provider_id = optional_string(field("providerId", "provider_id"))
        model_id = optional_string(field("modelId", "model_id"))
        now_ms = self._clock()
        created_at_ms = now_ms
        created_at_val = compaction.get("createdAt") or compaction.get("created_at")
        if isinstance(created_at_val, str) and created_at_val.strip():
            try:
                dt = datetime.fromisoformat(created_at_val.replace("Z", "+00:00"))
                created_at_ms = int(dt.timestamp() * 1000)
            except Exception:
                created_at_ms = now_ms
        elif "createdAtMs" in compaction:
            created_at_ms = compaction["createdAtMs"]
            if (
                not isinstance(created_at_ms, int)
                or isinstance(created_at_ms, bool)
                or abs(created_at_ms) > 8_640_000_000_000_000
            ):
                raise ValueError("invalid compaction createdAtMs")

        with self._lock, self._connection:
            self._connection.execute("BEGIN IMMEDIATE")
            self.get_session(session_id)
            previous = self._command_result(idempotency_key, request_hash, session_id)
            if previous is not None:
                return previous
            if self._connection.execute(
                "SELECT 1 FROM session_compactions WHERE id = ?", (compaction_id,)
            ).fetchone():
                raise RuntimeError("compaction already exists")
            seq_row = self._connection.execute(
                "SELECT COALESCE(MAX(sequence), 0) + 1 FROM session_compactions WHERE session_id = ?",
                (session_id,),
            ).fetchone()
            seq = seq_row[0] if seq_row else 1
            self._connection.execute(
                """
                INSERT INTO session_compactions (
                    id, session_id, summary, first_kept_message_id, through_message_id,
                    tokens_before, usage_json, retained_tail_json, details_json,
                    provider_id, model_id, created_at_ms, sequence
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    compaction_id,
                    session_id,
                    summary,
                    first_kept_str,
                    through_msg_id,
                    tokens_before,
                    self._json(usage) if usage is not None else None,
                    self._json(retained_tail) if retained_tail is not None else None,
                    self._json(details) if details is not None else None,
                    str(provider_id) if provider_id else None,
                    str(model_id) if model_id else None,
                    created_at_ms,
                    seq,
                ),
            )
            created_iso = utc_iso(datetime.fromtimestamp(created_at_ms / 1000, timezone.utc))
            record: dict[str, Any] = {
                "id": compaction_id,
                "sessionId": session_id,
                "summary": summary,
                "throughMessageId": through_msg_id,
                "tokensBefore": tokens_before,
                "createdAt": created_iso,
            }
            if first_kept_str:
                record["firstKeptMessageId"] = first_kept_str
            if usage is not None:
                record["usage"] = usage
            if retained_tail is not None:
                record["retainedTail"] = retained_tail
            if details is not None:
                record["details"] = details
            if provider_id:
                record["providerId"] = str(provider_id)
            if model_id:
                record["modelId"] = str(model_id)
            if idempotency_key:
                self._connection.execute(
                    "INSERT INTO idempotency(session_id, idempotency_key, request_hash, result_json) "
                    "VALUES (?, ?, ?, ?)",
                    (session_id, idempotency_key, request_hash, self._json(record)),
                )
            return record

    def list_compactions(self, session_id: str, *, display: bool = False) -> list[dict[str, Any]]:
        with self._lock:
            self.get_session(session_id)
            columns = (
                "id, session_id, summary, through_message_id, tokens_before, created_at_ms, "
                "first_kept_message_id, NULL AS usage_json, NULL AS retained_tail_json, details_json, "
                "provider_id, model_id" if display else "*"
            )
            rows = self._connection.execute(
                f"""
                SELECT {columns} FROM session_compactions
                WHERE session_id = ?
                ORDER BY sequence ASC
                """,
                (session_id,),
            ).fetchall()
            compactions = []
            for row in rows:
                created_iso = utc_iso(datetime.fromtimestamp(row["created_at_ms"] / 1000, timezone.utc))
                record: dict[str, Any] = {
                    "id": row["id"],
                    "sessionId": row["session_id"],
                    "summary": row["summary"],
                    "throughMessageId": row["through_message_id"],
                    "tokensBefore": row["tokens_before"],
                    "createdAt": created_iso,
                }
                if row["first_kept_message_id"]:
                    record["firstKeptMessageId"] = row["first_kept_message_id"]
                if row["usage_json"]:
                    record["usage"] = json.loads(row["usage_json"])
                if row["retained_tail_json"]:
                    record["retainedTail"] = json.loads(row["retained_tail_json"])
                if row["details_json"]:
                    record["details"] = json.loads(row["details_json"])
                if row["provider_id"]:
                    record["providerId"] = row["provider_id"]
                if row["model_id"]:
                    record["modelId"] = row["model_id"]
                compactions.append(record)
            return compactions

    @staticmethod
    def _validate_turn_message(message: object) -> dict[str, Any]:
        if not isinstance(message, dict):
            raise ValueError("turn messages must be JSON objects")
        role = message.get("role")
        if role not in {"user", "assistant", "system", "tool"}:
            raise ValueError("turn messages have an unsupported role")
        if not isinstance(message.get("id"), str) or not message["id"]:
            raise ValueError("turn messages require an id")
        if role == "tool":
            if not isinstance(message.get("toolCallId"), str) or not message["toolCallId"]:
                raise ValueError("tool messages require a toolCallId")
            if not isinstance(message.get("toolName"), str) or not message["toolName"]:
                raise ValueError("tool messages require a toolName")
        elif "toolCallId" in message or "toolName" in message or "tool_calls" in message:
            raise ValueError("tool call fields require a tool message")
        return message

    def _message_row(self, session_id: str, message_id: str) -> sqlite3.Row | None:
        indexed = self._connection.execute(
            """SELECT tm.* FROM turn_messages tm
               JOIN turns t ON t.id = tm.turn_id
               WHERE t.session_id = ? AND tm.message_id = ?
               ORDER BY t.created_at_ms, t.rowid, tm.sequence LIMIT 1""",
            (session_id, message_id),
        ).fetchone()
        if indexed is not None:
            return indexed
        rows = self._connection.execute(
            """SELECT tm.* FROM turn_messages tm
               JOIN turns t ON t.id = tm.turn_id
               WHERE t.session_id = ? AND tm.message_id IS NULL
               ORDER BY t.created_at_ms, t.rowid, tm.sequence""",
            (session_id,),
        ).fetchall()
        for row in rows:
            try:
                if json.loads(row["message_json"]).get("id") == message_id:
                    return row
            except (TypeError, ValueError, json.JSONDecodeError):
                continue
        return None

    def _upsert_turn_message(self, turn_id: str, message: dict[str, Any]) -> bool:
        encoded = self._json(message)
        message_id = message["id"]
        existing_row = self._connection.execute(
            "SELECT turn_id, sequence, message_json FROM turn_messages WHERE turn_id = ? AND message_id = ? LIMIT 1",
            (turn_id, message_id),
        ).fetchone()
        if existing_row is None:
            legacy_rows = self._connection.execute(
                "SELECT turn_id, sequence, message_json FROM turn_messages WHERE turn_id = ? AND message_id IS NULL",
                (turn_id,),
            ).fetchall()
            for row in legacy_rows:
                try:
                    previous = json.loads(row["message_json"])
                except (TypeError, ValueError, json.JSONDecodeError):
                    continue
                if previous.get("id") == message_id:
                    existing_row = row
                    break
        if existing_row is not None:
            try:
                previous = json.loads(existing_row["message_json"])
            except (TypeError, ValueError, json.JSONDecodeError):
                previous = {}
            if previous.get("status") == "streaming" and message.get("status") != "streaming":
                self._connection.execute(
                    "UPDATE turn_messages SET message_json = ?, search_text = ?, message_id = ? WHERE turn_id = ? AND sequence = ?",
                    (encoded, self._search_text(message), message_id, turn_id, existing_row["sequence"]),
                )
            return False
        sequence = self._connection.execute(
            "SELECT COALESCE(MAX(sequence), -1) + 1 FROM turn_messages WHERE turn_id = ?",
            (turn_id,),
        ).fetchone()[0]
        self._connection.execute(
            "INSERT INTO turn_messages(turn_id, sequence, message_json, search_text, message_id) VALUES (?, ?, ?, ?, ?)",
            (turn_id, sequence, encoded, self._search_text(message), message_id),
        )
        return True

    def _clear_inflight_if_message(self, session_id: str, message_id: str) -> None:
        row = self._connection.execute(
            "SELECT value_json FROM kv WHERE ns = 'session_inflight' AND key = ?",
            (session_id,),
        ).fetchone()
        if row is None:
            return
        try:
            checkpoint = json.loads(row["value_json"])
        except (TypeError, ValueError, json.JSONDecodeError):
            return
        if isinstance(checkpoint, dict) and isinstance(checkpoint.get("message"), dict) and checkpoint["message"].get("id") == message_id:
            self._connection.execute(
                "DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?", (session_id,)
            )

    def append_message(
        self, session_id: str, message: dict[str, Any], turn_id: str = ""
    ) -> dict[str, Any]:
        message = self._validate_turn_message(message)
        if not session_id or not message["id"]:
            raise ValueError("session_id and message id are required")
        with self._lock, self._connection:
            self.get_session(session_id)
            resolved_turn_id = turn_id.strip()
            if not resolved_turn_id:
                raise ValueError("turn_id is required for transcript messages")
            turn = self._connection.execute(
                "SELECT id FROM turns WHERE id = ? AND session_id = ?",
                (resolved_turn_id, session_id),
            ).fetchone()
            if turn is None:
                raise KeyError("turn not found")
            existing = self._message_row(session_id, message["id"])
            if existing is not None and existing["turn_id"] != resolved_turn_id:
                return {"ok": True, "duplicate": True}
            inserted = self._upsert_turn_message(resolved_turn_id, message)
            if message["role"] == "assistant" and message.get("status") != "streaming":
                self._clear_inflight_if_message(session_id, message["id"])
            return {"ok": True, "duplicate": not inserted}

    @classmethod
    def _validate_usage(cls, usage: Any) -> None:
        records = cls._usage_operations(usage)
        if not records:
            raise ValueError("usage requires a physical operation identity")
        token_fields = ("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "totalTokens")
        for record in records:
            if not isinstance(record.get("operationId"), str) or not record["operationId"]:
                raise ValueError("usage operationId required")
            for field in token_fields:
                if field in record and (type(record[field]) is not int or record[field] < 0):
                    raise ValueError("invalid usage token count")

    @classmethod
    def _merge_usage(cls, existing: Any, incoming: Any) -> Any:
        left = cls._usage_operations(existing)
        right = cls._usage_operations(incoming)
        if not left and not right:
            return incoming
        records: list[dict[str, Any]] = []
        for record in [*left, *right]:
            operation_id = record.get("operationId")
            if not isinstance(operation_id, str):
                continue
            previous = next((item for item in records if item.get("operationId") == operation_id), None)
            if previous is None:
                records.append(record)
                continue
            current_total = int(record.get("totalTokens") or 0)
            previous_total = int(previous.get("totalTokens") or 0)
            current_cost = record.get("cost") if isinstance(record.get("cost"), dict) else None
            previous_cost = previous.get("cost") if isinstance(previous.get("cost"), dict) else None
            current_known = isinstance(current_cost, dict) and all(
                isinstance(current_cost.get(key), (int, float)) and math.isfinite(current_cost[key]) and current_cost[key] >= 0
                for key in ("input", "output", "cacheRead", "cacheWrite", "total")
            ) and record.get("costStatus") != "unknown"
            previous_known = isinstance(previous_cost, dict) and all(
                isinstance(previous_cost.get(key), (int, float)) and math.isfinite(previous_cost[key]) and previous_cost[key] >= 0
                for key in ("input", "output", "cacheRead", "cacheWrite", "total")
            ) and previous.get("costStatus") != "unknown"
            if current_total > previous_total or (current_total == previous_total and (not previous_known or (current_known and record.get("costStatus") == "reported"))):
                records[records.index(previous)] = record
        if not records:
            return incoming
        token_fields = ("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "totalTokens")
        merged: dict[str, Any] = {}
        for field in token_fields:
            left_total = sum(int(record.get(field) or 0) for record in left)
            right_total = sum(int(record.get(field) or 0) for record in right)
            existing_total = int(existing.get(field) or 0) if isinstance(existing, dict) else 0
            incoming_total = int(incoming.get(field) or 0) if isinstance(incoming, dict) else 0
            residual = max(existing_total - left_total, incoming_total - right_total, 0)
            total = sum(int(record.get(field) or 0) for record in records) + residual
            if total or field in {"inputTokens", "outputTokens", "totalTokens"} or (isinstance(existing, dict) and field in existing) or (isinstance(incoming, dict) and field in incoming):
                merged[field] = total
        costs = [record.get("cost") for record in records]
        has_legacy = any(
            (isinstance(existing, dict) and int(existing.get(field) or 0) > sum(int(record.get(field) or 0) for record in left))
            or (isinstance(incoming, dict) and int(incoming.get(field) or 0) > sum(int(record.get(field) or 0) for record in right))
            for field in token_fields
        )
        valid_costs = [
            cost
            for cost in costs
            if isinstance(cost, dict)
            and all(
                isinstance(cost.get(key), (int, float))
                and math.isfinite(cost[key])
                and cost[key] >= 0
                for key in ("input", "output", "cacheRead", "cacheWrite", "total")
            )
        ]
        if not has_legacy and len(valid_costs) == len(costs):
            merged["cost"] = {key: sum(float(cost[key]) for cost in valid_costs) for key in ("input", "output", "cacheRead", "cacheWrite", "total")}
            merged["costStatus"] = "reported" if all(record.get("costStatus") == "reported" for record in records) else "estimated"
        else:
            merged["costStatus"] = "unknown"
        merged["aggregation"] = "aggregate"
        merged["operations"] = records
        return merged

    def record_usage(self, session_id: str, turn_id: str, usage: Any) -> bool:
        self._validate_usage(usage)
        with self._lock, self._connection:
            row = self._connection.execute(
                "SELECT usage_json, result_json FROM turns WHERE id = ? AND session_id = ?",
                (turn_id, session_id),
            ).fetchone()
            if row is None:
                return False
            existing = json.loads(row["usage_json"]) if row["usage_json"] else None
            merged = self._merge_usage(existing, usage)
            encoded = self._json(merged)
            self._connection.execute(
                "UPDATE turns SET usage_json = ? WHERE id = ? AND session_id = ?",
                (encoded, turn_id, session_id),
            )
            if row["result_json"]:
                result = json.loads(row["result_json"])
                result["usage"] = merged
                self._connection.execute(
                    "UPDATE turns SET result_json = ? WHERE id = ?", (self._json(result), turn_id)
                )
            return True

    def save_inflight_message(
        self, session_id: str, turn_id: str, message: dict[str, Any]
    ) -> bool:
        message = self._validate_turn_message(message)
        if message["role"] != "assistant":
            raise ValueError("in-flight checkpoint must be an assistant message")
        if not str(message.get("content") or "").strip() and not str(message.get("thinking") or "").strip():
            return False
        with self._lock, self._connection:
            self.get_session(session_id)
            if turn_id:
                turn = self._connection.execute(
                    "SELECT 1 FROM turns WHERE id = ? AND session_id = ?", (turn_id, session_id)
                ).fetchone()
                if turn is None:
                    raise KeyError("turn not found")
            existing = self._message_row(session_id, message["id"])
            if existing is not None:
                previous = json.loads(existing["message_json"])
                if previous.get("status") != "streaming":
                    self._clear_inflight_if_message(session_id, message["id"])
                    return False
            self.set_setting(
                session_id,
                {"turnId": turn_id, "message": message, "savedAt": self._clock()},
                "session_inflight",
            )
            return True

    def recover_inflight_messages(self, *, session_id: str | None = None) -> int:
        recovered = 0
        with self._lock, self._connection:
            if session_id:
                rows = self._connection.execute(
                    "SELECT key, value_json FROM kv WHERE ns = 'session_inflight' AND key = ?",
                    (session_id,),
                ).fetchall()
            else:
                rows = self._connection.execute(
                    "SELECT key, value_json FROM kv WHERE ns = 'session_inflight'"
                ).fetchall()
            for row in rows:
                row_session_id = str(row["key"])
                try:
                    checkpoint = json.loads(row["value_json"])
                    message = self._validate_turn_message(checkpoint["message"])
                    turn_id = str(checkpoint.get("turnId") or "")
                except (KeyError, TypeError, ValueError, json.JSONDecodeError):
                    self._connection.execute(
                        "DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?", (row_session_id,)
                    )
                    continue
                session = self._connection.execute("SELECT 1 FROM sessions WHERE id = ?", (row_session_id,)).fetchone()
                turn = self._connection.execute(
                    "SELECT status FROM turns WHERE id = ? AND session_id = ?", (turn_id, row_session_id)
                ).fetchone() if turn_id else None
                if session is None or turn is None:
                    self._connection.execute(
                        "DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?", (row_session_id,)
                    )
                    continue
                existing = self._message_row(row_session_id, message["id"])
                if existing is not None:
                    previous = json.loads(existing["message_json"])
                    if previous.get("status") != "streaming":
                        self._connection.execute(
                            "DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?", (row_session_id,)
                        )
                        continue
                message = {**message, "status": "complete" if turn["status"] == "completed" else "aborted"}
                self._upsert_turn_message(turn_id, message)
                self._connection.execute(
                    "DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?", (row_session_id,)
                )
                recovered += 1
        return recovered

    def _recover_inflight_for_turn(self, session_id: str, turn_id: str) -> dict[str, Any] | None:
        with self._lock:
            found, checkpoint = self.get_state_entry("session_inflight", session_id)
            if not found or not isinstance(checkpoint, dict):
                return None
            message = checkpoint.get("message")
            if not isinstance(message, dict) or str(checkpoint.get("turnId") or "") != turn_id:
                return None
            message_id = str(message.get("id") or "")
            if not message_id or self.recover_inflight_messages(session_id=session_id) != 1:
                return None
            for row in self._connection.execute(
                "SELECT message_json FROM turn_messages WHERE turn_id = ? AND (message_id = ? OR message_id IS NULL) ORDER BY sequence",
                (turn_id, message_id),
            ).fetchall():
                try:
                    value = json.loads(row["message_json"])
                except (TypeError, ValueError, json.JSONDecodeError):
                    continue
                if value.get("id") == message_id:
                    return value
            return None
