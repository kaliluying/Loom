import { join } from "node:path";
import { AlreadyExistsError, FailedPreconditionError, InvalidArgumentError, NotFoundError } from "./errors.js";
import { canonicalJsonStringify, parseStoredJsonObject } from "./json.js";
import { assertPrivateNonSymlinkDirectory } from "./locks.js";
import { canonicalDataDir } from "./path-safety.js";
import { isPlainRecord, readBooleanField, readNumberField, readOptionalNumberField, readOptionalStringField, readOwnField, readStringField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { type DbRow, type NodeHostStore, readNullableNumber, readNullableString, readNumber, readString } from "./store.js";

const CADENCES = new Set(["manual", "hourly", "interval", "daily", "weekly"]);
const PERMISSION_MODES = new Set(["ask", "accept-edits", "auto", "inherit"]);
const THINKING_LEVELS = new Set(["none", "low", "medium", "high", "off"]);
const SESSION_MODES = new Set(["perRun", "reuse"]);
const MODES = new Set(["agent", "plan", "goal"]);
const MISSED_OCCURRENCE_MS = 90_000;

type Schedule = { hour: number; minute: number; weekday: number; weekdays?: number[]; intervalMinutes?: number };
type ScheduledTask = Record<string, unknown> & { id: string; cadence: string; enabled: boolean; schedule: Schedule | null; nextRunAt: string | null; sessionMode: string; mode: string };

function field(obj: unknown, ...keys: string[]): unknown {
  for (const key of keys) {
    const value = readOwnField(obj, key);
    if (value !== undefined) return value;
  }
  return undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function integer(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && Number.isSafeInteger(value) ? value : fallback;
}

function timestamp(value: number | null): string | null {
  if (value === null) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const iso = date.toISOString();
  return iso.endsWith(".000Z") ? iso.replace(".000Z", "Z") : iso.replace(/(\.\d{3})Z$/, (_match, milliseconds: string) => `${milliseconds}000Z`);
}

function normalizeCadence(value: unknown): string {
  return typeof value === "string" && CADENCES.has(value) ? value : "manual";
}

function normalizeSchedule(raw: unknown): Schedule | null {
  if (!isPlainRecord(raw)) return null;
  const hour = integer(field(raw, "hour"), 0);
  const minute = integer(field(raw, "minute"), 0);
  const weekday = integer(field(raw, "weekday"), 0);
  const rawDays = field(raw, "weekdays");
  const weekdays = Array.isArray(rawDays) ? rawDays.map((day) => integer(day, -1)) : undefined;
  const interval = field(raw, "intervalMinutes", "interval_minutes");
  const intervalMinutes = interval === undefined || interval === null ? undefined : integer(interval, -1);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || weekday < 0 || weekday > 6) {
    throw new InvalidArgumentError("invalid schedule time or weekday");
  }
  if (weekdays && weekdays.length > 0 && (weekdays.length > 7 || weekdays.some((day) => day < 0 || day > 6) || new Set(weekdays).size !== weekdays.length)) {
    throw new InvalidArgumentError("weekdays must contain unique days from 0 to 6");
  }
  if (intervalMinutes !== undefined && (intervalMinutes < 5 || intervalMinutes > 1440)) {
    throw new InvalidArgumentError("intervalMinutes must be between 5 and 1440");
  }
  return { hour, minute, weekday, ...(weekdays?.length ? { weekdays } : {}), ...(intervalMinutes === undefined ? {} : { intervalMinutes }) };
}

function validateExecutionInput(params: unknown): void {
  const permission = field(params, "permissionMode", "permission_mode");
  if (permission !== undefined && permission !== null && (typeof permission !== "string" || !PERMISSION_MODES.has(permission))) {
    throw new InvalidArgumentError("permissionMode must be ask, accept-edits, auto, or null");
  }
  const thinking = field(params, "thinkingLevel", "thinking_level");
  if (thinking !== undefined && thinking !== null && (typeof thinking !== "string" || !THINKING_LEVELS.has(thinking))) {
    throw new InvalidArgumentError("thinkingLevel must be a supported session thinking level or null");
  }
  const provider = field(params, "providerId", "provider_id");
  const model = field(params, "modelId", "model_id");
  if ((provider !== undefined && provider !== null) || (model !== undefined && model !== null)) {
    const pair = typeof provider === "string" && !!provider.trim() && provider.length <= 256 && typeof model === "string" && !!model.trim() && model.length <= 256;
    if (!pair && !(provider === null && model === null)) {
      throw new InvalidArgumentError("providerId and modelId must be nonempty strings together, or both null");
    }
  }
  const sessionMode = field(params, "sessionMode", "session_mode");
  if (sessionMode !== undefined && sessionMode !== null && (typeof sessionMode !== "string" || !SESSION_MODES.has(sessionMode))) {
    throw new InvalidArgumentError("sessionMode must be perRun, reuse, or null");
  }
}

function validateImportExecutionInput(params: unknown): boolean {
  try {
    validateExecutionInput(params);
    return true;
  } catch (error) {
    if (error instanceof InvalidArgumentError) return false;
    throw error;
  }
}

function nextOccurrence(schedule: Schedule | null, cadence: string, afterMs: number): number | null {
  if (!schedule || !["hourly", "interval", "daily", "weekly"].includes(cadence)) return null;
  if (cadence === "hourly") return afterMs + 3_600_000;
  if (cadence === "interval") return schedule.intervalMinutes ? afterMs + schedule.intervalMinutes * 60_000 : null;
  const current = new Date(afterMs);
  const targetDays = new Set(schedule.weekdays ?? [schedule.weekday]);
  const start = new Date(current);
  start.setHours(schedule.hour, schedule.minute, 0, 0);
  const day = (date: Date) => (date.getDay() + 6) % 7;
  if (start.getTime() > afterMs && (cadence === "daily" || targetDays.has(day(start)))) return start.getTime();
  for (let offset = 1; offset <= 8; offset += 1) {
    const next = new Date(current);
    next.setDate(next.getDate() + offset);
    next.setHours(schedule.hour, schedule.minute, 0, 0);
    if (cadence === "daily" || targetDays.has(day(next))) return next.getTime();
  }
  return null;
}

function taskConfig(row: DbRow): Record<string, unknown> {
  return parseStoredJsonObject(readString(row, "config_json")) ?? {};
}

function requireTaskConfig(row: DbRow): Record<string, unknown> {
  const config = parseStoredJsonObject(readString(row, "config_json"));
  if (!config) throw new InvalidArgumentError("scheduled task config is corrupt");
  return config;
}

function taskFromRow(row: DbRow): ScheduledTask {
  const config = taskConfig(row);
  const schedule = normalizeSchedule(config.schedule);
  const nextRun = field(config, "nextRunAt");
  const nextRunAt = typeof nextRun === "number" ? timestamp(nextRun) : null;
  const createdAt = timestamp(readNumber(row, "created_at")) ?? new Date(0).toISOString();
  const updatedAt = timestamp(readNumber(row, "updated_at")) ?? createdAt;
  return {
    id: readString(row, "id"),
    title: readString(row, "title"),
    prompt: readString(row, "prompt"),
    cadence: readString(row, "cadence", "manual"),
    mode: stringValue(config.mode) ?? "agent",
    enabled: readNumber(row, "enabled") !== 0,
    createdAt, updatedAt,
    lastRunAt: timestamp(readNullableNumber(row, "last_run_at")) ?? undefined,
    schedule, nextRunAt,
    workspacePath: stringValue(config.workspacePath),
    permissionMode: stringValue(config.permissionMode),
    providerId: stringValue(config.providerId),
    modelId: stringValue(config.modelId),
    thinkingLevel: stringValue(config.thinkingLevel),
    sessionMode: stringValue(config.sessionMode) ?? "perRun",
  };
}

function taskProto(task: ScheduledTask): Record<string, unknown> {
  const schedule = task.schedule;
  return {
    id: task.id, title: task.title, prompt: task.prompt, cadence: task.cadence, mode: task.mode, enabled: task.enabled,
    createdAt: task.createdAt, updatedAt: task.updatedAt, sessionMode: task.sessionMode,
    ...(task.lastRunAt ? { lastRunAt: task.lastRunAt } : {}),
    ...(schedule ? { schedule: { hour: schedule.hour, minute: schedule.minute, weekday: schedule.weekday, weekdays: schedule.weekdays ?? [], ...(schedule.intervalMinutes === undefined ? {} : { intervalMinutes: schedule.intervalMinutes }) } } : {}),
    ...(task.nextRunAt ? { nextRunAt: task.nextRunAt } : {}),
    ...(task.workspacePath ? { workspacePath: task.workspacePath } : {}),
    ...(task.permissionMode ? { permissionMode: task.permissionMode } : {}),
    ...(task.providerId ? { providerId: task.providerId } : {}),
    ...(task.modelId ? { modelId: task.modelId } : {}),
    ...(task.thinkingLevel ? { thinkingLevel: task.thinkingLevel } : {}),
  };
}

function readTask(store: NodeHostStore, taskId: string): DbRow {
  const row = store.queryOne("SELECT * FROM scheduled_tasks WHERE id = ?", taskId);
  if (!row) throw new NotFoundError("SCHEDULE_NOT_FOUND");
  return row;
}

function upsertConfig(store: NodeHostStore, taskId: string, config: Record<string, unknown>): void {
  store.db.prepare("UPDATE scheduled_tasks SET config_json = ? WHERE id = ?").run(canonicalJsonStringify(config), taskId);
}

function rescheduleLocked(store: NodeHostStore, taskId: string, row: DbRow, nowMs: number): void {
  const config = parseStoredJsonObject(readString(row, "config_json"));
  if (!config) return;
  const nextRunAt = nextOccurrence(normalizeSchedule(config.schedule), readString(row, "cadence"), nowMs);
  config.nextRunAt = nextRunAt;
  upsertConfig(store, taskId, config);
}

function taskRunActive(store: NodeHostStore, taskId: string): boolean {
  return Boolean(store.queryOne("SELECT 1 AS present FROM task_runs WHERE task_id = ? AND status = 'running' LIMIT 1", taskId));
}

function readNow(store: NodeHostStore, raw: unknown): number {
  if (raw === undefined || raw === null) return store.nowMs();
  if (typeof raw !== "number" || !Number.isSafeInteger(raw)) throw new InvalidArgumentError("nowMs must be an integer epoch millisecond value");
  return raw;
}

function configFromInput(store: NodeHostStore, params: Record<string, unknown>, cadence: string, now: number, previous: Record<string, unknown> = {}): Record<string, unknown> {
  validateExecutionInput(params);
  const rawSchedule = field(params, "schedule");
  let schedule: Schedule | null;
  if (readBooleanField(params, "clearSchedule") || readBooleanField(params, "clear_schedule")) {
    schedule = null;
    delete previous.schedule;
    previous.calendarConfigured = false;
  } else if (rawSchedule !== undefined && rawSchedule !== null) {
    schedule = normalizeSchedule(rawSchedule);
    if (!schedule) throw new InvalidArgumentError("schedule must be an object");
    previous.schedule = schedule;
    if (cadence === "daily" || cadence === "weekly") previous.calendarConfigured = true;
  } else {
    schedule = normalizeSchedule(previous.schedule);
  }
  if (cadence === "interval" && !schedule?.intervalMinutes) throw new InvalidArgumentError("an interval schedule requires intervalMinutes");
  previous.nextRunAt = nextOccurrence(schedule, cadence, now);
  const workspace = field(params, "workspacePath", "workspace_path");
  if (readBooleanField(params, "clearWorkspacePath") || readBooleanField(params, "clear_workspace_path")) delete previous.workspacePath;
  else if (workspace !== undefined) {
    if (typeof workspace !== "string" || !workspace.trim()) delete previous.workspacePath;
    else previous.workspacePath = storePath(store, workspace);
  }
  const permission = field(params, "permissionMode", "permission_mode");
  if (readBooleanField(params, "clearPermissionMode") || readBooleanField(params, "clear_permission_mode")) delete previous.permissionMode;
  else if (permission !== undefined) { if (permission) previous.permissionMode = permission; else delete previous.permissionMode; }
  if (readBooleanField(params, "clearProviderModel") || readBooleanField(params, "clear_provider_model")) { delete previous.providerId; delete previous.modelId; }
  else {
    const provider = field(params, "providerId", "provider_id");
    const model = field(params, "modelId", "model_id");
    if (provider && model) { previous.providerId = provider; previous.modelId = model; }
    else if (provider === null || model === null) { delete previous.providerId; delete previous.modelId; }
  }
  const thinking = field(params, "thinkingLevel", "thinking_level");
  if (readBooleanField(params, "clearThinkingLevel") || readBooleanField(params, "clear_thinking_level")) delete previous.thinkingLevel;
  else if (thinking !== undefined) { if (thinking) previous.thinkingLevel = thinking; else delete previous.thinkingLevel; }
  const sessionMode = field(params, "sessionMode", "session_mode");
  if (sessionMode) previous.sessionMode = sessionMode;
  const mode = field(params, "mode");
  if (mode) previous.mode = mode;
  return previous;
}

function storePath(store: NodeHostStore, raw: unknown): string {
  if (typeof raw !== "string") throw new InvalidArgumentError("workspacePath must be a string");
  return store.canonicalProjectRoot(raw);
}

function validateTaskInput(store: NodeHostStore, params: Record<string, unknown>): { title?: string; prompt: string; cadence: string; enabled?: boolean; config: Record<string, unknown>; now: number } {
  const rawPrompt = field(params, "prompt");
  const prompt = rawPrompt === undefined ? "" : String(rawPrompt).trim();
  if (!prompt) throw new InvalidArgumentError("prompt required");
  const rawTitle = field(params, "title");
  const title = rawTitle === undefined ? undefined : String(rawTitle).trim().slice(0, 80);
  const cadence = normalizeCadence(field(params, "cadence"));
  const now = readNow(store, field(params, "nowMs", "now_ms"));
  const config = configFromInput(store, params, cadence, now, {});
  if (!config.sessionMode) config.sessionMode = "perRun";
  if (!config.mode) config.mode = "agent";
  const rawEnabled = field(params, "enabled");
  let enabled: boolean | undefined;
  if (rawEnabled !== undefined) {
    if (typeof rawEnabled !== "boolean") throw new InvalidArgumentError("enabled must be a boolean");
    enabled = rawEnabled;
  }
  return { title, prompt, cadence, enabled, config, now };
}

function createTask(store: NodeHostStore, raw: unknown): Record<string, unknown> {
  if (!isPlainRecord(raw)) throw new InvalidArgumentError("scheduled task must be an object");
  const input = validateTaskInput(store, raw);
  const id = stringValue(field(raw, "id")) ?? store.generateId("scheduled");
  store.withImmediateTransaction(() => {
    store.db.prepare("INSERT INTO scheduled_tasks (id, title, prompt, cadence, enabled, config_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, input.title || input.prompt.slice(0, 80) || "Scheduled task", input.prompt, input.cadence, input.enabled === false ? 0 : 1, canonicalJsonStringify(input.config), input.now, input.now);
  });
  return { task: taskProto(taskFromRow(readTask(store, id))) };
}

function updateTask(store: NodeHostStore, raw: unknown): Record<string, unknown> {
  if (!isPlainRecord(raw)) throw new InvalidArgumentError("scheduled task update must be an object");
  const id = readStringField(raw, "id").trim();
  if (!id) throw new InvalidArgumentError("id is required");
  const input = { ...raw };
  return store.withImmediateTransaction(() => {
    const row = store.queryOne("SELECT * FROM scheduled_tasks WHERE id = ?", id);
    if (!row) throw new NotFoundError("task not found");
    const config = requireTaskConfig(row);
    const cadence = field(raw, "cadence") === undefined ? readString(row, "cadence") : normalizeCadence(field(raw, "cadence"));
    const now = readNow(store, field(raw, "nowMs", "now_ms"));
    const nextConfig = configFromInput(store, input, cadence, now, config);
    const title = field(raw, "title") === undefined ? readString(row, "title") : String(field(raw, "title")).trim().slice(0, 80);
    const prompt = field(raw, "prompt") === undefined ? readString(row, "prompt") : String(field(raw, "prompt")).trim();
    if (!prompt) throw new InvalidArgumentError("prompt required");
    const enabled = field(raw, "enabled");
    if (enabled !== undefined && typeof enabled !== "boolean") throw new InvalidArgumentError("enabled must be a boolean");
    store.db.prepare("UPDATE scheduled_tasks SET title = ?, prompt = ?, cadence = ?, enabled = ?, config_json = ?, updated_at = ? WHERE id = ?")
      .run(title, prompt, cadence, enabled === undefined ? readNumber(row, "enabled") : enabled ? 1 : 0, canonicalJsonStringify(nextConfig), now, id);
    return { task: taskProto(taskFromRow(readTask(store, id))) };
  });
}

function deleteTask(store: NodeHostStore, id: string): { ok: boolean } {
  if (!id.trim()) throw new InvalidArgumentError("id is required");
  return store.withImmediateTransaction(() => {
    if (taskRunActive(store, id)) throw new InvalidArgumentError("cannot delete a running task");
    return { ok: Number(store.db.prepare("DELETE FROM scheduled_tasks WHERE id = ?").run(id).changes) > 0 };
  });
}

function runTask(store: NodeHostStore, id: string, automatic: boolean, requestedNow?: unknown): Record<string, unknown> {
  if (!id.trim()) throw new InvalidArgumentError("id is required");
  const now = readNow(store, requestedNow);
  const result = store.withImmediateTransaction(() => {
    const row = readTask(store, id);
    if (taskRunActive(store, id)) throw new AlreadyExistsError("SCHEDULE_ALREADY_RUNNING");
    const config = requireTaskConfig(row);
    if (automatic) {
      if (readNumber(row, "enabled") === 0 || readString(row, "cadence") === "manual" || !config.schedule) {
        throw new FailedPreconditionError("SCHEDULE_NOT_DUE");
      }
      const dueAt = field(config, "nextRunAt");
      if (typeof dueAt !== "number" || dueAt > now) throw new FailedPreconditionError("SCHEDULE_NOT_DUE");
      if (now - dueAt > MISSED_OCCURRENCE_MS) {
        rescheduleLocked(store, id, row, now);
        return null;
      }
    }
    const mode = stringValue(config.mode) ?? "agent";
    if (mode === "plan" || mode === "spec") throw new FailedPreconditionError("PLAN_REQUIRES_INTERACTIVE_SESSION");
    const workspace = stringValue(config.workspacePath);
    let projectRoot = "";
    if (workspace) {
      try { projectRoot = store.canonicalProjectRoot(workspace); } catch { /* Python falls back to the scheduled scratch directory for a missing workspace. */ }
    }
    if (!projectRoot) {
      projectRoot = join(canonicalDataDir(store), "scheduled-scratch");
      assertPrivateNonSymlinkDirectory(projectRoot);
    }
    const reuse = config.sessionMode === "reuse";
    let sessionId: string | null = null;
    if (reuse) {
      const previous = store.queryOne(
        `SELECT r.session_id FROM task_runs r JOIN sessions s ON s.id = r.session_id
         WHERE r.task_id = ? AND r.session_id IS NOT NULL AND s.status != 'soft_deleted'
           AND (s.deleted_at_ms IS NULL OR s.deleted_at_ms = 0) AND s.project_root = ?
         ORDER BY r.started_at DESC, r.id DESC LIMIT 1`, id, projectRoot);
      sessionId = previous ? readNullableString(previous, "session_id") : null;
    }
    if (!sessionId) {
      const permission = stringValue(config.permissionMode) ?? (automatic ? "ask" : "inherit");
      if (!PERMISSION_MODES.has(permission)) throw new InvalidArgumentError("invalid permission mode");
      sessionId = store.generateId("sess");
      const title = readString(row, "title");
      store.db.prepare("INSERT INTO sessions(id, project_root, title, status, mode, permission_mode, created_at_ms, updated_at_ms) VALUES (?, ?, ?, 'active', 'agent', ?, ?, ?)")
        .run(sessionId, projectRoot, title, permission, now, now);
      store.appendEvent("session.created", sessionId, { projectRoot, title, isolated: false });
      const meta: Record<string, unknown> = {};
      for (const key of ["providerId", "modelId", "thinkingLevel"] as const) if (typeof config[key] === "string") meta[key] = config[key];
      if (Object.keys(meta).length) store.db.prepare("INSERT INTO kv(ns, key, value_json, updated_at) VALUES ('session_meta', ?, ?, ?)").run(sessionId, canonicalJsonStringify(meta), now);
    }
    if (automatic) {
      config.nextRunAt = nextOccurrence(normalizeSchedule(config.schedule), readString(row, "cadence"), now);
      upsertConfig(store, id, config);
    }
    const runId = store.generateId("run");
    store.db.prepare("UPDATE scheduled_tasks SET last_run_at = ?, updated_at = ? WHERE id = ?").run(now, now, id);
    store.db.prepare("INSERT INTO task_runs(id, task_id, session_id, status, started_at) VALUES (?, ?, ?, 'running', ?)").run(runId, id, sessionId, now);
    return { sessionId, prompt: readString(row, "prompt"), runId, task: taskProto(taskFromRow(readTask(store, id))) };
  });
  if (!result) throw new FailedPreconditionError("SCHEDULE_NOT_DUE");
  return result;
}

function getDueTasks(store: NodeHostStore, requestedNow?: unknown): { ids: string[] } {
  const now = readNow(store, requestedNow);
  return store.withImmediateTransaction(() => {
    const rows = store.queryAll("SELECT * FROM scheduled_tasks WHERE enabled = 1 ORDER BY created_at DESC");
    const ids: string[] = [];
    for (const row of rows) {
      const id = readString(row, "id");
      const cadence = readString(row, "cadence");
      if (cadence === "manual") continue;
      const config = taskConfig(row);
      if (!config.schedule) continue;
      const nextRun = field(config, "nextRunAt");
      if (typeof nextRun !== "number" || nextRun > now) continue;
      if (now - nextRun > MISSED_OCCURRENCE_MS || taskRunActive(store, id)) rescheduleLocked(store, id, row, now);
      else ids.push(id);
    }
    return { ids };
  });
}

function finishRun(store: NodeHostStore, id: string, status: string, errorCode: string | null): { ok: boolean } {
  if (!id.trim()) throw new InvalidArgumentError("run_id is required");
  const safeStatus = ["completed", "aborted", "error"].includes(status) ? status : "completed";
  if (errorCode !== null && errorCode.length > 256) throw new InvalidArgumentError("error_code must not exceed 256 characters");
  const now = store.nowMs();
  return store.withImmediateTransaction(() => ({
    ok: Number(store.db.prepare("UPDATE task_runs SET status = ?, error_code = ?, ended_at = ? WHERE id = ? AND status = 'running'").run(safeStatus, errorCode, now, id).changes) > 0,
  }));
}

function runFromRow(row: DbRow): Record<string, unknown> {
  return { id: readString(row, "id"), taskId: readString(row, "task_id"), sessionId: readNullableString(row, "session_id"), status: readString(row, "status"), errorCode: readNullableString(row, "error_code"), startedAt: timestamp(readNumber(row, "started_at")), endedAt: timestamp(readNullableNumber(row, "ended_at")) };
}

function listRuns(store: NodeHostStore, raw: unknown): { runs: Record<string, unknown>[] } {
  const taskId = readOptionalStringField(raw, "taskId")?.trim();
  const limit = Math.max(1, Math.min(200, Math.trunc(readNumberField(raw, "limit", 50))));
  const latest = readBooleanField(raw, "latestPerTask");
  let rows: DbRow[];
  if (latest) {
    rows = store.queryAll(`SELECT id, task_id, session_id, status, error_code, started_at, ended_at
      FROM task_runs WHERE rowid = (SELECT newer.rowid FROM task_runs AS newer
        WHERE newer.task_id = task_runs.task_id
        ORDER BY newer.started_at DESC, newer.id DESC LIMIT 1)
      ORDER BY started_at DESC`);
  } else if (taskId) {
    rows = store.queryAll("SELECT id, task_id, session_id, status, error_code, started_at, ended_at FROM task_runs WHERE task_id = ? ORDER BY started_at DESC, id DESC LIMIT ?", taskId, limit);
  } else {
    rows = store.queryAll("SELECT id, task_id, session_id, status, error_code, started_at, ended_at FROM task_runs ORDER BY started_at DESC, id DESC LIMIT ?", limit);
  }
  return { runs: rows.map(runFromRow) };
}

export function recoverScheduledRuns(store: NodeHostStore): void {
  store.withImmediateTransaction(() => {
    const now = store.nowMs();
    store.db.prepare("UPDATE task_runs SET status = 'aborted', error_code = COALESCE(error_code, 'INTERRUPTED'), ended_at = ? WHERE status = 'running'").run(now);
    for (const row of store.queryAll("SELECT id, cadence, config_json FROM scheduled_tasks WHERE enabled = 1")) {
      const config = taskConfig(row);
      if (config.schedule && readString(row, "cadence") !== "manual") {
        config.nextRunAt = nextOccurrence(normalizeSchedule(config.schedule), readString(row, "cadence"), now);
        upsertConfig(store, readString(row, "id"), config);
      }
    }
  });
}

export const registerScheduledRunsModule: HostControlModule = (registry, { store }) => {
  recoverScheduledRuns(store);
  registry.registerUnary("ListScheduledTasks", () => ({ tasks: store.queryAll("SELECT * FROM scheduled_tasks ORDER BY created_at DESC").map((row) => taskProto(taskFromRow(row))) }));
  registry.registerUnary("CreateScheduledTask", (request) => createTask(store, request));
  registry.registerUnary("UpdateScheduledTask", (request) => updateTask(store, request));
  registry.registerUnary("DeleteScheduledTask", (request) => deleteTask(store, readStringField(request, "id")));
  registry.registerUnary("RunScheduledTask", (request) => runTask(store, readStringField(request, "id"), readBooleanField(request, "automatic"), readOptionalNumberField(request, "nowMs")));
  registry.registerUnary("GetDueScheduledTasks", (request) => getDueTasks(store, readOptionalNumberField(request, "nowMs")));
  registry.registerUnary("FinishScheduledTaskRun", (request) => finishRun(store, readStringField(request, "runId"), readStringField(request, "status"), readOptionalStringField(request, "errorCode") ?? null));
  registry.registerUnary("ListScheduledTaskRuns", (request) => listRuns(store, request));
  registry.registerDesktopMethod("scheduled.import", (params) => ({ imported: importTasks(store, params.tasks) }));
  registry.registerDesktopMethod("scheduled.list", () => ({ tasks: store.queryAll("SELECT * FROM scheduled_tasks ORDER BY created_at DESC").map((row) => taskProto(taskFromRow(row))) }));
  registry.registerDesktopMethod("scheduled.create", (params) => createTask(store, params));
  registry.registerDesktopMethod("scheduled.update", (params) => updateTask(store, params));
  registry.registerDesktopMethod("scheduled.delete", (params) => deleteTask(store, readStringField(params, "id")));
  registry.registerDesktopMethod("scheduled.run", (params) => runTask(store, readStringField(params, "id"), readBooleanField(params, "automatic"), readOptionalNumberField(params, "nowMs")));
  registry.registerDesktopMethod("scheduled.due", (params) => getDueTasks(store, readOptionalNumberField(params, "nowMs")));
  registry.registerDesktopMethod("scheduled.finishRun", (params) => finishRun(store, readStringField(params, "runId"), readStringField(params, "status"), readOptionalStringField(params, "errorCode") ?? null));
  registry.registerDesktopMethod("scheduled.listRuns", (params) => listRuns(store, params));
};

function importTasks(store: NodeHostStore, raw: unknown): number {
  if (!Array.isArray(raw)) return 0;
  const now = store.nowMs();
  const parseTimestamp = (value: unknown, fallback: number): number => {
    if (typeof value !== "string" || !value.trim()) return fallback;
    const normalized = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : `${value}Z`;
    const parsed = Date.parse(normalized);
    if (!Number.isFinite(parsed)) throw new InvalidArgumentError("invalid task timestamp");
    return parsed;
  };
  return store.withImmediateTransaction(() => {
    let imported = 0;
    for (const task of raw) {
      if (!isPlainRecord(task) || typeof task.id !== "string" || !task.id || typeof task.prompt !== "string") continue;
      const configRaw = field(task, "configJson", "config_json", "config");
      const config = typeof configRaw === "string" ? parseStoredJsonObject(configRaw) ?? {} : isPlainRecord(configRaw) ? { ...configRaw } : {};
      const created = parseTimestamp(task.createdAt, now);
      const updated = parseTimestamp(task.updatedAt, created);
      const last = task.lastRunAt ? parseTimestamp(task.lastRunAt, 0) : null;
      if (validateImportExecutionInput(task)) {
        for (const key of ["thinkingLevel", "permissionMode", "providerId", "modelId", "sessionMode"]) {
          const value = readOwnField(task, key);
          if (value === undefined) continue;
          if (value === null) delete config[key];
          else config[key] = value;
        }
      }
      const mode = stringValue(task.mode) ?? stringValue(task.operatingMode);
      config.mode = mode && MODES.has(mode) ? mode : MODES.has(String(config.mode)) ? config.mode : "agent";
      const title = typeof task.title === "string" ? task.title : "Scheduled task";
      const result = store.db.prepare("INSERT OR IGNORE INTO scheduled_tasks (id, title, prompt, cadence, enabled, config_json, last_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(task.id, title, task.prompt, normalizeCadence(task.cadence), task.enabled === false ? 0 : 1, canonicalJsonStringify(config), last, created, updated);
      imported += Number(result.changes);
    }
    return imported;
  });
}
