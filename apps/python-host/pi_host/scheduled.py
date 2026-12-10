# pyright: reportAttributeAccessIssue=none
"""Scheduled tasks and their run history.

The cadence math, the row projections, and the store methods that create,
update, and dispatch a scheduled task. They sit apart from session
persistence because a schedule outlives every session it runs in.
HostStore mixes the class in, so call sites are unchanged.
"""

import json
import sqlite3
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .utc_time import utc_iso

def _ms_to_iso(ms: int | None) -> str | None:
    if ms is None:
        return None
    return utc_iso(datetime.fromtimestamp(ms / 1000.0, timezone.utc))


CADENCES = ("manual", "hourly", "interval", "daily", "weekly")


class ScheduledTaskMixin:
    """Scheduled tasks of one Host store."""

    # fmt: off
    def _recover_scheduled_runs(self) -> None:
        now = self._now_ms()
        with self._lock, self._connection:
            self._connection.execute(
                "UPDATE task_runs SET status = 'aborted', error_code = COALESCE(error_code, 'INTERRUPTED'), ended_at = ? "
                "WHERE status = 'running'",
                (now,),
            )
            rows = self._connection.execute(
                "SELECT id, cadence, config_json FROM scheduled_tasks WHERE enabled = 1"
            ).fetchall()
            for row in rows:
                try:
                    config = json.loads(row["config_json"])
                except Exception:
                    continue
                schedule = config.get("schedule")
                if schedule and row["cadence"] != "manual":
                    next_run = _next_schedule_occurrence(schedule, row["cadence"], now)
                    config["nextRunAt"] = next_run
                    self._connection.execute(
                        "UPDATE scheduled_tasks SET config_json = ? WHERE id = ?",
                        (json.dumps(config), row["id"]),
                    )

    def create_scheduled_task(self, params: dict[str, Any], now_ms: int | None = None) -> dict[str, Any]:
        prompt = str(params.get("prompt") or "").strip()
        if not prompt:
            raise ValueError("prompt required")
        title = str(params.get("title") or "").strip()
        if not title:
            title = prompt[:80] if prompt else "Scheduled task"
        else:
            title = title[:80]
        cadence = _normalize_cadence(params.get("cadence"))
        _validate_execution_input(params)
        schedule = params.get("schedule")
        if isinstance(schedule, dict):
            _validate_schedule(schedule)
            schedule = _normalize_schedule_dict(schedule)
        else:
            schedule = None
        if cadence == "interval":
            if not schedule or (schedule.get("interval_minutes") is None and schedule.get("intervalMinutes") is None):
                raise ValueError("an interval schedule requires intervalMinutes")
        now = now_ms if now_ms is not None else self._now_ms()
        next_run = _next_schedule_occurrence(schedule, cadence, now)
        config: dict[str, Any] = {}
        if schedule is not None:
            config["schedule"] = schedule
            if cadence in ("daily", "weekly"):
                config["calendarConfigured"] = True
        config["nextRunAt"] = next_run
        workspace = params.get("workspacePath") or params.get("workspace_path")
        if workspace:
            config["workspacePath"] = str(self.canonical_project_root(workspace))
        perm = params.get("permissionMode") or params.get("permission_mode")
        if perm:
            config["permissionMode"] = perm
        prov = params.get("providerId") or params.get("provider_id")
        mod = params.get("modelId") or params.get("model_id")
        if prov and mod:
            config["providerId"] = prov
            config["modelId"] = mod
        thinking = params.get("thinkingLevel") or params.get("thinking_level")
        if thinking:
            config["thinkingLevel"] = thinking
        config["sessionMode"] = params.get("sessionMode") or params.get("session_mode") or "perRun"
        config["mode"] = params.get("mode") or "agent"
        task_id = str(params.get("id") or uuid.uuid4())
        enabled = 1 if params.get("enabled", True) else 0
        config_json = json.dumps(config)
        with self._lock, self._connection:
            self._connection.execute(
                "INSERT INTO scheduled_tasks (id, title, prompt, cadence, enabled, config_json, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (task_id, title, prompt, cadence, enabled, config_json, now, now),
            )
        res = self.get_scheduled_task(task_id)
        assert res is not None
        return res

    def get_scheduled_task(self, task_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._connection.execute(
                "SELECT * FROM scheduled_tasks WHERE id = ?", (task_id,)
            ).fetchone()
            return _task_dict_from_row(row) if row else None

    def list_scheduled_tasks(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._connection.execute(
                "SELECT * FROM scheduled_tasks ORDER BY created_at DESC"
            ).fetchall()
            return [_task_dict_from_row(row) for row in rows]

    def import_scheduled_tasks(self, tasks: list[Any]) -> int:
        imported = 0
        now = self._now_ms()

        def timestamp(value: Any, fallback: int) -> int:
            if not isinstance(value, str) or not value.strip():
                return fallback
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return int(parsed.timestamp() * 1000)

        with self._lock, self._connection:
            for task in tasks:
                if not isinstance(task, dict):
                    continue
                task_id = task.get("id")
                prompt = task.get("prompt")
                if not isinstance(task_id, str) or not task_id:
                    continue
                if not isinstance(prompt, str):
                    continue
                title = task.get("title") if isinstance(task.get("title"), str) else "Scheduled task"
                cadence = _normalize_cadence(task.get("cadence") if isinstance(task.get("cadence"), str) else None)
                created_at = timestamp(task.get("createdAt"), now)
                updated_at = timestamp(task.get("updatedAt"), created_at)
                last_run_at = timestamp(task.get("lastRunAt"), 0) if task.get("lastRunAt") else None
                raw_config = task.get("configJson", task.get("config_json", task.get("config")))
                if isinstance(raw_config, dict):
                    config = dict(raw_config)
                elif isinstance(raw_config, str):
                    try:
                        parsed = json.loads(raw_config)
                    except (TypeError, ValueError, json.JSONDecodeError):
                        parsed = {}
                    config = dict(parsed) if isinstance(parsed, dict) else {}
                else:
                    config = {}
                if _validate_import_execution_input(task):
                    for key in ("thinkingLevel", "permissionMode", "providerId", "modelId", "sessionMode"):
                        if key in task:
                            if task[key] is None:
                                config.pop(key, None)
                            else:
                                config[key] = task[key]
                explicit_mode = task.get("mode", task.get("operatingMode"))
                mode = explicit_mode if isinstance(explicit_mode, str) and explicit_mode in {"agent", "plan", "goal"} else config.get("mode", "agent")
                config["mode"] = mode if isinstance(mode, str) and mode in {"agent", "plan", "goal"} else "agent"
                cursor = self._connection.execute(
                    "INSERT OR IGNORE INTO scheduled_tasks "
                    "(id, title, prompt, cadence, enabled, config_json, last_run_at, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        task_id,
                        title,
                        prompt,
                        cadence,
                        int(task.get("enabled", True) is not False),
                        self._json(config),
                        last_run_at,
                        created_at,
                        updated_at,
                    ),
                )
                imported += max(cursor.rowcount, 0)
        return imported

    def update_scheduled_task(self, params: dict[str, Any], now_ms: int | None = None) -> dict[str, Any] | None:
        task_id = str(params.get("id") or "").strip()
        if not task_id:
            return None
        with self._lock:
            row = self._connection.execute(
                "SELECT * FROM scheduled_tasks WHERE id = ?", (task_id,)
            ).fetchone()
        if not row:
            return None
        _validate_execution_input(params)
        try:
            config = json.loads(row["config_json"])
        except Exception as exc:
            raise ValueError("scheduled task config is corrupt") from exc
        if not isinstance(config, dict):
            raise ValueError("scheduled task config is corrupt")
        cadence = _normalize_cadence(params.get("cadence")) if "cadence" in params and params["cadence"] is not None else row["cadence"]
        if params.get("clear_schedule"):
            config.pop("schedule", None)
            config["calendarConfigured"] = False
            schedule = None
        elif "schedule" in params and params["schedule"] is not None:
            schedule = params["schedule"]
            _validate_schedule(schedule)
            schedule = _normalize_schedule_dict(schedule)
            config["schedule"] = schedule
            if cadence in ("daily", "weekly"):
                config["calendarConfigured"] = True
        else:
            schedule = config.get("schedule")
        if cadence == "interval":
            if not schedule or (schedule.get("interval_minutes") is None and schedule.get("intervalMinutes") is None):
                raise ValueError("an interval schedule requires intervalMinutes")
        now = now_ms if now_ms is not None else self._now_ms()
        config["nextRunAt"] = _next_schedule_occurrence(schedule, cadence, now)
        if params.get("clear_workspace_path"):
            config.pop("workspacePath", None)
        elif "workspacePath" in params or "workspace_path" in params:
            ws = params.get("workspacePath") or params.get("workspace_path")
            if ws:
                config["workspacePath"] = str(self.canonical_project_root(ws))
            else:
                config.pop("workspacePath", None)
        if params.get("clear_permission_mode"):
            config.pop("permissionMode", None)
        elif "permissionMode" in params or "permission_mode" in params:
            pm = params.get("permissionMode") or params.get("permission_mode")
            if pm:
                config["permissionMode"] = pm
            else:
                config.pop("permissionMode", None)
        if params.get("clear_provider_model"):
            config.pop("providerId", None)
            config.pop("modelId", None)
        else:
            prov = params.get("providerId") or params.get("provider_id")
            mod = params.get("modelId") or params.get("model_id")
            if prov and mod:
                config["providerId"] = prov
                config["modelId"] = mod
            elif prov is None and mod is None and ("providerId" in params or "provider_id" in params):
                config.pop("providerId", None)
                config.pop("modelId", None)
        if params.get("clear_thinking_level"):
            config.pop("thinkingLevel", None)
        elif "thinkingLevel" in params or "thinking_level" in params:
            tl = params.get("thinkingLevel") or params.get("thinking_level")
            if tl:
                config["thinkingLevel"] = tl
            else:
                config.pop("thinkingLevel", None)
        if "sessionMode" in params or "session_mode" in params:
            sm = params.get("sessionMode") or params.get("session_mode")
            if sm:
                config["sessionMode"] = sm
        if "mode" in params:
            m = params["mode"]
            if m:
                config["mode"] = m
        title = str(params["title"]).strip()[:80] if "title" in params and params["title"] is not None else row["title"]
        prompt = str(params["prompt"]).strip() if "prompt" in params and params["prompt"] is not None else row["prompt"]
        enabled = (1 if params["enabled"] else 0) if "enabled" in params and params["enabled"] is not None else row["enabled"]
        config_json = json.dumps(config)
        with self._lock, self._connection:
            self._connection.execute(
                "UPDATE scheduled_tasks SET title = ?, prompt = ?, cadence = ?, enabled = ?, config_json = ?, updated_at = ? "
                "WHERE id = ?",
                (title, prompt, cadence, enabled, config_json, now, task_id),
            )
        return self.get_scheduled_task(task_id)

    def delete_scheduled_task(self, task_id: str) -> bool:
        if self.is_scheduled_task_running(task_id):
            raise ValueError("cannot delete a running task")
        with self._lock, self._connection:
            cursor = self._connection.execute(
                "DELETE FROM scheduled_tasks WHERE id = ?", (task_id,)
            )
            return cursor.rowcount > 0

    def is_scheduled_task_running(self, task_id: str) -> bool:
        with self._lock:
            row = self._connection.execute(
                "SELECT EXISTS(SELECT 1 FROM task_runs WHERE task_id = ? AND status = 'running')",
                (task_id,),
            ).fetchone()
            return bool(row[0]) if row else False

    def reschedule_task(self, task_id: str, now_ms: int) -> None:
        with self._lock, self._connection:
            row = self._connection.execute(
                "SELECT cadence, config_json FROM scheduled_tasks WHERE id = ?",
                (task_id,),
            ).fetchone()
            if not row:
                return
            try:
                config = json.loads(row["config_json"])
            except (TypeError, ValueError, json.JSONDecodeError):
                return
            if not isinstance(config, dict):
                return
            schedule = config.get("schedule")
            next_run = _next_schedule_occurrence(schedule, row["cadence"], now_ms)
            config["nextRunAt"] = next_run
            self._connection.execute(
                "UPDATE scheduled_tasks SET config_json = ? WHERE id = ?",
                (json.dumps(config), task_id),
            )

    def get_due_scheduled_tasks(self, now_ms: int | None = None) -> list[str]:
        now = now_ms if now_ms is not None else self._now_ms()
        tasks = self.list_scheduled_tasks()
        due_ids: list[str] = []
        for task in tasks:
            if not task["enabled"] or not task.get("schedule") or task["cadence"] == "manual":
                continue
            with self._lock:
                r = self._connection.execute(
                    "SELECT config_json FROM scheduled_tasks WHERE id = ?", (task["id"],)
                ).fetchone()
            if not r:
                continue
            try:
                config = json.loads(r["config_json"])
            except Exception:
                continue
            next_run = config.get("nextRunAt")
            if next_run is None or next_run > now:
                continue
            if now - next_run > 90_000 or self.is_scheduled_task_running(task["id"]):
                self.reschedule_task(task["id"], now)
            else:
                due_ids.append(task["id"])
        return due_ids

    def run_scheduled_task(
        self, task_id: str, automatic: bool = False, now_ms: int | None = None
    ) -> dict[str, Any]:
        now = now_ms if now_ms is not None else self._now_ms()
        task = self.get_scheduled_task(task_id)
        if not task:
            raise KeyError("SCHEDULE_NOT_FOUND")
        if self.is_scheduled_task_running(task_id):
            raise ValueError("SCHEDULE_ALREADY_RUNNING")
        if automatic:
            if not task["enabled"]:
                raise ValueError("SCHEDULE_NOT_DUE")
            due_ids = self.get_due_scheduled_tasks(now_ms=now)
            if task_id not in due_ids:
                raise ValueError("SCHEDULE_NOT_DUE")
            self.reschedule_task(task_id, now)
        mode = task.get("mode", "agent")
        if mode in ("plan", "spec"):
            raise ValueError("PLAN_REQUIRES_INTERACTIVE_SESSION")
        workspace_path = task.get("workspace_path")
        reused = None
        if task.get("session_mode") == "reuse":
            reused = self.find_reusable_session(task_id, workspace_path)
        starting_fresh = reused is None
        if reused:
            session_id = reused
        else:
            if workspace_path and Path(workspace_path).is_dir():
                root = str(self.canonical_project_root(workspace_path))
            else:
                root = str(self._scheduled_scratch_dir())
            title = task["title"]
            perm = task.get("permission_mode") or ("ask" if automatic else "inherit")
            sess_record = self.create_session(
                project_root=root,
                title=title,
            )
            session_id = sess_record["id"] if isinstance(sess_record, dict) else sess_record["id"]
            if perm and perm != "inherit":
                with self._lock, self._connection:
                    self._connection.execute(
                        "UPDATE sessions SET permission_mode = ? WHERE id = ?",
                        (perm, session_id),
                    )
        run_id = str(uuid.uuid4())
        try:
            with self._lock, self._connection:
                self._connection.execute(
                    "UPDATE scheduled_tasks SET last_run_at = ?, updated_at = ? WHERE id = ?",
                    (now, now, task_id),
                )
                self._connection.execute(
                    "INSERT INTO task_runs (id, task_id, session_id, status, started_at) VALUES (?, ?, ?, 'running', ?)",
                    (run_id, task_id, session_id, now),
                )
        except Exception:
            if starting_fresh:
                try:
                    self.delete_session(session_id, mode="permanent")
                except Exception:
                    pass
            raise
        refreshed_task = self.get_scheduled_task(task_id) or task
        return {
            "session_id": session_id,
            "prompt": task["prompt"],
            "run_id": run_id,
            "task": refreshed_task,
        }

    def finish_scheduled_task_run(
        self, run_id: str, status: str = "completed", error_code: str | None = None, now_ms: int | None = None
    ) -> bool:
        if status not in ("completed", "aborted", "error"):
            status = "completed"
        now = now_ms if now_ms is not None else self._now_ms()
        with self._lock, self._connection:
            cursor = self._connection.execute(
                "UPDATE task_runs SET status = ?, error_code = ?, ended_at = ? "
                "WHERE id = ? AND status = 'running'",
                (status, error_code, now, run_id),
            )
            return cursor.rowcount > 0

    def list_scheduled_task_runs(
        self, task_id: str | None = None, limit: int = 50, latest_per_task: bool = False
    ) -> list[dict[str, Any]]:
        limit = max(1, min(200, limit))
        with self._lock:
            if latest_per_task:
                rows = self._connection.execute(
                    "SELECT id, task_id, session_id, status, error_code, started_at, ended_at "
                    "FROM task_runs "
                    "WHERE rowid = ( "
                    "    SELECT rowid FROM task_runs AS newer "
                    "    WHERE newer.task_id = task_runs.task_id "
                    "    ORDER BY newer.started_at DESC, newer.id DESC "
                    "    LIMIT 1 "
                    ") "
                    "ORDER BY started_at DESC"
                ).fetchall()
            elif task_id:
                rows = self._connection.execute(
                    "SELECT id, task_id, session_id, status, error_code, started_at, ended_at "
                    "FROM task_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT ?",
                    (task_id, limit),
                ).fetchall()
            else:
                rows = self._connection.execute(
                    "SELECT id, task_id, session_id, status, error_code, started_at, ended_at "
                    "FROM task_runs ORDER BY started_at DESC LIMIT ?",
                    (limit,),
                ).fetchall()
            return [_task_run_dict_from_row(row) for row in rows]


def _normalize_cadence(cadence: str | None) -> str:
    if cadence in CADENCES:
        return cadence
    return "manual"

def _normalize_schedule_dict(s: dict[str, Any] | None) -> dict[str, Any] | None:
    if not s:
        return None
    weekdays_list = [int(d) for d in s.get("weekdays") or ()]
    res = {
        "hour": int(s.get("hour", 0)),
        "minute": int(s.get("minute", 0)),
        "weekday": int(s.get("weekday", 0)),
        "weekdays": weekdays_list if len(weekdays_list) > 0 else None,
    }
    interval = s.get("interval_minutes") if s.get("interval_minutes") is not None else s.get("intervalMinutes")
    if interval is not None:
        res["interval_minutes"] = int(interval)
        res["intervalMinutes"] = int(interval)
    return res

def _validate_schedule(schedule: dict[str, Any] | None) -> None:
    if schedule is None:
        return
    hour = int(schedule.get("hour", 0))
    minute = int(schedule.get("minute", 0))
    weekday = int(schedule.get("weekday", 0))
    if hour < 0 or hour > 23 or minute < 0 or minute > 59 or weekday < 0 or weekday > 6:
        raise ValueError("invalid schedule time or weekday")
    weekdays = schedule.get("weekdays")
    if weekdays is not None and len(weekdays) > 0:
        if len(weekdays) > 7 or any(int(d) < 0 or int(d) > 6 for d in weekdays) or len(set(weekdays)) != len(weekdays):
            raise ValueError("weekdays must contain unique days from 0 to 6")
    interval = schedule.get("interval_minutes") if schedule.get("interval_minutes") is not None else schedule.get("intervalMinutes")
    if interval is not None:
        if int(interval) < 5 or int(interval) > 1440:
            raise ValueError("intervalMinutes must be between 5 and 1440")

def _validate_execution_input(params: dict[str, Any]) -> None:
    thinking = params.get("thinkingLevel") or params.get("thinking_level")
    if thinking is not None and thinking not in ("none", "low", "medium", "high", "off"):
        raise ValueError("thinkingLevel must be a supported session thinking level or null")
    perm = params.get("permissionMode") or params.get("permission_mode")
    if perm is not None and perm not in ("ask", "accept-edits", "auto", "inherit"):
        raise ValueError("permissionMode must be ask, accept-edits, auto, or null")
    provider = params.get("providerId") or params.get("provider_id")
    model = params.get("modelId") or params.get("model_id")
    if provider is not None or model is not None:
        paired_null = provider is None and model is None
        paired_text = (
            isinstance(provider, str) and bool(provider.strip()) and len(provider) <= 256
            and isinstance(model, str) and bool(model.strip()) and len(model) <= 256
        )
        if not paired_null and not paired_text:
            raise ValueError("providerId and modelId must be nonempty strings together, or both null")
    session_mode = params.get("sessionMode") or params.get("session_mode")
    if session_mode is not None and session_mode not in ("perRun", "reuse"):
        raise ValueError("sessionMode must be perRun, reuse, or null")

def _validate_import_execution_input(params: dict[str, Any]) -> bool:
    try:
        _validate_execution_input(params)
    except (TypeError, ValueError):
        return False
    return True

def _next_schedule_occurrence(
    schedule: dict[str, Any] | None, cadence: str, after_ms: int
) -> int | None:
    if not schedule or cadence not in ("hourly", "interval", "daily", "weekly"):
        return None
    hour = int(schedule.get("hour", 0))
    minute = int(schedule.get("minute", 0))
    weekday = int(schedule.get("weekday", 0))
    weekdays = schedule.get("weekdays")
    interval = schedule.get("interval_minutes") if schedule.get("interval_minutes") is not None else schedule.get("intervalMinutes")
    if hour < 0 or hour > 23 or minute < 0 or minute > 59 or weekday < 0 or weekday > 6:
        return None
    if weekdays is not None:
        if not weekdays or len(weekdays) > 7 or any(int(d) < 0 or int(d) > 6 for d in weekdays) or len(set(weekdays)) != len(weekdays):
            return None
    if interval is not None and (int(interval) < 5 or int(interval) > 1440):
        return None
    if cadence == "hourly":
        return after_ms + 3_600_000
    if cadence == "interval":
        if interval is None:
            return None
        return after_ms + int(interval) * 60_000

    target_weekdays = set(weekdays) if weekdays is not None else {weekday}
    cur = datetime.fromtimestamp(after_ms / 1000.0).astimezone()
    target_today = cur.replace(hour=hour, minute=minute, second=0, microsecond=0)
    target_today_ms = int(target_today.timestamp() * 1000)
    if target_today_ms > after_ms:
        if cadence == "daily" or (cadence == "weekly" and target_today.weekday() in target_weekdays):
            return target_today_ms
    for day_offset in range(1, 9):
        next_day = (cur + timedelta(days=day_offset)).replace(hour=hour, minute=minute, second=0, microsecond=0)
        if cadence == "daily" or (cadence == "weekly" and next_day.weekday() in target_weekdays):
            return int(next_day.timestamp() * 1000)
    return None

def _task_dict_from_row(row: sqlite3.Row) -> dict[str, Any]:
    try:
        config = json.loads(row["config_json"])
    except Exception:
        config = {}
    return {
        "id": row["id"],
        "title": row["title"],
        "prompt": row["prompt"],
        "cadence": row["cadence"],
        "mode": config.get("mode", "agent"),
        "enabled": bool(row["enabled"]),
        "created_at": _ms_to_iso(row["created_at"]),
        "updated_at": _ms_to_iso(row["updated_at"]),
        "last_run_at": _ms_to_iso(row["last_run_at"]),
        "schedule": _normalize_schedule_dict(config.get("schedule")),
        "next_run_at": _ms_to_iso(config.get("nextRunAt")),
        "workspace_path": config.get("workspacePath"),
        "permission_mode": config.get("permissionMode"),
        "provider_id": config.get("providerId"),
        "model_id": config.get("modelId"),
        "thinking_level": config.get("thinkingLevel"),
        "session_mode": config.get("sessionMode", "perRun"),
    }

def _task_run_dict_from_row(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "task_id": row["task_id"],
        "session_id": row["session_id"],
        "status": row["status"],
        "error_code": row["error_code"],
        "started_at": _ms_to_iso(row["started_at"]),
        "ended_at": _ms_to_iso(row["ended_at"]),
    }
