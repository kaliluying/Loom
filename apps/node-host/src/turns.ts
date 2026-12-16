import { AlreadyExistsError, InvalidArgumentError } from "./errors.js";
import { parseStrictJson } from "./json.js";
import {
  readNumberField,
  readOwnField,
  readStringArrayField,
  readStringField,
} from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { ensureActiveSession } from "./sessions.js";
import { readNumber, readString, type DbRow, type NodeHostStore } from "./store.js";
import { commitTurnResult, getTurn } from "./turn-commit.js";
import {
  AbortedError,
  collaborationBindLocked,
  generateLeaseToken,
  interruptTurnAndTasksLocked,
  nextTurnCreatedAtLocked,
  type ProtoTurnAdmission,
  TURN_LEASE_DURATION_MS,
} from "./turn-leases.js";
import {
  appendMessage,
  findSessionMessageRow,
  isIsoTimestampWithZone,
  recoverInflightMessages,
  saveInflightMessage,
  upsertTurnMessage,
  validateTurnMessage,
} from "./turn-messages.js";
import { type JsonRecord, parseStrictJsonObject, recordUsage } from "./turn-usage.js";

export type BeginTurnOptions = {
  sessionId: string;
  runtimeGeneration: number;
  owner?: string;
  taskId?: string;
  idempotencyKey?: string;
  userMessage?: unknown;
  sessionMessageId?: string;
  leaseDurationMs?: number;
  nowMs?: number;
};

function validateAdmittedUserMessage(raw: unknown, taskId: string): JsonRecord {
  const msg = validateTurnMessage(raw);
  const id = readOwnField(msg, "id");
  const content = readOwnField(msg, "content");
  const createdAt = readOwnField(msg, "createdAt");
  if (
    taskId ||
    msg.role !== "user" ||
    msg.status !== "complete" ||
    typeof id !== "string" ||
    id.trim().length === 0 ||
    id.length > 256 ||
    typeof content !== "string" ||
    content.trim().length === 0 ||
    typeof createdAt !== "string" ||
    createdAt.length > 40 ||
    !isIsoTimestampWithZone(createdAt)
  ) {
    throw new InvalidArgumentError("invalid admitted user message");
  }
  return msg;
}

function parseAdmissionFromIdempotency(cached: DbRow): ProtoTurnAdmission {
  const turnId = cached.id ?? cached.turnId ?? "";
  const sessionId = cached.session_id ?? cached.sessionId ?? "";
  const taskId = cached.task_id ?? cached.taskId ?? "";
  const runtimeGeneration = cached.runtime_generation ?? cached.runtimeGeneration ?? 0;
  const leaseToken = cached.lease_token ?? cached.leaseToken ?? "";
  const leaseExpiresAtMs = cached.lease_expires_at_ms ?? cached.leaseExpiresAtMs ?? 0;
  const queuePosition = cached.queue_position ?? cached.queuePosition ?? 0;

  return {
    found: typeof cached.found === "boolean" ? cached.found : true,
    turnId: String(turnId),
    sessionId: String(sessionId),
    taskId: String(taskId),
    runtimeGeneration: Number(runtimeGeneration),
    owner: String(cached.owner ?? ""),
    leaseToken: String(leaseToken),
    leaseExpiresAtMs: Number(leaseExpiresAtMs),
    status: String(cached.status ?? "running"),
    queuePosition: Number(queuePosition),
  };
}

