import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { DEFAULT_HOST_CONTROL_MODULES } from "./default-modules.js";
import {
  FailedPreconditionError,
  InvalidArgumentError,
  PermissionDeniedError,
  ResourceExhaustedError,
  toGrpcServiceError,
} from "./errors.js";
import { canonicalJsonStringify, parseStrictJson } from "./json.js";
import {
  HostControlRegistry,
  isPromiseLike,
  type DesktopRpcContext,
  type HostControlModule,
} from "./rpc-registry.js";
import {
  createSession,
  ensureActiveSession,
  getSession,
  getSnapshot,
  listSessions,
  renameSession,
} from "./sessions.js";
import type { NodeHostStore, StoredHostEvent } from "./store.js";

export const PROTOCOL_VERSION = 1;
export const HOST_VERSION = "node-host-0.1";

const SERVER_PRINCIPAL = "node-host";
const MAX_RECEIVE_MESSAGE_LENGTH = 16 * 1024 * 1024;
const MAX_SUBSCRIPTIONS = 16;
const MAX_SESSION_SUBSCRIPTIONS = 4;
const EVENT_WRITE_TIMEOUT_MS = 1_000;
const FALLBACK_POLL_INTERVAL_MS = 1_000;
const MAX_DESKTOP_METHOD_LENGTH = 128;

const HOST_CAPABILITIES = [
  "sessions",
  "events.snapshot",
  "events.subscribe",
  "turn.durable-prompt",
  "sessions.history-window",
];

export type HostControlServerOptions = {
  socketPath: string;
  authToken: string;
  protoPath: string;
  store: NodeHostStore;
  modules?: HostControlModule[];
};

