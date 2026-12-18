import { FailedPreconditionError, InvalidArgumentError, NotFoundError } from "./errors.js";
import {
  clonePlainRecord,
  compactJsonStringify,
  type JsonRecord,
  parseStoredJsonObject,
} from "./json.js";
import { sha256Hex } from "./path-safety.js";
import { isPlainRecord, readOwnField, readStringField } from "./rpc-fields.js";
import type { HostControlModule, HostControlRegistry } from "./rpc-registry.js";
import { type NodeHostStore, readNumber, readString } from "./store.js";
import {
  collaborationBindLocked,
  collaborationSettleLocked,
  interruptTurnAndTasksLocked,
  readTurnRow,
} from "./turn-leases.js";
import { recoverInflightForTurnLocked } from "./turn-messages.js";
import {
  hasUsageOperations,
  mergeUsage,
  validateUsage,
} from "./turn-usage.js";
import { beginTurn } from "./turns.js";

const ALLOWED_MODES = new Set(["agent", "plan", "goal"]);
const ALLOWED_PERMISSION_MODES = new Set(["inherit", "ask", "accept-edits", "auto"]);
const ALLOWED_THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "omit",
]);
const ALLOWED_COMPAT_STATUSES = new Set(["completed", "error", "aborted"]);
const MAX_CONFIG_IDENTIFIER_LENGTH = 1024;
const COMPAT_EVENT_TYPES: Record<string, string> = {
  completed: "turn.completed",
  error: "turn.failed",
  aborted: "turn.cancelled",
};

export type EndTurnCompatOptions = {
  status?: string;
  errorCode?: string | null;
  usage?: unknown;
  createNotification?: boolean;
  recoverInflight?: boolean;
  nowMs?: number;
};

export type EndTurnCompatResult = {
  ok: boolean;
  notification?: JsonRecord;
  recovered?: JsonRecord;
  leaseExpired?: true;
};

function normalizeConfigPatch(params: JsonRecord): JsonRecord {
  const patch: JsonRecord = {};

  if (Object.hasOwn(params, "mode")) {
    const mode = readOwnField(params, "mode");
    if (typeof mode !== "string" || !ALLOWED_MODES.has(mode)) {
      throw new InvalidArgumentError("invalid session mode");
    }
    patch.mode = mode;
  }

  if (Object.hasOwn(params, "permissionMode")) {
    const permissionMode = readOwnField(params, "permissionMode");
    if (typeof permissionMode !== "string" || !ALLOWED_PERMISSION_MODES.has(permissionMode)) {
      throw new InvalidArgumentError("invalid permission mode");
    }
    patch.permissionMode = permissionMode;
  }

  if (Object.hasOwn(params, "thinkingLevel")) {
    const thinkingLevel = readOwnField(params, "thinkingLevel");
    if (typeof thinkingLevel !== "string" || !ALLOWED_THINKING_LEVELS.has(thinkingLevel)) {
      throw new InvalidArgumentError("invalid thinking level");
    }
    patch.thinkingLevel = thinkingLevel;
  }

  if (Object.hasOwn(params, "providerId")) {
    const providerId = readOwnField(params, "providerId");
    if (
      providerId !== null &&
      (typeof providerId !== "string" || providerId.length > MAX_CONFIG_IDENTIFIER_LENGTH)
    ) {
      throw new InvalidArgumentError("invalid provider id");
    }
    patch.providerId = providerId;
  }

  if (Object.hasOwn(params, "modelId")) {
    const modelId = readOwnField(params, "modelId");
    if (
      modelId !== null &&
      (typeof modelId !== "string" || modelId.length > MAX_CONFIG_IDENTIFIER_LENGTH)
    ) {
      throw new InvalidArgumentError("invalid model id");
    }
    patch.modelId = modelId;
  }

  if (Object.hasOwn(params, "fastMode")) {
    const fastMode = readOwnField(params, "fastMode");
    if (typeof fastMode !== "boolean") {
      throw new InvalidArgumentError("invalid fastMode");
    }
    patch.fastMode = fastMode;
  }

  return patch;
}