/** Admit a running leased turn for a session, validating fencing, idempotency, and prompt admission. */
export function beginTurn(store: NodeHostStore, options: BeginTurnOptions): ProtoTurnAdmission {
  const sessionId = options.sessionId;
  const runtimeGeneration = options.runtimeGeneration;
  const owner = options.owner ?? "electron-main";
  const taskId = options.taskId ?? "";
  const idempotencyKey = options.idempotencyKey ?? "";
  const leaseDurationMs = options.leaseDurationMs ?? TURN_LEASE_DURATION_MS;

  if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > 256) {
    throw new InvalidArgumentError("invalid session id");
  }
  if (!Number.isSafeInteger(runtimeGeneration) || runtimeGeneration <= 0) {
    throw new InvalidArgumentError("invalid runtime generation");
  }
  if (typeof owner !== "string" || owner.length === 0 || owner.length > 256) {
    throw new InvalidArgumentError("invalid turn owner");
  }
  if (typeof taskId !== "string" || taskId.length > 256) {
    throw new InvalidArgumentError("invalid task id");
  }

  let validatedUserMessage: JsonRecord | undefined;
  if (options.userMessage !== undefined) {
    validatedUserMessage = validateAdmittedUserMessage(options.userMessage, taskId);
  }
  const sessionMessageId = options.sessionMessageId ?? "";
  if (typeof sessionMessageId !== "string") {
    throw new InvalidArgumentError("invalid collaboration prompt");
  }
  if (sessionMessageId && (validatedUserMessage === undefined || sessionMessageId.length > 256)) {
    throw new InvalidArgumentError("invalid collaboration prompt");
  }

  const requestPayload: JsonRecord = {
    operation: "BeginTurn",
    sessionId,
    runtimeGeneration,
    owner,
    taskId,
    ...(validatedUserMessage !== undefined ? { userMessage: validatedUserMessage } : {}),
    ...(sessionMessageId ? { sessionMessageId } : {}),
  };
  const requestHash = store.commandRequestHash(idempotencyKey, requestPayload);

  return store.withImmediateTransaction(() => {
    ensureActiveSession(store, sessionId);
    const previous = store.readIdempotentResult(idempotencyKey, requestHash);
    if (previous) {
      return parseAdmissionFromIdempotency(previous);
    }

    const now = options.nowMs ?? store.nowMs();
    const active = store.queryOne(
      `SELECT id, runtime_generation, lease_expires_at_ms
       FROM turns
       WHERE session_id = ? AND status IN ('running', 'cancellation_requested')
       LIMIT 1`,
      sessionId,
    );
    if (active) {
      const activeId = readString(active, "id");
      const activeGen = readNumber(active, "runtime_generation");
      const activeExpires = readNumber(active, "lease_expires_at_ms");
      if (now >= activeExpires) {
        interruptTurnAndTasksLocked(store, activeId, sessionId, "lease_expired", now);
      } else if (activeGen !== runtimeGeneration) {
        interruptTurnAndTasksLocked(store, activeId, sessionId, "runtime_replaced", now);
      } else {
        throw new AbortedError("TURN_BUSY");
      }
    }

    const queued = store.queryOne(
      "SELECT 1 AS present FROM turns WHERE session_id = ? AND status = 'queued' LIMIT 1",
      sessionId,
    );
    if (queued) {
      throw new AbortedError("TURN_QUEUE_PENDING");
    }

    if (validatedUserMessage) {
      const userMsgId = String(validatedUserMessage.id);
      if (findSessionMessageRow(store, sessionId, userMsgId) !== null) {
        throw new AlreadyExistsError("IDEMPOTENCY_CONFLICT");
      }
    }

    const turnId = store.generateId("turn");
    const createdAtMs = nextTurnCreatedAtLocked(store, sessionId, now);
    const leaseToken = generateLeaseToken();
    const leaseExpiresAtMs = now + leaseDurationMs;

    store.db
      .prepare(
        `INSERT INTO turns(
           id, session_id, task_id, runtime_generation, owner, lease_token,
           lease_expires_at_ms, status, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`,
      )
      .run(
        turnId,
        sessionId,
        taskId || null,
        runtimeGeneration,
        owner,
        leaseToken,
        leaseExpiresAtMs,
        createdAtMs,
        now,
      );

    if (validatedUserMessage) {
      upsertTurnMessage(store, turnId, validatedUserMessage);
    }
    if (sessionMessageId) {
      collaborationBindLocked(store, sessionMessageId, turnId, sessionId, now);
    }

    store.appendEvent("turn.started", sessionId, {
      turnId,
      runtimeGeneration,
      ...(taskId ? { taskId } : {}),
    });

    const admission: ProtoTurnAdmission = {
      found: true,
      turnId,
      sessionId,
      taskId,
      runtimeGeneration,
      owner,
      leaseToken,
      leaseExpiresAtMs,
      status: "running",
      queuePosition: 0,
    };
    // Python Host persists snake_case keys inside idempotency.result_json for BeginTurn.
    store.writeIdempotentResult(idempotencyKey, requestHash, {
      found: true,
      id: turnId,
      session_id: sessionId,
      task_id: taskId,
      runtime_generation: runtimeGeneration,
      owner,
      lease_token: leaseToken,
      lease_expires_at_ms: leaseExpiresAtMs,
      status: "running",
      queue_position: 0,
    });
    return admission;
  });
}

