import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import {
  HOST_CONTROL_DESCRIPTOR_JSON,
  HOST_CONTROL_SERVICE_NAME,
} from "@loom/host-protocol/descriptor";
import { DEFAULT_HOST_CONTROL_MODULES } from "./default-modules.js";
import {
  FailedPreconditionError,
  InvalidArgumentError,
  PermissionDeniedError,
  ResourceExhaustedError,
  toGrpcServiceError,
} from "./errors.js";
import { DEFAULT_SUBSCRIBER_QUEUE_CAPACITY } from "./event-ring.js";
import { parseStrictJson } from "./json.js";
import {
  isPlainRecord,
  readBooleanField,
  readNumberField,
  readOptionalBooleanField,
  readOptionalNumberField,
  readStringField,
} from "./rpc-fields.js";
import {
  HostControlRegistry,
  isPromiseLike,
  writeStreamChunkWithTimeout,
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
const EVENT_STREAM_BATCH = 128;
const EVENT_WRITE_TIMEOUT_MS = 1_000;
const MAX_DESKTOP_METHOD_LENGTH = 128;
export const DEFAULT_MAX_SUBSCRIPTIONS = 256;
export const DEFAULT_MAX_SESSION_SUBSCRIPTIONS = 64;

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
  protoPath?: string;
  store: NodeHostStore;
  modules?: HostControlModule[];
  maxSubscriptions?: number;
  maxSessionSubscriptions?: number;
};

export type RunningGrpcServer = {
  stop: () => Promise<void>;
};

let cachedHostControlService: grpc.ServiceDefinition | null = null;

function loadHostControlService(): grpc.ServiceDefinition {
  if (cachedHostControlService) return cachedHostControlService;
  const packageDefinition = protoLoader.fromJSON(
    HOST_CONTROL_DESCRIPTOR_JSON,
    {
      keepCase: false,
      longs: Number,
      enums: String,
      defaults: true,
      oneofs: true,
    },
  );
  const entry = packageDefinition[HOST_CONTROL_SERVICE_NAME];
  if (!entry || "format" in entry) {
    throw new Error(`Could not load ${HOST_CONTROL_SERVICE_NAME} from precompiled descriptor`);
  }
  cachedHostControlService = entry;
  return entry;
}

function readInitialRevision(request: unknown, metadata: grpc.Metadata): number {
  const requested = readOptionalNumberField(request, "afterRevision");
  if (requested !== undefined && requested > 0) return requested;
  const lastEventIdValues = metadata.get("last-event-id");
  if (lastEventIdValues.length > 0 && typeof lastEventIdValues[0] === "string") {
    const raw = lastEventIdValues[0].trim();
    if (/^\d+$/.test(raw)) {
      const parsed = Number(raw);
      if (Number.isSafeInteger(parsed)) return parsed;
    }
    throw new InvalidArgumentError("event revision is outside the available history");
  }
  return requested ?? 0;
}

function encodeControlPlaneJson(value: unknown): string {
  return value === undefined ? "null" : JSON.stringify(value);
}

/**
 * Create, bind, and start the authenticated `agent_host.v1.HostControl` Unix domain socket server.
 */
