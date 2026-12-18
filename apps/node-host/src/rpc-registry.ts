import { timingSafeEqual } from "node:crypto";
import type * as grpc from "@grpc/grpc-js";
import {
  ResourceExhaustedError,
  UnauthenticatedError,
  UnimplementedError,
  toGrpcServiceError,
} from "./errors.js";
import type { NodeHostStore } from "./store.js";

export type DesktopRpcContext = {
  store: NodeHostStore;
  authToken: string;
  registerStreamAborter: (abortFn: () => void) => () => void;
};

export type UnaryRpcContext = { signal: AbortSignal };
export type UnaryRpcHandler = (request: unknown, context?: UnaryRpcContext) => unknown | Promise<unknown>;
export type ServerStreamRpcHandler = (call: grpc.ServerWritableStream<unknown, unknown>) => void;
export type DesktopRpcHandler = (
  params: Record<string, unknown>,
  context: DesktopRpcContext,
) => unknown | Promise<unknown>;
export type ToolRpcHandler = (request: unknown, context: DesktopRpcContext, rpc?: UnaryRpcContext) => unknown | Promise<unknown>;
export type HostControlModule = (
  registry: HostControlRegistry,
  context: DesktopRpcContext,
) => void;

/** Validate the per-launch 256-bit `x-pi-host-token` metadata header in constant time. */
export function authorizeMetadata(metadata: grpc.Metadata, expectedToken: string): void {
  const values = metadata.get("x-pi-host-token");
  if (values.length !== 1) {
    throw new UnauthenticatedError("trusted Host client required");
  }
  const candidate = values[0];
  if (typeof candidate !== "string") {
    throw new UnauthenticatedError("trusted Host client required");
  }
  const actualBuf = Buffer.from(candidate, "utf8");
  const expectedBuf = Buffer.from(expectedToken, "utf8");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new UnauthenticatedError("trusted Host client required");
  }
}

/** Return whether a handler result is promise-like and should be awaited cleanly. */
export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    "then" in value &&
    typeof value.then === "function"
  );
}

function wrapUnaryMethod(
  authToken: string,
  handler: UnaryRpcHandler,
  registerAborter: (abortFn: () => void) => () => void = () => () => {},
): grpc.UntypedHandleCall {
  return (
    call: grpc.ServerUnaryCall<unknown, unknown>,
    callback: grpc.sendUnaryData<unknown>,
  ): void => {
    let unregisterAborter = () => {};
    let controller: AbortController | null = null;
    const abort = () => controller?.abort();
    const cleanup = () => {
      unregisterAborter();
      if (controller) {
        call.off("cancelled", abort);
        call.off("close", abort);
      }
    };
    try {
      authorizeMetadata(call.metadata, authToken);
      controller = new AbortController();
      unregisterAborter = registerAborter(abort);
      call.once("cancelled", abort);
      call.once("close", abort);
      const outcome = handler(call.request, { signal: controller.signal });
      if (isPromiseLike(outcome)) {
        Promise.resolve(outcome).then(
          (resolved) => {
            cleanup();
            if (!controller?.signal.aborted) callback(null, resolved);
          },
          (error) => {
            cleanup();
            if (!controller?.signal.aborted) callback(toGrpcServiceError(error));
          },
        );
        return;
      }
      cleanup();
      callback(null, outcome);
    } catch (error) {
      cleanup();
      callback(toGrpcServiceError(error));
    }
  };
}

function wrapServerStreamMethod(
  authToken: string,
  handler: ServerStreamRpcHandler,
): grpc.UntypedHandleCall {
  return (call: grpc.ServerWritableStream<unknown, unknown>): void => {
    try {
      authorizeMetadata(call.metadata, authToken);
      const outcome: unknown = handler(call);
      if (isPromiseLike(outcome)) {
        Promise.resolve(outcome).catch((error) => {
          if (!call.cancelled && !call.destroyed) {
            call.emit("error", toGrpcServiceError(error));
          }
        });
      }
    } catch (error) {
      if (!call.cancelled && !call.destroyed) {
        call.emit("error", toGrpcServiceError(error));
      }
    }
  };
}