/** Register typed turn execution, transcript message, usage, and inflight recovery RPCs. */
export const registerTurnsModule: HostControlModule = (registry, context) => {
  const { store } = context;

  registry.registerUnary("BeginTurn", (request) => {
    const hasUserMessage =
      readOwnField(request, "_userMessageJson") === "userMessageJson" ||
      readOwnField(request, "userMessageJson") !== undefined;
    const userMessage = hasUserMessage
      ? parseStrictJson(readStringField(request, "userMessageJson"))
      : undefined;

    return beginTurn(store, {
      sessionId: readStringField(request, "sessionId"),
      runtimeGeneration: readNumberField(request, "runtimeGeneration", 0),
      owner: readStringField(request, "owner"),
      taskId: readStringField(request, "taskId"),
      idempotencyKey: readStringField(request, "idempotencyKey"),
      userMessage,
      sessionMessageId: readStringField(request, "sessionMessageId"),
    });
  });

  registry.registerUnary("CommitTurnResult", (request) => {
    const messages = readStringArrayField(request, "messagesJson").map((raw) =>
      parseStrictJson(raw),
    );
    const usageJson = readStringField(request, "usageJson");
    const notificationJson = readStringField(request, "notificationJson");
    const errorCode = readStringField(request, "errorCode");

    return commitTurnResult(store, {
      turnId: readStringField(request, "turnId"),
      sessionId: readStringField(request, "sessionId"),
      runtimeGeneration: readNumberField(request, "runtimeGeneration", 0),
      owner: readStringField(request, "owner"),
      leaseToken: readStringField(request, "leaseToken"),
      taskId: readStringField(request, "taskId"),
      status: readStringField(request, "status"),
      messages,
      ...(usageJson ? { usage: parseStrictJson(usageJson) } : {}),
      ...(notificationJson ? { notification: parseStrictJson(notificationJson) } : {}),
      ...(errorCode ? { errorCode } : {}),
    });
  });

  registry.registerUnary("GetTurn", (request) =>
    getTurn(store, readStringField(request, "turnId")),
  );

  registry.registerUnary("AppendMessage", (request) => {
    const message = parseStrictJsonObject(readStringField(request, "messageJson"), "message JSON");
    return appendMessage(
      store,
      readStringField(request, "sessionId"),
      message,
      readStringField(request, "turnId"),
    );
  });

  registry.registerUnary("RecordUsage", (request) => {
    const usage = parseStrictJsonObject(readStringField(request, "usageJson"), "usage JSON");
    return {
      ok: recordUsage(
        store,
        readStringField(request, "sessionId"),
        readStringField(request, "turnId"),
        usage,
      ),
    };
  });

  registry.registerUnary("SaveInflightMessage", (request) => {
    const message = parseStrictJsonObject(readStringField(request, "messageJson"), "message JSON");
    return {
      ok: true,
      saved: saveInflightMessage(
        store,
        readStringField(request, "sessionId"),
        readStringField(request, "turnId"),
        message,
      ),
    };
  });

  registry.registerUnary("RecoverInflightMessages", () => ({
    ok: true,
    count: recoverInflightMessages(store),
  }));
};
