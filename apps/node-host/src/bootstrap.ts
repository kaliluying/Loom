import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { startNodeHostServer, UnsafeHostProfileError } from "./runtime.js";
import {
  applyNodeHostNetworkProxy,
  type NodeHostNetworkProxyConfig,
} from "./network-proxy.js";

const PROTO_RELATIVE_PATH = join("agent_host", "v1", "host.proto");
const MODULE_DIR =
  typeof import.meta.url === "string" ? dirname(fileURLToPath(import.meta.url)) : __dirname;

type ParentPortLike = {
  on: (event: "message", listener: (event: { data?: unknown }) => void) => void;
  off: (event: "message", listener: (event: { data?: unknown }) => void) => void;
  postMessage: (message: unknown) => void;
};

function readParentPort(): ParentPortLike | null {
  const candidate: unknown = Reflect.get(process, "parentPort");
  if (!candidate || typeof candidate !== "object") return null;
  const on = Reflect.get(candidate, "on");
  const off = Reflect.get(candidate, "off");
  const postMessage = Reflect.get(candidate, "postMessage");
  if (typeof on !== "function" || typeof off !== "function" || typeof postMessage !== "function") {
    return null;
  }
  return {
    on: (event, listener) => {
      Reflect.apply(on, candidate, [event, listener]);
    },
    off: (event, listener) => {
      Reflect.apply(off, candidate, [event, listener]);
    },
    postMessage: (message) => {
      Reflect.apply(postMessage, candidate, [message]);
    },
  };
}

function parseCliArgs(argv: string[]): { socketPath: string; dbPath: string; protoPath: string } {
  let socketPath = "";
  let dbPath = "";
  let protoPath = "";

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--socket") {
      socketPath = argv[index + 1] ?? "";
      index += 1;
    } else if (arg?.startsWith("--socket=")) {
      socketPath = arg.slice("--socket=".length);
    } else if (arg === "--db") {
      dbPath = argv[index + 1] ?? "";
      index += 1;
    } else if (arg?.startsWith("--db=")) {
      dbPath = arg.slice("--db=".length);
    } else if (arg === "--proto") {
      protoPath = argv[index + 1] ?? "";
      index += 1;
    } else if (arg?.startsWith("--proto=")) {
      protoPath = arg.slice("--proto=".length);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (!socketPath || !dbPath) {
    throw new Error("Node Host CLI requires both --socket and --db");
  }

  return {
    socketPath,
    dbPath,
    protoPath: resolveProtoPath(protoPath || undefined),
  };
}

function resolveProtoPath(explicit?: string): string {
  const resourcesPath = Reflect.get(process, "resourcesPath");
  const candidates = [
    explicit,
    process.env.LOOM_HOST_PROTO,
    typeof resourcesPath === "string"
      ? join(resourcesPath, "host-protocol", PROTO_RELATIVE_PATH)
      : undefined,
    resolve(MODULE_DIR, "../../../packages/host-protocol/proto", PROTO_RELATIVE_PATH),
    resolve(MODULE_DIR, "../../../../packages/host-protocol/proto", PROTO_RELATIVE_PATH),
    resolve(process.cwd(), "packages/host-protocol/proto", PROTO_RELATIVE_PATH),
  ];
  const resolved = candidates.find(
    (candidate): candidate is string => typeof candidate === "string" && existsSync(candidate),
  );
  if (!resolved) {
    throw new Error(`Node Host protobuf contract not found: ${PROTO_RELATIVE_PATH}`);
  }
  return resolved;
}

type BootstrapConfig = {
  authToken: string;
  networkProxy?: NodeHostNetworkProxyConfig;
};

function readBootstrapTokenFromParentPort(parentPort: ParentPortLike): Promise<BootstrapConfig> {
  return new Promise<BootstrapConfig>((resolveToken, rejectToken) => {
    const timeout = setTimeout(() => {
      parentPort.off("message", onMessage);
      rejectToken(new Error("Timed out waiting for bootstrap token from Electron parentPort"));
    }, 5_000);

    const onMessage = (event: { data?: unknown }) => {
      const payload = event.data;
      if (!payload || typeof payload !== "object") return;
      const msgType = Reflect.get(payload, "type");
      if (msgType !== "bootstrap") return;
      const authToken = Reflect.get(payload, "authToken");
      clearTimeout(timeout);
      parentPort.off("message", onMessage);
      if (typeof authToken !== "string") {
        rejectToken(new Error("Bootstrap message missing authToken"));
        return;
      }
      const networkProxy = Reflect.get(payload, "networkProxy");
      const systemProxyRelayUrl = Reflect.get(payload, "systemProxyRelayUrl");
      resolveToken({
        authToken,
        ...(networkProxy && typeof networkProxy === "object"
          ? {
              networkProxy: {
                settings: networkProxy as NodeHostNetworkProxyConfig["settings"],
                ...(typeof systemProxyRelayUrl === "string" ? { systemProxyRelayUrl } : {}),
              },
            }
          : {}),
      });
    };

    parentPort.on("message", onMessage);
  });
}

function readBootstrapTokenFromStdin(): Promise<string> {
  return new Promise<string>((resolveToken, rejectToken) => {
    let buffer = "";
    let settled = false;
    const cleanup = () => {
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
    };
    const finish = (token: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveToken(token);
    };
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString();
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex >= 0) {
        finish(buffer.slice(0, newlineIndex).trim());
      } else if (buffer.length > 256) {
        settled = true;
        cleanup();
        rejectToken(new Error("Host bootstrap requires a 256-bit token"));
      }
    };
    const onEnd = () => {
      finish(buffer.trim());
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectToken(error);
    };
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    process.stdin.once("error", onError);
    process.stdin.resume();
  });
}

/**
 * Bootstrap runner invoked by both Electron's standalone `utilityProcess` entry and `dist/cli.js`.
 * Kept side-effect-free on import so bundlers inlining into an entrypoint never invoke it twice.
 */
export async function runNodeHostCli(argv: string[]): Promise<void> {
  const { socketPath, dbPath, protoPath } = parseCliArgs(argv);
  const parentPort = readParentPort();
  const bootstrap = parentPort
    ? await readBootstrapTokenFromParentPort(parentPort)
    : { authToken: await readBootstrapTokenFromStdin() };

  if (bootstrap.networkProxy) {
    applyNodeHostNetworkProxy(bootstrap.networkProxy);
  }

  let host: Awaited<ReturnType<typeof startNodeHostServer>>;
  try {
    host = await startNodeHostServer({
      socketPath,
      dbPath,
      authToken: bootstrap.authToken,
      protoPath,
    });
  } catch (error) {
    if (error instanceof UnsafeHostProfileError) {
      parentPort?.postMessage({ type: "startup-error", code: "unsafe-profile" });
    }
    throw error;
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    parentPort?.off("message", onParentMessage);
    let exitCode = 0;
    try {
      await host.stop();
    } catch (error) {
      exitCode = 1;
      const detail = error instanceof Error ? error.stack ?? error.message : String(error);
      process.stderr.write(`Node Host shutdown error: ${detail}\n`);
    } finally {
      process.exit(exitCode);
    }
  };
  const onSignal = () => {
    void shutdown();
  };
  const onParentMessage = (event: { data?: unknown }) => {
    const payload = event.data;
    if (payload && typeof payload === "object" && Reflect.get(payload, "type") === "shutdown") {
      void shutdown();
    }
  };

  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  parentPort?.on("message", onParentMessage);

  parentPort?.postMessage({ type: "ready" });
  process.stdout.write("READY\n");
}