export async function createHostControlGrpcServer(
  options: HostControlServerOptions,
): Promise<RunningGrpcServer> {
  const service = loadHostControlService();
  const server = new grpc.Server({
    "grpc.max_receive_message_length": MAX_RECEIVE_MESSAGE_LENGTH,
  });

  const activeStreamAborters = new Set<() => void>();
  const maxSubscriptions = Math.max(
    1,
    Math.floor(options.maxSubscriptions ?? DEFAULT_MAX_SUBSCRIPTIONS),
  );
  const maxSessionSubscriptions = Math.max(
    1,
    Math.floor(options.maxSessionSubscriptions ?? DEFAULT_MAX_SESSION_SUBSCRIPTIONS),
  );
  let totalSubscriptions = 0;
  const sessionSubscriptionCounts = new Map<string, number>();

  const releaseSubscriptionSlot = (sessionId: string) => {
    totalSubscriptions = Math.max(0, totalSubscriptions - 1);
    const current = sessionSubscriptionCounts.get(sessionId) ?? 0;
    if (current <= 1) {
      sessionSubscriptionCounts.delete(sessionId);
    } else {
      sessionSubscriptionCounts.set(sessionId, current - 1);
    }
  };

  const subscribeEventsHandler = (
    call: grpc.ServerWritableStream<unknown, unknown>,
  ): void => {
    void (async () => {
      const sessionId = readStringField(call.request, "sessionId");
      let revision: number;
      let initialEvents: StoredHostEvent[];
      try {
        revision = readInitialRevision(call.request, call.metadata);
        initialEvents = options.store.readEventsAfter(sessionId, revision, (id) =>
          ensureActiveSession(options.store, id),
        );
      } catch (error) {
        call.emit("error", toGrpcServiceError(error));
        return;
      }

      const currentSessionCount = sessionSubscriptionCounts.get(sessionId) ?? 0;
      if (
        totalSubscriptions >= maxSubscriptions ||
        currentSessionCount >= maxSessionSubscriptions
      ) {
        call.emit(
          "error",
          toGrpcServiceError(
            new ResourceExhaustedError(
              "too many concurrent event subscriptions; retry after closing an existing stream",
            ),
          ),
        );
        return;
      }
      totalSubscriptions += 1;
      sessionSubscriptionCounts.set(sessionId, currentSessionCount + 1);

      // Register synchronously right after readEventsAfter so no commit can slip between catch-up and push.
      const subscription = options.store.openEventSubscription(sessionId, {
        maxQueueSize: DEFAULT_SUBSCRIBER_QUEUE_CAPACITY,
      });

      let closed = false;
      const writeAborters = new Set<() => void>();
      const abortStream = () => {
        if (closed) return;
        closed = true;
        for (const cancelWrite of [...writeAborters]) {
          cancelWrite();
        }
        subscription.close();
      };
      const registerWriteAbort = (abortFn: () => void) => {
        writeAborters.add(abortFn);
        return () => writeAborters.delete(abortFn);
      };
      activeStreamAborters.add(abortStream);
      call.once("cancelled", abortStream);
      call.once("close", abortStream);
      call.once("error", abortStream);

      const writeEvent = async (event: StoredHostEvent): Promise<void> => {
        if (event.revision <= revision || closed || call.cancelled) return;
        await writeStreamChunkWithTimeout(
          call,
          event,
          EVENT_WRITE_TIMEOUT_MS,
          registerWriteAbort,
          "subscription write timed out; recover with GetSnapshot pagination",
          "event stream cancelled",
        );
        revision = event.revision;
      };

      try {
        const initialMeta = new grpc.Metadata();
        initialMeta.add("subscription-admitted", "1");
        call.sendMetadata(initialMeta);

        let catchup = initialEvents;
        while (!closed && !call.cancelled && catchup.length > 0) {
          for (const event of catchup) {
            await writeEvent(event);
            if (closed || call.cancelled) break;
          }
          if (closed || call.cancelled || catchup.length < EVENT_STREAM_BATCH) break;
          catchup = options.store.readEventsAfter(sessionId, revision, (id) =>
            ensureActiveSession(options.store, id),
          );
        }

        while (!closed && !call.cancelled) {
          if (subscription.isOverflowed()) {
            for (const event of subscription.drainCritical()) {
              await writeEvent(event);
              if (closed || call.cancelled) break;
            }
            if (!closed && !call.cancelled) {
              throw new ResourceExhaustedError(
                "subscription fell behind; recover with GetSnapshot pagination",
              );
            }
            break;
          }

          const pushed = subscription.drain();
          if (pushed.length > 0) {
            for (const event of pushed) {
              await writeEvent(event);
              if (closed || call.cancelled) break;
            }
            continue;
          }

          const available = await subscription.waitForEvent();
          if (!available || closed || call.cancelled) break;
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
        call.off("cancelled", abortStream);
        call.off("close", abortStream);
        call.off("error", abortStream);
        subscription.close();
        releaseSubscriptionSlot(sessionId);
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
    const rawWindow = isPlainRecord(request) && isPlainRecord(request.window) ? request.window : null;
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

  registry.registerUnary("ExecuteTool", (request, rpc) => {
    const toolName = readStringField(request, "toolName").trim();
    if (!toolName) throw new InvalidArgumentError("workspace tool name must be non-empty");
    return registry.dispatchTool(toolName, request, context, rpc);
  });

  registry.registerUnary("ExecuteDesktopRpc", (request) => {
    const method = readStringField(request, "method").trim();
    if (!method || method.length > MAX_DESKTOP_METHOD_LENGTH) {
      throw new InvalidArgumentError("desktop RPC method must contain 1 to 128 characters");
    }
    const rawParams = readStringField(request, "paramsJson").trim() || "{}";
    const parsed = parseStrictJson(rawParams);
    if (!isPlainRecord(parsed)) {
      throw new InvalidArgumentError("desktop RPC params must be a JSON object");
    }
    const outcome = registry.dispatchDesktopMethod(method, parsed, context);
    if (isPromiseLike(outcome)) {
      return Promise.resolve(outcome).then((resolved) => ({
        resultJson: encodeControlPlaneJson(resolved),
      }));
    }
    return {
      resultJson: encodeControlPlaneJson(outcome),
    };
  });

  for (const registerModule of [
    ...DEFAULT_HOST_CONTROL_MODULES,
    ...(options.modules ?? []),
  ]) {
    registerModule(registry, context);
  }

  server.addService(
    service,
    registry.buildServiceImplementation(service, options.authToken, (abortFn) => {
      activeStreamAborters.add(abortFn);
      return () => activeStreamAborters.delete(abortFn);
    }),
  );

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
