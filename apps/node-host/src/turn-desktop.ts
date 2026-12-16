import { createHash } from "node:crypto";
import { InvalidArgumentError, NotFoundError } from "./errors.js";
import { compactJsonStringify } from "./json.js";
import { isPlainRecord, readOwnField, readStringField } from "./rpc-fields.js";
import type { HostControlModule, HostControlRegistry } from "./rpc-registry.js";
import { readString, type NodeHostStore } from "./store.js";
import { recoverInflightForTurnLocked } from "./turn-messages.js";
import {
  clonePlainRecord,
  type JsonRecord,
  mergeUsage,
  parseStoredJsonObject,
  usageOperations,
  validateUsage,
} from "./turn-usage.js";
import {
  collaborationBindLocked,
  collaborationSettleLocked,
  readTurnRow,
} from "./turn-leases.js";
import { beginTurn } from "./turns.js";

const ALLOWED_MODES = new Set(["agent", "plan", "goal"]);
const ALLOWED_PERMISSION_MODES = new Set(["ask", "accept-edits", "auto"]);
const ALLOWED_THINKING_LEVELS = new Set(["off", "low", "medium", "high"]);
const ALLOWED_COMPAT_STATUSES = new Set(["completed", "error", "aborted"]);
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
};

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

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
      (typeof providerId !== "string" || providerId.length === 0 || providerId.length > 128)
    ) {
      throw new InvalidArgumentError("invalid provider id");
    }
    patch.providerId = providerId;
  }

  if (Object.hasOwn(params, "modelId")) {
    const modelId = readOwnField(params, "modelId");
    if (
      modelId !== null &&
      (typeof modelId !== "string" || modelId.length === 0 || modelId.length > 128)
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
      "SELECT id, mode, permission_mode FROM sessions WHERE id = ? AND deleted_at_ms IS NULL",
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
export function beginTurnDesktop(store: NodeHostStore, params: JsonRecord): { turnId: string } {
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
  return { turnId: turn.turnId };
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

/** Settle a desktop compatibility turn (`session.endTurn`), persisting usage, notification, and recovery. */
export function endTurnCompat(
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
    if (usageOperations(incomingUsage).length > 0) {
      validateUsage(incomingUsage);
    }
  }

  const createNotification = options.createNotification ?? true;
  const recoverInflight = options.recoverInflight ?? false;

  return store.withImmediateTransaction(() => {
    const row = readTurnRow(store, turnId);
    const existingUsage = parseStoredJsonObject(row.usageJson);
    const mergedUsage =
      incomingUsage !== null ? mergeUsage(existingUsage, incomingUsage) : existingUsage;
    const updated = row.status === "running" || row.status === "cancellation_requested";

    let notification: JsonRecord | undefined;
    let recovered: JsonRecord | null = null;
    const now = options.nowMs ?? store.nowMs();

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
        store.db
          .prepare(
            `INSERT INTO turn_notifications(turn_id, notification_json) VALUES (?, ?)
             ON CONFLICT(turn_id) DO NOTHING`,
          )
          .run(turnId, compactJsonStringify(storedNotification));
        notification = {
          id: `turn:${turnId}`,
          kind: status === "error" ? "task.failed" : "task.completed",
          sessionId: row.sessionId,
          turnId,
          ...(errorCode ? { errorCode } : {}),
          createdAt: new Date(now).toISOString(),
          readAt: null,
        };
      }

      collaborationSettleLocked(store, turnId, status, now, errorCode);
    } else if (incomingUsage !== null && mergedUsage !== null) {
      const usageJson = compactJsonStringify(mergedUsage);
      store.db.prepare("UPDATE turns SET usage_json = ? WHERE id = ?").run(usageJson, turnId);
      store.db
        .prepare(
          `INSERT INTO turn_usage(turn_id, usage_json) VALUES (?, ?)
           ON CONFLICT(turn_id) DO UPDATE SET usage_json = excluded.usage_json`,
        )
        .run(turnId, usageJson);
    }

    if (recoverInflight) {
      recovered = recoverInflightForTurnLocked(store, row.sessionId, turnId, status);
    }

    return {
      ok: updated,
      ...(notification ? { notification } : {}),
      ...(recovered ? { recovered } : {}),
    };
  });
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
    const status =
      rawStatus === undefined || rawStatus === null || rawStatus === ""
        ? "completed"
        : String(rawStatus);
    const rawErrorCode = readOwnField(params, "errorCode");
    const errorCode =
      rawErrorCode === undefined || rawErrorCode === null ? null : String(rawErrorCode);
    const rawCreateNotification = readOwnField(params, "createNotification");
    const createNotification =
      rawCreateNotification === undefined ? true : Boolean(rawCreateNotification);
    const recoverInflight = Boolean(readOwnField(params, "recoverInflight"));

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