/** Update session execution configuration (`mode`, `permissionMode`, model/thinking metadata). */
export function configureSession(
  store: NodeHostStore,
  sessionId: string,
  params: JsonRecord,
): JsonRecord {
  const patch = normalizeConfigPatch(params);

  return store.withImmediateTransaction(() => {
    const sessionRow = store.queryOne(
      "SELECT id, mode, permission_mode FROM sessions WHERE id = ? AND status != 'soft_deleted' AND (deleted_at_ms IS NULL OR deleted_at_ms = 0)",
      sessionId,
    );
    if (!sessionRow) {
      throw new NotFoundError("session not found");
    }

    const kvRow = store.queryOne(
      "SELECT value_json FROM kv WHERE ns = 'session_meta' AND key = ?",
      sessionId,
    );
    const meta = parseStoredJsonObject(kvRow ? readString(kvRow, "value_json") : null) ?? {};
    for (const [key, value] of Object.entries(patch)) {
      meta[key] = value;
    }

    const rawMode = readOwnField(meta, "mode");
    const nextMode = typeof rawMode === "string" ? rawMode : readString(sessionRow, "mode");
    delete meta.mode;

    const rawPermissionMode = readOwnField(meta, "permissionMode");
    const nextPermissionMode =
      typeof rawPermissionMode === "string"
        ? rawPermissionMode
        : readString(sessionRow, "permission_mode");
    delete meta.permissionMode;

    const now = store.nowMs();
    store.db
      .prepare("UPDATE sessions SET mode = ?, permission_mode = ? WHERE id = ?")
      .run(nextMode, nextPermissionMode, sessionId);
    store.db
      .prepare(
        `INSERT INTO kv(ns, key, value_json, updated_at)
         VALUES ('session_meta', ?, ?, ?)
         ON CONFLICT(ns, key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run(sessionId, compactJsonStringify(meta), now);

    return {
      ...meta,
      mode: nextMode,
      permissionMode: nextPermissionMode,
    };
  });
}

/** Begin a legacy/desktop turn (`session.beginTurn`) with optional collaboration prompt binding. */
export function beginTurnDesktop(store: NodeHostStore, params: JsonRecord) {
  const sessionId = readStringField(params, "sessionId").trim();
  if (!sessionId) {
    throw new InvalidArgumentError("sessionId is required");
  }
  const turn = beginTurn(store, {
    sessionId,
    runtimeGeneration: 1,
    owner: "electron-main",
  });
  const sessionMessageId = readStringField(params, "sessionMessageId").trim();
  if (sessionMessageId) {
    try {
      store.withImmediateTransaction(() => {
        collaborationBindLocked(store, sessionMessageId, turn.turnId, sessionId, store.nowMs());
      });
    } catch (error) {
      endTurnCompat(store, turn.turnId, { status: "aborted" });
      throw error;
    }
  }
  return turn;
}

function normalizeCompatStatus(rawStatus: string | undefined): string {
  const raw = rawStatus || "completed";
  if (raw === "cancelled" || raw === "canceled" || raw === "interrupted") {
    return "aborted";
  }
  if (!ALLOWED_COMPAT_STATUSES.has(raw)) {
    throw new InvalidArgumentError("invalid terminal turn status");
  }
  return raw;
}

export function endTurnCompat(
  store: NodeHostStore,
  turnId: string,
  options: EndTurnCompatOptions = {},
): EndTurnCompatResult {
  const result = store.withImmediateTransaction(() => endTurnCompatLocked(store, turnId, options));
  if (result.leaseExpired) throw new FailedPreconditionError("LEASE_EXPIRED");
  return result;
}

/** Settle a desktop compatibility turn (`session.endTurn`), persisting usage, notification, and recovery. */
export function endTurnCompatLocked(
  store: NodeHostStore,
  turnId: string,
  options: EndTurnCompatOptions = {},
): EndTurnCompatResult {
  const status = normalizeCompatStatus(options.status);
  const errorCode = options.errorCode === undefined ? null : options.errorCode;
  if (errorCode !== null && (typeof errorCode !== "string" || errorCode.length > 256)) {
    throw new InvalidArgumentError("invalid errorCode");
  }

  let incomingUsage: JsonRecord | null = null;
  if (options.usage !== undefined && options.usage !== null) {
    if (!isPlainRecord(options.usage)) {
      throw new InvalidArgumentError("usage must be an object");
    }
    incomingUsage = clonePlainRecord(options.usage);
    if (hasUsageOperations(incomingUsage)) {
      validateUsage(incomingUsage);
    }
  }

  const createNotification = options.createNotification ?? true;
  const recoverInflight = options.recoverInflight ?? false;

  const row = readTurnRow(store, turnId);
  const now = options.nowMs ?? store.nowMs();
  if (row.status === "running" && now >= row.leaseExpiresAtMs) {
    interruptTurnAndTasksLocked(store, row.id, row.sessionId, "lease_expired", now);
    return { ok: false, leaseExpired: true };
  }
  if (row.status === "cancellation_requested" && status !== "aborted") {
    throw new FailedPreconditionError("TURN_CANCELLED");
  }
  const existingUsage = parseStoredJsonObject(row.usageJson);
  const mergedUsage =
    incomingUsage !== null ? mergeUsage(existingUsage, incomingUsage) : existingUsage;
  const updated = row.status === "running" || row.status === "cancellation_requested";

  let notification: JsonRecord | undefined;
  let recovered: JsonRecord | null = null;

  if (updated) {
    const resultHash = sha256Hex(
      compactJsonStringify([turnId, status, errorCode, mergedUsage ?? null]),
    );
    const result: JsonRecord = {
      turnId,
      sessionId: row.sessionId,
      taskId: row.taskId,
      status,
      runtimeGeneration: row.runtimeGeneration,
      messages: [],
      usage: mergedUsage ?? null,
      notification: null,
      errorCode,
      resultHash,
      eventRevision: 0,
    };
    store.db
      .prepare(
        `UPDATE turns
         SET status = ?, result_json = ?, usage_json = ?, error_code = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        status,
        compactJsonStringify(result),
        mergedUsage !== null ? compactJsonStringify(mergedUsage) : null,
        errorCode,
        now,
        turnId,
      );

    if (mergedUsage !== null) {
      store.db
        .prepare(
          `INSERT INTO turn_usage(turn_id, usage_json) VALUES (?, ?)
           ON CONFLICT(turn_id) DO UPDATE SET usage_json = excluded.usage_json`,
        )
        .run(turnId, compactJsonStringify(mergedUsage));
    }

    if (status === "aborted") {
      const tasks = store.queryAll(
        "SELECT id, parent_tool_call_id, runtime_generation FROM tasks WHERE turn_id = ? AND status IN ('running', 'cancellation_requested')",
        turnId,
      );
      for (const task of tasks) {
        const taskId = readString(task, "id");
        store.db.prepare("UPDATE tasks SET status = 'cancelled', error_code = 'PARENT_CANCELLED' WHERE id = ?").run(taskId);
        store.appendEvent("task.cancelled", row.sessionId, {
          taskId,
          turnId,
          parentToolCallId: readString(task, "parent_tool_call_id"),
          status: "cancelled",
          runtimeGeneration: readNumber(task, "runtime_generation"),
        });
      }
    }

    const eventRevision = store.appendEvent(COMPAT_EVENT_TYPES[status], row.sessionId, {
      turnId,
      status,
      ...(errorCode ? { errorCode } : {}),
    });
    result.eventRevision = eventRevision;
    store.db
      .prepare("UPDATE turns SET result_json = ? WHERE id = ?")
      .run(compactJsonStringify(result), turnId);

    if (createNotification && (status === "completed" || status === "error")) {
      const storedNotification: JsonRecord = {
        status,
        ...(errorCode ? { errorCode } : {}),
      };
      const insertInfo = store.db
        .prepare(
          `INSERT INTO turn_notifications(turn_id, notification_json) VALUES (?, ?)
           ON CONFLICT(turn_id) DO NOTHING`,
        )
        .run(turnId, compactJsonStringify(storedNotification));
      if (Number(insertInfo.changes) > 0) {
        const sessionRow = store.queryOne(
          "SELECT title FROM sessions WHERE id = ?",
          row.sessionId,
        );
        notification = {
          id: `turn:${turnId}`,
          kind: status === "error" ? "task.failed" : "task.completed",
          sessionId: row.sessionId,
          sessionTitle: sessionRow ? readString(sessionRow, "title") : "",
          turnId,
          ...(errorCode ? { errorCode } : {}),
          createdAt: new Date(now).toISOString(),
          readAt: null,
        };
      }
    }

    collaborationSettleLocked(store, turnId, status, now, errorCode);
  } else if (incomingUsage !== null && mergedUsage !== null) {
    const usageJson = compactJsonStringify(mergedUsage);
    const existingJson = existingUsage ? compactJsonStringify(existingUsage) : "";
    if (usageJson !== existingJson) {
      store.db
        .prepare("UPDATE turns SET usage_json = ?, updated_at_ms = ? WHERE id = ?")
        .run(usageJson, now, turnId);
      store.db
        .prepare(
          `INSERT INTO turn_usage(turn_id, usage_json) VALUES (?, ?)
           ON CONFLICT(turn_id) DO UPDATE SET usage_json = excluded.usage_json`,
        )
        .run(turnId, usageJson);
    }
  }

  if (recoverInflight) {
    recovered = recoverInflightForTurnLocked(
      store,
      row.sessionId,
      turnId,
      updated ? status : row.status,
    );
  }

  return {
    ok: updated,
    ...(notification ? { notification } : {}),
    ...(recovered ? { recovered } : {}),
  };
}


/** Register `session.configure`, `session.beginTurn`, and `session.endTurn` on `ExecuteDesktopRpc`. */
export function registerTurnDesktopMethods(
  registry: HostControlRegistry,
  store: NodeHostStore,
): void {
  registry.registerDesktopMethod("session.configure", (params) =>
    configureSession(store, readStringField(params, "id"), params),
  );

  registry.registerDesktopMethod("session.beginTurn", (params) =>
    beginTurnDesktop(store, params),
  );

  registry.registerDesktopMethod("session.endTurn", (params) => {
    const rawStatus = readOwnField(params, "status");
    if (rawStatus !== undefined && rawStatus !== null && typeof rawStatus !== "string") {
      throw new InvalidArgumentError("status must be a string");
    }
    const status =
      rawStatus === undefined || rawStatus === null || rawStatus === "" ? "completed" : rawStatus;

    const rawErrorCode = readOwnField(params, "errorCode");
    if (rawErrorCode !== undefined && rawErrorCode !== null && typeof rawErrorCode !== "string") {
      throw new InvalidArgumentError("errorCode must be a string");
    }
    const errorCode = rawErrorCode ?? null;

    const rawCreateNotification = readOwnField(params, "createNotification");
    if (rawCreateNotification !== undefined && typeof rawCreateNotification !== "boolean") {
      throw new InvalidArgumentError("createNotification must be a boolean");
    }
    const createNotification = rawCreateNotification ?? true;

    const rawRecoverInflight = readOwnField(params, "recoverInflight");
    if (rawRecoverInflight !== undefined && typeof rawRecoverInflight !== "boolean") {
      throw new InvalidArgumentError("recoverInflight must be a boolean");
    }
    const recoverInflight = rawRecoverInflight ?? false;

    return endTurnCompat(store, readStringField(params, "turnId"), {
      status,
      errorCode,
      usage: readOwnField(params, "usage"),
      createNotification,
      recoverInflight,
    });
  });
}

/** Module registrar exporting turn-related `ExecuteDesktopRpc` methods. */
export const registerTurnDesktopModule: HostControlModule = (registry, context) => {
  registerTurnDesktopMethods(registry, context.store);
};
