import {
  AlreadyExistsError,
  FailedPreconditionError,
  InvalidArgumentError,
} from "./errors.js";
import {
  clonePlainRecord,
  compactJsonStringify,
  type JsonRecord,
  parseStoredJsonObject,
} from "./json.js";
import { sha256Hex } from "./path-safety.js";
import { isPlainRecord } from "./rpc-fields.js";
import { type NodeHostStore, readNumber, readString } from "./store.js";
import {
  type CommittedOutcome,
  collaborationSettleLocked,
  formatTurnResultProto,
  type ProtoTurnResult,
  readTurnRow,
  verifyTurnLeaseLocked,
} from "./turn-leases.js";
import {
  clearInflightIfMessage,
  readTurnMessagesHydrated,
  upsertTurnMessage,
  validateTurnMessage,
} from "./turn-messages.js";
import {
  hasUsageOperations,
  mergeUsage,
  validateUsage,
} from "./turn-usage.js";

const ALLOWED_COMMIT_STATUSES = new Set(["completed", "error", "cancelled"]);
const COMMIT_EVENT_TYPES: Record<string, string> = {
  completed: "turn.completed",
  error: "turn.failed",
  cancelled: "turn.cancelled",
};

export type CommitTurnProposal = {
  turnId: string;
  sessionId: string;
  runtimeGeneration: number;
  owner: string;
  leaseToken: string;
  status: string;
  messages: unknown[];
  usage?: unknown;
  notification?: unknown;
  errorCode?: string;
  taskId?: string;
};

function buildNormalizedProposal(input: CommitTurnProposal): {
  proposalObj: JsonRecord;
  messages: JsonRecord[];
  usage: JsonRecord | null | undefined;
  notification: JsonRecord | null | undefined;
  errorCode: string | undefined;
  taskId: string;
} {
  if (typeof input.turnId !== "string" || !input.turnId) {
    throw new InvalidArgumentError("turnId is required");
  }
  if (typeof input.sessionId !== "string" || !input.sessionId) {
    throw new InvalidArgumentError("sessionId is required");
  }
  if (!Number.isSafeInteger(input.runtimeGeneration) || input.runtimeGeneration <= 0) {
    throw new InvalidArgumentError("runtimeGeneration must be positive");
  }
  if (typeof input.owner !== "string" || !input.owner) {
    throw new InvalidArgumentError("owner is required");
  }
  if (typeof input.leaseToken !== "string" || !input.leaseToken) {
    throw new InvalidArgumentError("leaseToken is required");
  }
  if (typeof input.status !== "string" || !ALLOWED_COMMIT_STATUSES.has(input.status)) {
    throw new InvalidArgumentError("invalid terminal turn status");
  }
  if (!Array.isArray(input.messages) || input.messages.length === 0) {
    throw new InvalidArgumentError("turn commit requires messages");
  }
  const messages = input.messages.map((msg) => validateTurnMessage(msg));
  const taskId = input.taskId ?? "";
  if (typeof taskId !== "string") {
    throw new InvalidArgumentError("invalid taskId");
  }

  const proposalObj: JsonRecord = {
    turnId: input.turnId,
    sessionId: input.sessionId,
    runtimeGeneration: input.runtimeGeneration,
    owner: input.owner,
    leaseToken: input.leaseToken,
    taskId,
    status: input.status,
    messages,
  };

  let usage: JsonRecord | null | undefined;
  if (input.usage !== undefined) {
    if (input.usage !== null && !isPlainRecord(input.usage)) {
      throw new InvalidArgumentError("usage must be an object");
    }
    usage = input.usage === null ? null : clonePlainRecord(input.usage);
    proposalObj.usage = usage;
  }

  let notification: JsonRecord | null | undefined;
  if (input.notification !== undefined) {
    if (input.notification !== null && !isPlainRecord(input.notification)) {
      throw new InvalidArgumentError("notification must be an object");
    }
    notification = input.notification === null ? null : clonePlainRecord(input.notification);
    proposalObj.notification = notification;
  }

  let errorCode: string | undefined;
  if (input.errorCode !== undefined && input.errorCode !== "") {
    if (typeof input.errorCode !== "string") {
      throw new InvalidArgumentError("invalid errorCode");
    }
    errorCode = input.errorCode;
    proposalObj.errorCode = errorCode;
  }

  return { proposalObj, messages, usage, notification, errorCode, taskId };
}