function createUnimplementedHandler(
  rpcName: string,
  methodDef: grpc.MethodDefinition<unknown, unknown>,
  authToken: string,
): grpc.UntypedHandleCall {
  if (methodDef.responseStream && !methodDef.requestStream) {
    return wrapServerStreamMethod(authToken, (call) => {
      call.emit(
        "error",
        toGrpcServiceError(new UnimplementedError(`RPC is not yet implemented in Node Host: ${rpcName}`)),
      );
    });
  }
  if (methodDef.requestStream && methodDef.responseStream) {
    return (call: grpc.ServerDuplexStream<unknown, unknown>): void => {
      try {
        authorizeMetadata(call.metadata, authToken);
        call.emit(
          "error",
          toGrpcServiceError(
            new UnimplementedError(`RPC is not yet implemented in Node Host: ${rpcName}`),
          ),
        );
      } catch (error) {
        call.emit("error", toGrpcServiceError(error));
      }
    };
  }
  if (methodDef.requestStream) {
    return (
      call: grpc.ServerReadableStream<unknown, unknown>,
      callback: grpc.sendUnaryData<unknown>,
    ): void => {
      try {
        authorizeMetadata(call.metadata, authToken);
        callback(
          toGrpcServiceError(
            new UnimplementedError(`RPC is not yet implemented in Node Host: ${rpcName}`),
          ),
        );
      } catch (error) {
        callback(toGrpcServiceError(error));
      }
    };
  }
  return wrapUnaryMethod(authToken, () => {
    throw new UnimplementedError(`RPC is not yet implemented in Node Host: ${rpcName}`);
  });
}

