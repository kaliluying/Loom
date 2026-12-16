import * as grpc from "@grpc/grpc-js";
import {
  InvalidArgumentError,
  PermissionDeniedError,
  ResourceExhaustedError,
  toGrpcServiceError,
} from "./errors.js";
import { canonicalJsonStringify, parseStrictJson } from "./json.js";
import type { DesktopRpcContext, HostControlModule } from "./rpc-registry.js";
import {
  readNullableNumber,
  readNullableString,
  readNumber,
  readString,
  type NodeHostStore,
} from "./store.js";

const SETTINGS_NAMESPACE = "app";
const SETTINGS_KEY = "app";
const PROVIDER_SECRET_CLEANUP_NS = "internal.provider_secret_cleanup";
const DEFAULT_NOTIFICATION_LIMIT = 50;
const MAX_NOTIFICATION_LIMIT = 512;
const MAX_NOTIFICATION_QUEUE_SIZE = 64;
const NOTIFICATION_WRITE_TIMEOUT_MS = 1_000;

export type ProtoStateEntry = { found: boolean; valueJson: string };
export type ProtoHostNotification = { method: string; paramsJson: string };

export type ProtoNotificationRecord = {
  id: string;
  kind: string;
  sessionId: string;
  sessionTitle: string;
  turnId: string;
  errorCode: string;
  createdAt: string;
  readAt: string;
};

export type ProtoNotificationsList = {
  notifications: ProtoNotificationRecord[];
  unreadCount: number;
};

type NotificationSubscriber = {
  queue: ProtoHostNotification[];
  closed: boolean;
  wakeUp: () => void;
};

const storeNotificationSubscribers = new WeakMap<NodeHostStore, Set<NotificationSubscriber>>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readStringField(obj: unknown, key: string, fallback = ""): string {
  return isPlainObject(obj) && typeof obj[key] === "string" ? obj[key] : fallback;
}

function readBooleanField(obj: unknown, key: string, fallback = false): boolean {
  return isPlainObject(obj) && typeof obj[key] === "boolean" ? obj[key] : fallback;
}

function readNumberField(obj: unknown, key: string, fallback = 0): number {
  return isPlainObject(obj) && typeof obj[key] === "number" && Number.isFinite(obj[key])
    ? obj[key]
    : fallback;
}

function tryParseStoredJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function parseStrictRequestJson(raw: string, errorMessage: string): unknown {
  try {
    return parseStrictJson(raw);
  } catch {
    throw new InvalidArgumentError(errorMessage);
  }
}

function firstTruthyString(primary: unknown, fallback: string | null): string {
  if (
    primary !== undefined &&
    primary !== null &&
    primary !== "" &&
    primary !== false &&
    primary !== 0
  ) {
    return String(primary);
  }
  return fallback ?? "";
}