/** Commit an authoritative terminal Turn Result Proposal atomically with idempotent replay. */
export function commitTurnResult(
  store: NodeHostStore,
  proposal: CommitTurnProposal,
  nowMs?: number,
): ProtoTurnResult {
  const normalized = buildNormalizedProposal(proposal);
  const proposalHash = sha256Hex(compactJsonStringify(normalized.proposalObj));

  const outcome = store.withImmediateTransaction<CommittedOutcome<ProtoTurnResult>>(() => {
    const row = readTurnRow(store, proposal.turnId, proposal.sessionId);
    if (row.status !== "running" && row.status !== "cancellation_requested") {
      if (row.proposalHash === proposalHash && row.resultJson) {
        const replay = parseStoredJsonObject(row.resultJson);
        if (replay) {
          if (!Array.isArray(replay.messages)) {
            replay.messages = readTurnMessagesHydrated(store, proposal.turnId);
          }
          return { ok: true, value: formatTurnResultProto(replay) };
        }
      }
      if (row.status === "interrupted") {
        throw new FailedPreconditionError("TURN_INTERRUPTED");
      }
      if (row.status === "cancelled") {
        throw new FailedPreconditionError("TURN_CANCELLED");
      }
      throw new AlreadyExistsError("IDEMPOTENCY_CONFLICT");
    }

    const leaseCheck = verifyTurnLeaseLocked(store, {
      turnId: proposal.turnId,
      sessionId: proposal.sessionId,
      taskId: normalized.taskId,
      runtimeGeneration: proposal.runtimeGeneration,
      owner: proposal.owner,
      leaseToken: proposal.leaseToken,
      allowCancellation: row.status === "cancellation_requested" && proposal.status === "cancelled",
      nowMs,
    });
    if (!leaseCheck.ok) {
      return { ok: false, error: leaseCheck.error };
    }

    const activeTasks = store.queryAll(
      "SELECT id, parent_tool_call_id, runtime_generation, status FROM tasks WHERE turn_id = ? AND status IN ('running', 'cancellation_requested')",
      proposal.turnId,
    );
    if (activeTasks.length && (proposal.status !== "cancelled" || row.status !== "cancellation_requested" ||
        activeTasks.some((task) => readString(task, "status") !== "cancellation_requested"))) {
      throw new FailedPreconditionError("TASKS_ACTIVE");
    }

    const now = nowMs ?? store.nowMs();
    for (const task of activeTasks) {
      const taskId = readString(task, "id");
      store.db.prepare("UPDATE tasks SET status = 'cancelled', error_code = 'PARENT_CANCELLED' WHERE id = ?").run(taskId);
      store.appendEvent("task.cancelled", row.sessionId, {
        taskId, turnId: row.id, parentToolCallId: readString(task, "parent_tool_call_id"),
        status: "cancelled", runtimeGeneration: readNumber(task, "runtime_generation"),
      });
    }

    const rowUsage = parseStoredJsonObject(row.usageJson);
    let finalUsage: JsonRecord | null = null;
    if (normalized.usage === undefined || normalized.usage === null) {
      finalUsage = rowUsage;
    } else {
      if (hasUsageOperations(normalized.usage)) {
        validateUsage(normalized.usage);
      }
      finalUsage = mergeUsage(rowUsage, normalized.usage);
    }

    for (const msg of normalized.messages) {
      upsertTurnMessage(store, proposal.turnId, msg);
    }

    if (finalUsage !== null) {
      store.db
        .prepare(
          `INSERT INTO turn_usage(turn_id, usage_json) VALUES (?, ?)
           ON CONFLICT(turn_id) DO UPDATE SET usage_json = excluded.usage_json`,
        )
        .run(proposal.turnId, JSON.stringify(finalUsage));
    }

    const notification = normalized.notification ?? null;
    if (notification !== null) {
      store.db
        .prepare(
          `INSERT INTO turn_notifications(turn_id, notification_json) VALUES (?, ?)
           ON CONFLICT(turn_id) DO UPDATE SET notification_json = excluded.notification_json`,
        )
        .run(proposal.turnId, JSON.stringify(notification));
    }

    const storedResult: JsonRecord = {
      turnId: proposal.turnId,
      sessionId: proposal.sessionId,
      taskId: row.taskId,
      status: proposal.status,
      runtimeGeneration: proposal.runtimeGeneration,
      usage: finalUsage,
      notification,
      errorCode: normalized.errorCode ?? null,
      resultHash: proposalHash,
      eventRevision: 0,
    };

    store.db
      .prepare(
        `UPDATE turns
         SET status = ?, proposal_hash = ?, result_json = ?, usage_json = ?,
             notification_json = ?, error_code = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        proposal.status,
        proposalHash,
        JSON.stringify(storedResult),
        finalUsage !== null ? JSON.stringify(finalUsage) : null,
        notification !== null ? JSON.stringify(notification) : null,
        normalized.errorCode ?? null,
        now,
        proposal.turnId,
      );

    const eventType = COMMIT_EVENT_TYPES[proposal.status];
    const eventRevision = store.appendEvent(eventType, proposal.sessionId, {
      turnId: proposal.turnId,
      status: proposal.status,
      ...(normalized.errorCode ? { errorCode: normalized.errorCode } : {}),
    });

    storedResult.eventRevision = eventRevision;
    store.db
      .prepare("UPDATE turns SET result_json = ? WHERE id = ?")
      .run(JSON.stringify(storedResult), proposal.turnId);

    for (const msg of normalized.messages) {
      if (msg.role === "assistant" && msg.status !== "streaming" && typeof msg.id === "string") {
        clearInflightIfMessage(store, proposal.sessionId, msg.id);
      }
    }

    collaborationSettleLocked(
      store,
      proposal.turnId,
      proposal.status,
      now,
      normalized.errorCode ?? null,
    );

    return {
      ok: true,
      value: formatTurnResultProto({ ...storedResult, messages: normalized.messages }),
    };
  });

  if (!outcome.ok) {
    throw outcome.error;
  }
  return outcome.value;
}

/** Query the current persisted turn state or committed `TurnResult` by `turnId`. */
export function getTurn(store: NodeHostStore, turnId: string): ProtoTurnResult {
  const row = readTurnRow(store, turnId);
  if (row.resultJson) {
    const parsed = parseStoredJsonObject(row.resultJson);
    if (parsed) {
      if (!Array.isArray(parsed.messages)) {
        parsed.messages = readTurnMessagesHydrated(store, turnId);
      }
      return formatTurnResultProto(parsed);
    }
  }
  return {
    turnId: row.id,
    sessionId: row.sessionId,
    taskId: row.taskId,
    status: row.status,
    runtimeGeneration: row.runtimeGeneration,
    messagesJson: [],
    usageJson: "",
    notificationJson: "",
    errorCode: row.errorCode ?? "",
    resultHash: "",
    eventRevision: 0,
  };
}