/** Write one message to a gRPC server stream with backpressure drain timeout and abort cleanup. */
export async function writeStreamChunkWithTimeout<T>(
  call: grpc.ServerWritableStream<unknown, T>,
  payload: T,
  timeoutMs: number,
  registerAbort: (abortFn: () => void) => () => void,
  timeoutMessage: string,
  cancelMessage = "stream cancelled",
): Promise<void> {
  await new Promise<void>((resolveWrite, rejectWrite) => {
    if (call.cancelled || call.destroyed) {
      rejectWrite(new Error(cancelMessage));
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
    const onCancelled = () => settle(new Error(cancelMessage));
    const onDrain = () => settle();
    const timer = setTimeout(() => settle(new ResourceExhaustedError(timeoutMessage)), timeoutMs);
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

    if (call.write(payload)) {
      settle();
      return;
    }
    if (!settled) call.once("drain", onDrain);
  });
}

function normalizeRpcName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("RPC name must be non-empty");
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/**
 * Modular registry allowing domain modules to register typed `HostControl` gRPC RPCs and
 * `ExecuteDesktopRpc` method handlers without colliding on a monolithic dispatch switch.
 */
export class HostControlRegistry {
  private readonly unaryHandlers = new Map<string, UnaryRpcHandler>();
  private readonly serverStreamHandlers = new Map<string, ServerStreamRpcHandler>();
  private readonly desktopHandlers = new Map<string, DesktopRpcHandler>();
  private readonly toolHandlers = new Map<string, ToolRpcHandler>();
  private readonly capabilities = new Set<string>();

  /** Register a typed unary RPC handler on `HostControl`. */
  registerUnary(rpcName: string, handler: UnaryRpcHandler): void {
    const normalized = normalizeRpcName(rpcName);
    if (this.unaryHandlers.has(normalized) || this.serverStreamHandlers.has(normalized)) {
      throw new Error(`Duplicate HostControl RPC registration: ${normalized}`);
    }
    this.unaryHandlers.set(normalized, handler);
  }

  /** Register a typed server-streaming RPC handler on `HostControl`. */
  registerServerStream(rpcName: string, handler: ServerStreamRpcHandler): void {
    const normalized = normalizeRpcName(rpcName);
    if (this.unaryHandlers.has(normalized) || this.serverStreamHandlers.has(normalized)) {
      throw new Error(`Duplicate HostControl RPC registration: ${normalized}`);
    }
    this.serverStreamHandlers.set(normalized, handler);
  }

  /** Register an `ExecuteDesktopRpc` compatibility method handler. */
  registerDesktopMethod(method: string, handler: DesktopRpcHandler): void {
    const normalized = method.trim();
    if (!normalized) {
      throw new Error("Desktop RPC method name must be non-empty");
    }
    if (this.desktopHandlers.has(normalized)) {
      throw new Error(`Duplicate ExecuteDesktopRpc method registration: ${normalized}`);
    }
    this.desktopHandlers.set(normalized, handler);
  }

  registerTool(toolName: string, handler: ToolRpcHandler): void {
    const normalized = toolName.trim();
    if (!normalized || this.toolHandlers.has(normalized)) throw new Error("Invalid or duplicate HostControl tool: " + normalized);
    this.toolHandlers.set(normalized, handler);
  }

  dispatchTool(toolName: string, request: unknown, context: DesktopRpcContext, rpc?: UnaryRpcContext): unknown | Promise<unknown> {
    const normalized = toolName.trim();
    const handler = this.toolHandlers.get(normalized);
    if (!handler) throw new UnimplementedError("workspace tool is not implemented: " + normalized);
    return handler(request, context, rpc);
  }

  /** Declare an advertised capability surfaced during `Handshake`. */
  registerCapability(capability: string): void {
    const normalized = capability.trim();
    if (!normalized) {
      throw new Error("Capability name must be non-empty");
    }
    this.capabilities.add(normalized);
  }

  /** List all advertised capabilities declared across registered modules. */
  listCapabilities(): string[] {
    return [...this.capabilities];
  }

  /** Return whether an `ExecuteDesktopRpc` method handler is registered. */
  hasDesktopMethod(method: string): boolean {
    return this.desktopHandlers.has(method.trim());
  }

  /** List all registered `ExecuteDesktopRpc` method names in sorted order. */
  listDesktopMethods(): string[] {
    return [...this.desktopHandlers.keys()].sort();
  }

  /** Dispatch a registered `ExecuteDesktopRpc` method, or throw `UnimplementedError`. */
  dispatchDesktopMethod(
    method: string,
    params: Record<string, unknown>,
    context: DesktopRpcContext,
  ): unknown | Promise<unknown> {
    const normalized = method.trim();
    const handler = this.desktopHandlers.get(normalized);
    if (!handler) {
      throw new UnimplementedError(`desktop RPC is not implemented: ${normalized}`);
    }
    return handler(params, context);
  }

  /** Build the gRPC service implementation, validating all registered RPCs match the proto contract. */
  buildServiceImplementation(
    service: grpc.ServiceDefinition,
    authToken: string,
    registerAborter: (abortFn: () => void) => () => void = () => () => {},
  ): grpc.UntypedServiceImplementation {
    const implementation: grpc.UntypedServiceImplementation = {};
    const matchedUnary = new Set<string>();
    const matchedStreams = new Set<string>();

    for (const [key, methodDef] of Object.entries(service)) {
      const normalized = normalizeRpcName(key);
      if (methodDef.responseStream && !methodDef.requestStream) {
        const streamHandler = this.serverStreamHandlers.get(normalized);
        if (streamHandler) {
          matchedStreams.add(normalized);
          implementation[key] = wrapServerStreamMethod(authToken, streamHandler);
          continue;
        }
      } else if (!methodDef.requestStream && !methodDef.responseStream) {
        const unaryHandler = this.unaryHandlers.get(normalized);
        if (unaryHandler) {
          matchedUnary.add(normalized);
          implementation[key] = wrapUnaryMethod(authToken, unaryHandler, registerAborter);
          continue;
        }
      }
      implementation[key] = createUnimplementedHandler(normalized, methodDef, authToken);
    }

    for (const rpcName of this.unaryHandlers.keys()) {
      if (!matchedUnary.has(rpcName)) {
        throw new Error(`Unknown or mismatched unary HostControl RPC registration: ${rpcName}`);
      }
    }
    for (const rpcName of this.serverStreamHandlers.keys()) {
      if (!matchedStreams.has(rpcName)) {
        throw new Error(`Unknown or mismatched server-stream HostControl RPC registration: ${rpcName}`);
      }
    }

    return implementation;
  }
}
