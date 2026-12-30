import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  acquireFileLock,
  assertPrivateDirectory,
  assertSupportedPlatform,
  lockDownBoundSocket,
  prepareUnixSocketEndpoint,
  unlinkOwnedSocket,
  UnsafeHostStateError,
  type HeldFileLock,
} from "./locks.js";
import { createHostControlGrpcServer, type RunningGrpcServer } from "./grpc-server.js";
import type { HostControlModule } from "./rpc-registry.js";
import { NodeHostStore } from "./store.js";

const BOOTSTRAP_TOKEN_PATTERN = /^[0-9a-f]{64}$/;

export type NodeHostServerOptions = {
  socketPath: string;
  dbPath: string;
  authToken: string;
  protoPath?: string;
  modules?: HostControlModule[];
};

export type RunningNodeHost = {
  socketPath: string;
  dbPath: string;
  stop: () => Promise<void>;
};

export class UnsafeHostProfileError extends Error {
  constructor() {
    super("Node Host requires owner-only state directories");
    this.name = "UnsafeHostProfileError";
  }
}

export function validateBootstrapToken(token: string): string {
  const trimmed = token.trim();
  if (!BOOTSTRAP_TOKEN_PATTERN.test(trimmed)) {
    throw new Error("Host bootstrap requires a 256-bit token");
  }
  return trimmed;
}

function resolveCanonicalDbPath(rawDbPath: string): string {
  const lexical = resolve(rawDbPath);
  if (existsSync(lexical)) {
    return realpathSync(lexical);
  }
  const parent = dirname(lexical);
  if (existsSync(parent)) {
    return join(realpathSync(parent), basename(lexical));
  }
  return lexical;
}

/**
 * Start the standalone Node Host runtime: validate platform/dirs/locks/socket safety BEFORE opening
 * SQLite v21, start authenticated gRPC v1 over a `0600` Unix socket, and guarantee owned cleanup.
 */
export async function startNodeHostServer(
  options: NodeHostServerOptions,
): Promise<RunningNodeHost> {
  assertSupportedPlatform();
  const authToken = validateBootstrapToken(options.authToken);

  let socketLock: HeldFileLock | null = null;
  let dbLock: HeldFileLock | null = null;
  let store: NodeHostStore | null = null;
  let grpcServer: RunningGrpcServer | null = null;
  let socketInode: number | null = null;
  let stopPromise: Promise<void> | null = null;

  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      const errors: unknown[] = [];

      if (grpcServer) {
        try {
          await grpcServer.stop();
        } catch (error) {
          errors.push(error);
        }
        grpcServer = null;
      }

      if (store) {
        try {
          await store.closeAsync();
        } catch (error) {
          errors.push(error);
        }
        store = null;
      }

      try {
        unlinkOwnedSocket(options.socketPath, socketInode);
      } catch (error) {
        errors.push(error);
      }
      socketInode = null;

      if (dbLock) {
        try {
          await dbLock.release();
        } catch (error) {
          errors.push(error);
        }
        dbLock = null;
      }

      if (socketLock) {
        try {
          await socketLock.release();
        } catch (error) {
          errors.push(error);
        }
        socketLock = null;
      }

      if (errors.length > 0) {
        throw errors[0];
      }
    })();
    return stopPromise;
  };

  try {
    // Reject relative socket paths before creating any parent directory or lockfile.
    if (!options.socketPath.startsWith("/")) {
      throw new Error("Host socket path must be absolute");
    }
    assertPrivateDirectory(dirname(options.socketPath));
    socketLock = await acquireFileLock(`${options.socketPath}.lock`);

    const resolvedDbPath = resolveCanonicalDbPath(options.dbPath);
    assertPrivateDirectory(dirname(resolvedDbPath));
    dbLock = await acquireFileLock(`${resolvedDbPath}.lock`);

    await prepareUnixSocketEndpoint(options.socketPath);

    store = new NodeHostStore(resolvedDbPath);
    grpcServer = await createHostControlGrpcServer({
      socketPath: options.socketPath,
      authToken,
      protoPath: options.protoPath,
      store,
      modules: options.modules,
    });
    socketInode = lockDownBoundSocket(options.socketPath);

    return {
      socketPath: options.socketPath,
      dbPath: resolvedDbPath,
      stop,
    };
  } catch (error) {
    await stop();
    if (error instanceof UnsafeHostStateError) throw new UnsafeHostProfileError();
    throw error;
  }
}