export type RunningGrpcServer = {
  stop: () => Promise<void>;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readStringField(obj: unknown, key: string, fallback = ""): string {
  if (!isPlainObject(obj)) return fallback;
  const value = obj[key];
  return typeof value === "string" ? value : fallback;
}

function readOptionalBooleanField(obj: unknown, key: string): boolean | undefined {
  if (!isPlainObject(obj)) return undefined;
  const value = obj[key];
  return typeof value === "boolean" ? value : undefined;
}

function readBooleanField(obj: unknown, key: string, fallback = false): boolean {
  if (!isPlainObject(obj)) return fallback;
  const value = obj[key];
  return typeof value === "boolean" ? value : fallback;
}

function readNumberField(obj: unknown, key: string, fallback = 0): number {
  if (!isPlainObject(obj)) return fallback;
  const value = obj[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function readOptionalNumberField(obj: unknown, key: string): number | undefined {
  if (!isPlainObject(obj)) return undefined;
  const value = obj[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function loadHostControlService(protoPath: string): grpc.ServiceDefinition {
  const packageDefinition = protoLoader.loadSync(protoPath, {
    keepCase: false,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const entry = packageDefinition["agent_host.v1.HostControl"];
  if (!entry || "format" in entry) {
    throw new Error(`Could not load agent_host.v1.HostControl from ${protoPath}`);
  }
  return entry;
}

async function writeEventWithTimeout(
  call: grpc.ServerWritableStream<unknown, unknown>,
  event: StoredHostEvent,
  timeoutMs: number,
  registerAbort: (abortFn: () => void) => () => void,
): Promise<void> {
  await new Promise<void>((resolveWrite, rejectWrite) => {
    if (call.cancelled || call.destroyed) {
      rejectWrite(new Error("event stream cancelled"));
      return;
    }
    let settled = false;
    let unregisterAbort: () => void = () => {};
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectWrite(err);
    };
    const onCancelled = () => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectWrite(new Error("event stream cancelled"));
    };
    const onDrain = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveWrite();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectWrite(
        new ResourceExhaustedError(
          "subscription write timed out; recover with GetSnapshot pagination",
        ),
      );
    }, timeoutMs);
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

    const canContinue = call.write(event);
    if (canContinue) {
      if (!settled) {
        settled = true;
        cleanup();
        resolveWrite();
      }
      return;
    }
    if (!settled) {
      call.once("drain", onDrain);
    }
  });
}

/**
 * Create, bind, and start the authenticated `agent_host.v1.HostControl` Unix domain socket server.
 */
export async function createHostControlGrpcServer(
  options: HostControlServerOptions,
): Promise<RunningGrpcServer> {
  const service = loadHostControlService(options.protoPath);
  const server = new grpc.Server({
    "grpc.max_receive_message_length": MAX_RECEIVE_MESSAGE_LENGTH,
  });

  const activeStreamAborters = new Set<() => void>();
  const subscriptionCounts = new Map<string, number>();
  let totalSubscriptions = 0;

  const subscribeEventsHandler = (
    call: grpc.ServerWritableStream<unknown, unknown>,
  ): void => {
    void (async () => {
      const sessionId = readStringField(call.request, "sessionId");
      let revision = readNumberField(call.request, "afterRevision", 0);

      let initialEvents: StoredHostEvent[];
      try {
        initialEvents = options.store.readEventsAfter(sessionId, revision, (id) =>
          ensureActiveSession(options.store, id),
        );
      } catch (error) {
        call.emit("error", toGrpcServiceError(error));
        return;
      }

      const sessionCount = subscriptionCounts.get(sessionId) ?? 0;
      if (totalSubscriptions >= MAX_SUBSCRIPTIONS || sessionCount >= MAX_SESSION_SUBSCRIPTIONS) {
        call.emit(
          "error",
          toGrpcServiceError(new ResourceExhaustedError("subscription admission limit")),
        );
        return;
      }

      totalSubscriptions += 1;
      subscriptionCounts.set(sessionId, sessionCount + 1);

      let closed = false;
      let wakeResolve: (() => void) | null = null;
      const writeAborters = new Set<() => void>();
      const wakeUp = () => {
        if (wakeResolve) {
          const resolve = wakeResolve;
          wakeResolve = null;
          resolve();
        }
      };
      const unsubscribeStore = options.store.subscribeSessionEvents(sessionId, wakeUp);
      const abortStream = () => {
        closed = true;
        for (const cancelWrite of [...writeAborters]) {
          cancelWrite();
        }
        wakeUp();
      };
      const registerWriteAbort = (abortFn: () => void) => {
        writeAborters.add(abortFn);
        return () => writeAborters.delete(abortFn);
      };
      activeStreamAborters.add(abortStream);
      call.once("cancelled", abortStream);
      call.once("close", abortStream);
      call.once("error", abortStream);

      const waitNextSignal = (): Promise<void> =>
        new Promise<void>((resolveWait) => {
          if (closed || call.cancelled) {
            resolveWait();
            return;
          }
          const timer = setTimeout(() => {
            if (wakeResolve === finish) wakeResolve = null;
            resolveWait();
          }, FALLBACK_POLL_INTERVAL_MS);
          const finish = () => {
            clearTimeout(timer);
            resolveWait();
          };
          wakeResolve = finish;
        });

      try {
        const initialMeta = new grpc.Metadata();
        initialMeta.add("subscription-admitted", "1");
        call.sendMetadata(initialMeta);

        let batch = initialEvents;
        while (!closed && !call.cancelled) {
          for (const event of batch) {
            if (closed || call.cancelled) break;
            await writeEventWithTimeout(call, event, EVENT_WRITE_TIMEOUT_MS, registerWriteAbort);
            revision = event.revision;
          }
          if (closed || call.cancelled) break;

          batch = options.store.readEventsAfter(sessionId, revision, (id) =>
            ensureActiveSession(options.store, id),
          );
          if (batch.length > 0) continue;

          await waitNextSignal();
          if (closed || call.cancelled) break;

          batch = options.store.readEventsAfter(sessionId, revision, (id) =>
            ensureActiveSession(options.store, id),
          );
        }
        if (!call.cancelled && !call.destroyed) {
          call.end();
        }
      } catch (error) {
        if (!closed && !call.cancelled && !call.destroyed) {
          call.emit("error", toGrpcServiceError(error));
        }
      } finally {
        closed = true;
        activeStreamAborters.delete(abortStream);
        unsubscribeStore();
        totalSubscriptions = Math.max(0, totalSubscriptions - 1);
        const remaining = (subscriptionCounts.get(sessionId) ?? 1) - 1;
        if (remaining > 0) {
          subscriptionCounts.set(sessionId, remaining);
        } else {
          subscriptionCounts.delete(sessionId);
        }
      }
    })();
  };

  const registry = new HostControlRegistry();
  for (const capability of HOST_CAPABILITIES) {
    registry.registerCapability(capability);
  }
  const context: DesktopRpcContext = {
    store: options.store,
    authToken: options.authToken,
    registerStreamAborter: (abortFn) => {
      activeStreamAborters.add(abortFn);
      return () => activeStreamAborters.delete(abortFn);
    },
  };

  registry.registerUnary("Health", () => ({
    status: "SERVING",
    hostVersion: HOST_VERSION,
    protocolVersion: PROTOCOL_VERSION,
  }));

  registry.registerUnary("Handshake", (request) => {
    const protocolVersion = readNumberField(request, "protocolVersion", 0);
    if (protocolVersion !== PROTOCOL_VERSION) {
      throw new FailedPreconditionError("unsupported protocol version");
    }
    const principal = readStringField(request, "principal");
    if (principal !== "electron-main") {
      throw new PermissionDeniedError("unsupported client principal");
    }
    return {
      protocolVersion: PROTOCOL_VERSION,
      hostVersion: HOST_VERSION,
      serverPrincipal: SERVER_PRINCIPAL,
      capabilities: registry.listCapabilities(),
    };
  });

  registry.registerUnary("CreateSession", (request) =>
    createSession(options.store, {
      projectRoot: readStringField(request, "projectRoot"),
      title: readStringField(request, "title"),
      idempotencyKey: readStringField(request, "idempotencyKey"),
      isolated: readBooleanField(request, "isolated", false),
      configurationJson: readStringField(request, "configurationJson"),
    }),
  );

  registry.registerUnary("GetSession", (request) => {
    const rawWindow = isPlainObject(request) && isPlainObject(request.window) ? request.window : null;
    const windowInput = rawWindow
      ? {
          messageBefore: readOptionalNumberField(rawWindow, "messageBefore"),
          messageAround: readStringField(rawWindow, "messageAround"),
          messageLimit: readOptionalNumberField(rawWindow, "messageLimit"),
          contentLimit: readOptionalNumberField(rawWindow, "contentLimit"),
        }
      : null;
    return getSession(options.store, {
      sessionId: readStringField(request, "sessionId"),
      metadataOnly: readBooleanField(request, "metadataOnly", false),
      runtimeHistoryTurnId: readStringField(request, "runtimeHistoryTurnId"),
      runtimeHistoryUserMessageId: readStringField(request, "runtimeHistoryUserMessageId"),
      window: windowInput,
    });
  });

  registry.registerUnary("ListSessions", (request) => {
    const sessions = listSessions(options.store, {
      includeArchived: readOptionalBooleanField(request, "includeArchived") ?? true,
      includeDeleted: readOptionalBooleanField(request, "includeDeleted") ?? false,
      projectRoot: readStringField(request, "projectRoot"),
    });
    return { sessions };
  });

  registry.registerUnary("RenameSession", (request) =>
    renameSession(options.store, {
      sessionId: readStringField(request, "sessionId"),
      title: readStringField(request, "title"),
      idempotencyKey: readStringField(request, "idempotencyKey"),
    }),
  );

  registry.registerUnary("GetSnapshot", (request) =>
    getSnapshot(options.store, {
      sessionId: readStringField(request, "sessionId"),
      lastSeenRevision: readNumberField(request, "lastSeenRevision", 0),
      snapshotRevision: readNumberField(request, "snapshotRevision", 0),
    }),
  );

  registry.registerServerStream("SubscribeEvents", subscribeEventsHandler);

  registry.registerUnary("ExecuteDesktopRpc", (request) => {
    const method = readStringField(request, "method").trim();
    if (!method || method.length > MAX_DESKTOP_METHOD_LENGTH) {
      throw new InvalidArgumentError("desktop RPC method must contain 1 to 128 characters");
    }
    const rawParams = readStringField(request, "paramsJson").trim() || "{}";
    const parsed = parseStrictJson(rawParams);
    if (!isPlainObject(parsed)) {
      throw new InvalidArgumentError("desktop RPC params must be a JSON object");
    }
    const outcome = registry.dispatchDesktopMethod(method, parsed, context);
    if (isPromiseLike(outcome)) {
      return Promise.resolve(outcome).then((resolved) => ({
        resultJson: canonicalJsonStringify(resolved),
      }));
    }
    return {
      resultJson: canonicalJsonStringify(outcome),
    };
  });

  for (const registerModule of [
    ...DEFAULT_HOST_CONTROL_MODULES,
    ...(options.modules ?? []),
  ]) {
    registerModule(registry, context);
  }

  server.addService(service, registry.buildServiceImplementation(service, options.authToken));

  await new Promise<void>((resolveBind, rejectBind) => {
    server.bindAsync(
      `unix://${options.socketPath}`,
      grpc.ServerCredentials.createInsecure(),
      (error) => {
        if (error) {
          rejectBind(error);
          return;
        }
        resolveBind();
      },
    );
  });

  return {
    async stop(): Promise<void> {
      for (const abortStream of [...activeStreamAborters]) {
        abortStream();
      }
      await new Promise<void>((resolveStop) => {
        const forceTimer = setTimeout(() => {
          server.forceShutdown();
          resolveStop();
        }, 1_000);
        server.tryShutdown(() => {
          clearTimeout(forceTimer);
          resolveStop();
        });
      });
    },
  };
}