function mergePlainObjects(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const source of [base, patch]) {
    for (const key of Object.keys(source)) {
      const descriptor = Object.getOwnPropertyDescriptor(source, key);
      if (descriptor && descriptor.value !== undefined) {
        Object.defineProperty(merged, key, {
          value: descriptor.value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
  }
  return merged;
}

function assertExternalStateNamespace(namespace: string): void {
  if (namespace === PROVIDER_SECRET_CLEANUP_NS) {
    throw new PermissionDeniedError("internal state namespace");
  }
}

function updateKeyedObject(
  store: NodeHostStore,
  namespace: string,
  key: string,
  patch: Record<string, unknown>,
): string {
  return store.withImmediateTransaction(() => {
    const row = store.queryOne("SELECT value_json FROM kv WHERE ns = ? AND key = ?", namespace, key);
    const parsed = row ? tryParseStoredJson(readString(row, "value_json")) : undefined;
    const current = isPlainObject(parsed) ? parsed : {};
    const serialized = canonicalJsonStringify(mergePlainObjects(current, patch));
    store.db
      .prepare("INSERT OR REPLACE INTO kv (ns, key, value_json, updated_at) VALUES (?, ?, ?, ?)")
      .run(namespace, key, serialized, store.nowMs());
    return serialized;
  });
}

/** Read application settings from `kv('app', 'app')`, defaulting to `{}`. */
export function getSettings(store: NodeHostStore): { settingsJson: string } {
  const row = store.queryOne(
    "SELECT value_json FROM kv WHERE ns = ? AND key = ?",
    SETTINGS_NAMESPACE,
    SETTINGS_KEY,
  );
  if (!row) return { settingsJson: "{}" };
  const parsed = tryParseStoredJson(readString(row, "value_json"));
  return { settingsJson: isPlainObject(parsed) ? canonicalJsonStringify(parsed) : "{}" };
}

/** Atomically validate and shallow-merge settings JSON into `kv('app', 'app')`. */
export function setSettings(store: NodeHostStore, settingsJson: string): { settingsJson: string } {
  const parsed = parseStrictRequestJson(settingsJson, "invalid settings JSON");
  if (!isPlainObject(parsed)) {
    throw new InvalidArgumentError("settings must be an object");
  }
  return {
    settingsJson: updateKeyedObject(store, SETTINGS_NAMESPACE, SETTINGS_KEY, parsed),
  };
}

/** Read a scoped state entry from `kv`, returning `found: false` when absent or malformed. */
export function getState(store: NodeHostStore, namespace: string, key: string): ProtoStateEntry {
  assertExternalStateNamespace(namespace);
  const row = store.queryOne("SELECT value_json FROM kv WHERE ns = ? AND key = ?", namespace, key);
  if (!row) return { found: false, valueJson: "" };
  const parsed = tryParseStoredJson(readString(row, "value_json"));
  if (parsed === undefined) return { found: false, valueJson: "" };
  return { found: true, valueJson: canonicalJsonStringify(parsed) };
}

/** Write or atomically merge a scoped JSON state entry in `kv`. */
export function updateState(
  store: NodeHostStore,
  input: { namespace: string; key: string; valueJson: string; mergeObject: boolean },
): ProtoStateEntry {
  assertExternalStateNamespace(input.namespace);
  const parsed = parseStrictRequestJson(input.valueJson, "invalid state JSON");
  if (input.mergeObject) {
    if (!isPlainObject(parsed)) {
      throw new InvalidArgumentError("merged state must be an object");
    }
    return {
      found: true,
      valueJson: updateKeyedObject(store, input.namespace, input.key, parsed),
    };
  }
  const serialized = canonicalJsonStringify(parsed);
  store.withImmediateTransaction(() => {
    store.db
      .prepare("INSERT OR REPLACE INTO kv (ns, key, value_json, updated_at) VALUES (?, ?, ?, ?)")
      .run(input.namespace, input.key, serialized, store.nowMs());
  });
  return { found: true, valueJson: serialized };
}

/** Delete a scoped state entry from `kv` and return whether a row was removed. */
export function deleteState(
  store: NodeHostStore,
  namespace: string,
  key: string,
): { deleted: boolean } {
  assertExternalStateNamespace(namespace);
  return store.withImmediateTransaction(() => {
    const outcome = store.db.prepare("DELETE FROM kv WHERE ns = ? AND key = ?").run(namespace, key);
    return { deleted: Number(outcome.changes) > 0 };
  });
}

/** List durable turn notifications ordered newest-first alongside the total unread count. */
export function listNotifications(
  store: NodeHostStore,
  input: { unreadOnly?: boolean; limit?: number } = {},
): ProtoNotificationsList {
  const limit = Math.max(
    1,
    Math.min(Math.trunc((input.limit ?? 0) || DEFAULT_NOTIFICATION_LIMIT), MAX_NOTIFICATION_LIMIT),
  );
  const whereClause = input.unreadOnly ? "WHERE tn.read_at IS NULL" : "";
  return store.withReadTransaction(() => {
    const rows = store.queryAll(
      `SELECT tn.turn_id, tn.notification_json, tn.read_at, t.session_id,
              t.status, t.error_code, t.updated_at_ms, s.title
       FROM turn_notifications tn
       JOIN turns t ON t.id = tn.turn_id
       JOIN sessions s ON s.id = t.session_id
       ${whereClause}
       ORDER BY t.updated_at_ms DESC, tn.turn_id DESC LIMIT ?`,
      limit,
    );
    const notifications: ProtoNotificationRecord[] = rows.map((row) => {
      const parsed = tryParseStoredJson(readString(row, "notification_json"));
      const raw = isPlainObject(parsed) ? parsed : {};
      const status = firstTruthyString(raw.status, readNullableString(row, "status"));
      const errorCode = firstTruthyString(raw.errorCode, readNullableString(row, "error_code"));
      const turnId = readString(row, "turn_id");
      const readAtMs = readNullableNumber(row, "read_at");
      return {
        id: `turn:${turnId}`,
        kind: status === "error" ? "task.failed" : "task.completed",
        sessionId: readString(row, "session_id"),
        sessionTitle: readString(row, "title"),
        turnId,
        errorCode,
        createdAt: new Date(readNumber(row, "updated_at_ms")).toISOString(),
        readAt: readAtMs !== null && readAtMs !== 0 ? new Date(readAtMs).toISOString() : "",
      };
    });
    const unreadRow = store.queryOne(
      "SELECT COUNT(*) AS count FROM turn_notifications WHERE read_at IS NULL",
    );
    return { notifications, unreadCount: unreadRow ? readNumber(unreadRow, "count", 0) : 0 };
  });
}

/** Mark one `turn:<turnId>` notification as read, preserving its original `read_at` if already set. */
export function markNotificationRead(
  store: NodeHostStore,
  notificationId: string,
): { ok: boolean } {
  if (!notificationId.startsWith("turn:")) return { ok: false };
  const turnId = notificationId.slice("turn:".length);
  return store.withImmediateTransaction(() => {
    const outcome = store.db
      .prepare("UPDATE turn_notifications SET read_at = COALESCE(read_at, ?) WHERE turn_id = ?")
      .run(store.nowMs(), turnId);
    return { ok: Number(outcome.changes) > 0 };
  });
}

/** Mark all unread durable turn notifications as read. */
export function markAllNotificationsRead(store: NodeHostStore): { ok: boolean } {
  store.withImmediateTransaction(() => {
    store.db
      .prepare("UPDATE turn_notifications SET read_at = COALESCE(read_at, ?)")
      .run(store.nowMs());
  });
  return { ok: true };
}

/** Delete all durable turn notifications. */
export function clearNotifications(store: NodeHostStore): { ok: boolean } {
  store.withImmediateTransaction(() => {
    store.db.prepare("DELETE FROM turn_notifications").run();
  });
  return { ok: true };
}

/**
 * Push an in-process `HostNotification` to all active `SubscribeNotifications` streams for `store`,
 * matching Python Host's bounded (`maxsize=64`, drop-when-full) fan-out semantics.
 */
export function emitHostNotification(
  store: NodeHostStore,
  method: string,
  params: Record<string, unknown> = {},
): void {
  const normalizedMethod = method.trim();
  if (!normalizedMethod) {
    throw new InvalidArgumentError("notification method must be non-empty");
  }
  const paramsJson = canonicalJsonStringify(params);
  const subscribers = storeNotificationSubscribers.get(store);
  if (!subscribers || subscribers.size === 0) return;

  for (const subscriber of [...subscribers]) {
    if (subscriber.closed || subscriber.queue.length >= MAX_NOTIFICATION_QUEUE_SIZE) continue;
    subscriber.queue.push({ method: normalizedMethod, paramsJson });
    subscriber.wakeUp();
  }
}

async function writeNotificationWithTimeout(
  call: grpc.ServerWritableStream<unknown, unknown>,
  notification: ProtoHostNotification,
  timeoutMs: number,
  registerAbort: (abortFn: () => void) => () => void,
): Promise<void> {
  await new Promise<void>((resolveWrite, rejectWrite) => {
    if (call.cancelled || call.destroyed) {
      rejectWrite(new Error("notification stream cancelled"));
      return;
    }
    let settled = false;
    let unregisterAbort: () => void = () => {};
    const settle = (err?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) rejectWrite(err);
      else resolveWrite();
    };
    const onError = (err: Error) => settle(err);
    const onCancelled = () => settle(new Error("notification stream cancelled"));
    const onDrain = () => settle();
    const timer = setTimeout(
      () => settle(new ResourceExhaustedError("notification stream write timed out")),
      timeoutMs,
    );
    const cleanup = () => {
      clearTimeout(timer);
      unregisterAbort();
      call.off("error", onError);
      call.off("cancelled", onCancelled);
      call.off("close", onCancelled);
      call.off("drain", onDrain);
    };
    unregisterAbort = registerAbort(onCancelled);
    call.once("error", onError);
    call.once("cancelled", onCancelled);
    call.once("close", onCancelled);

    if (call.write(notification)) {
      settle();
      return;
    }
    if (!settled) call.once("drain", onDrain);
  });
}

async function handleSubscribeNotifications(
  call: grpc.ServerWritableStream<unknown, unknown>,
  context: DesktopRpcContext,
): Promise<void> {
  if (call.cancelled || call.destroyed) return;

  let closed = false;
  let wakeResolve: (() => void) | null = null;
  const writeAborters = new Set<() => void>();
  const wakeUp = () => {
    if (!wakeResolve) return;
    const resolve = wakeResolve;
    wakeResolve = null;
    resolve();
  };
  const subscriber: NotificationSubscriber = { queue: [], closed: false, wakeUp };
  let subscribers = storeNotificationSubscribers.get(context.store);
  if (!subscribers) {
    subscribers = new Set();
    storeNotificationSubscribers.set(context.store, subscribers);
  }
  subscribers.add(subscriber);

  const abortStream = () => {
    if (closed) return;
    closed = true;
    subscriber.closed = true;
    for (const cancelWrite of [...writeAborters]) cancelWrite();
    wakeUp();
  };
  const registerWriteAbort = (abortFn: () => void) => {
    writeAborters.add(abortFn);
    return () => writeAborters.delete(abortFn);
  };
  const unregisterGlobalAbort = context.registerStreamAborter(abortStream);
  call.once("cancelled", abortStream);
  call.once("close", abortStream);
  call.once("error", abortStream);

  const waitNextSignal = (): Promise<void> =>
    new Promise<void>((resolveWait) => {
      if (closed || call.cancelled || call.destroyed) {
        resolveWait();
        return;
      }
      wakeResolve = resolveWait;
    });

  try {
    call.sendMetadata(new grpc.Metadata());
    while (!closed && !call.cancelled && !call.destroyed) {
      while (subscriber.queue.length > 0 && !closed && !call.cancelled && !call.destroyed) {
        const next = subscriber.queue.shift();
        if (!next) continue;
        await writeNotificationWithTimeout(
          call,
          next,
          NOTIFICATION_WRITE_TIMEOUT_MS,
          registerWriteAbort,
        );
      }
      if (closed || call.cancelled || call.destroyed) break;
      await waitNextSignal();
    }
  } catch (error) {
    if (!closed && !call.cancelled && !call.destroyed) {
      call.emit("error", toGrpcServiceError(error));
    }
  } finally {
    closed = true;
    subscriber.closed = true;
    unregisterGlobalAbort();
    const currentSet = storeNotificationSubscribers.get(context.store);
    if (currentSet) {
      currentSet.delete(subscriber);
      if (currentSet.size === 0) storeNotificationSubscribers.delete(context.store);
    }
    call.off("cancelled", abortStream);
    call.off("close", abortStream);
    call.off("error", abortStream);
    if (!call.cancelled && !call.destroyed) call.end();
  }
}

/**
 * Register settings, keyed state, and notification RPCs (`GetSettings`, `SetSettings`,
 * `GetState`, `UpdateState`, `DeleteState`, `ListNotifications`, `MarkNotificationRead`,
 * `MarkAllNotificationsRead`, `ClearNotifications`, `SubscribeNotifications`).
 */
export const registerSettingsNotificationsModule: HostControlModule = (registry, context) => {
  const { store } = context;
  registry.registerUnary("GetSettings", () => getSettings(store));
  registry.registerUnary("SetSettings", (request) =>
    setSettings(store, readStringField(request, "settingsJson")),
  );
  registry.registerUnary("GetState", (request) =>
    getState(store, readStringField(request, "namespace"), readStringField(request, "key")),
  );
  registry.registerUnary("UpdateState", (request) =>
    updateState(store, {
      namespace: readStringField(request, "namespace"),
      key: readStringField(request, "key"),
      valueJson: readStringField(request, "valueJson"),
      mergeObject: readBooleanField(request, "mergeObject", false),
    }),
  );
  registry.registerUnary("DeleteState", (request) =>
    deleteState(store, readStringField(request, "namespace"), readStringField(request, "key")),
  );
  registry.registerUnary("ListNotifications", (request) =>
    listNotifications(store, {
      unreadOnly: readBooleanField(request, "unreadOnly", false),
      limit: readNumberField(request, "limit", 0),
    }),
  );
  registry.registerUnary("MarkNotificationRead", (request) =>
    markNotificationRead(store, readStringField(request, "id")),
  );
  registry.registerUnary("MarkAllNotificationsRead", () => markAllNotificationsRead(store));
  registry.registerUnary("ClearNotifications", () => clearNotifications(store));
  registry.registerServerStream("SubscribeNotifications", (call) => {
    void handleSubscribeNotifications(call, context);
  });
};
