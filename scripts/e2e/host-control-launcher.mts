import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PythonHostClient } from "../../apps/desktop/electron/main/python-host-client.ts";

export const HOST_LAUNCHER_ENV = "LOOM_HOST_LAUNCHER";

export type HostLaunchOptions = {
  root: string;
  socketPath?: string;
  dbPath?: string;
  extraEnv?: Record<string, string>;
  entrypoint?: string[];
  authToken?: string;
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
};

export type HostExitResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
};

export type RunningHost = {
  launcher: string;
  client: PythonHostClient;
  options: {
    socketPath: string;
    authToken: string;
    protoPath: string;
  };
  pid: number | undefined;
  readyDurationMs: number;
  stop: () => Promise<HostExitResult>;
};

export type HostLauncher = {
  readonly name: string;
  start(options: HostLaunchOptions): Promise<RunningHost>;
};

export type PythonHostLauncherConfig = {
  pythonBin?: string;
  pythonHostDir?: string;
  protoPath?: string;
};

const MODULE_DIR = typeof import.meta.url === "string" ? dirname(fileURLToPath(import.meta.url)) : __dirname;

function findRepoRoot(): string {
  const candidates = [
    process.env.LOOM_REPO_ROOT,
    process.cwd(),
    resolve(MODULE_DIR, "../.."),
    resolve(MODULE_DIR, "../../.."),
    resolve(MODULE_DIR, "../../../.."),
  ];
  for (const candidate of candidates) {
    if (
      candidate &&
      existsSync(join(candidate, "packages/host-protocol/proto/agent_host/v1/host.proto"))
    ) {
      return candidate;
    }
  }
  return resolve(process.cwd());
}

function resolveExistingPath(candidates: ReadonlyArray<string | undefined>, label: string): string {
  const match = candidates.find((candidate): candidate is string => Boolean(candidate && existsSync(candidate)));
  if (!match) {
    throw new Error(`Unable to resolve ${label} (checked: ${candidates.filter(Boolean).join(", ")})`);
  }
  return match;
}

/** Parse `--launcher <name>` or `--launcher=<name>` from CLI arguments. */
export function parseLauncherArg(argv: readonly string[]): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--launcher") {
      return argv[index + 1];
    }
    if (arg?.startsWith("--launcher=")) {
      return arg.slice("--launcher=".length);
    }
  }
  return undefined;
}

/** Resolve the launcher name from an explicit override or `LOOM_HOST_LAUNCHER`, defaulting to `python`. */
export function resolveHostLauncherName(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate = (explicit ?? env[HOST_LAUNCHER_ENV] ?? "python").trim();
  return candidate || "python";
}

/** Create the parameterized launcher for the Python Local Host over Unix domain socket gRPC. */
export function createPythonHostLauncher(config: PythonHostLauncherConfig = {}): HostLauncher {
  const repoRoot = findRepoRoot();
  const pythonHostDir = resolveExistingPath(
    [
      config.pythonHostDir,
      process.env.LOOM_PYTHON_HOST_ROOT,
      join(repoRoot, "apps/python-host"),
    ],
    "Python Host directory",
  );
  const pythonBin = resolveExistingPath(
    [
      config.pythonBin,
      process.env.LOOM_PYTHON_HOST_BIN,
      join(pythonHostDir, ".venv/bin/python"),
      join(pythonHostDir, ".venv/bin/python3"),
    ],
    "Python Host executable",
  );
  const protoPath = resolveExistingPath(
    [
      config.protoPath,
      process.env.LOOM_HOST_PROTO,
      join(repoRoot, "packages/host-protocol/proto/agent_host/v1/host.proto"),
    ],
    "HostControl protobuf schema",
  );

  return {
    name: "python",
    async start(launchOptions: HostLaunchOptions): Promise<RunningHost> {
      const authToken = launchOptions.authToken ?? randomBytes(32).toString("hex");
      const socketPath = launchOptions.socketPath ?? join(launchOptions.root, "host.sock");
      const dbPath = launchOptions.dbPath ?? join(launchOptions.root, "host.sqlite");
      const entrypoint = launchOptions.entrypoint ?? ["-m", "pi_host.server"];
      const startedAt = performance.now();

      const child = spawn(
        pythonBin,
        [...entrypoint, "--socket", socketPath, "--db", dbPath],
        {
          cwd: pythonHostDir,
          stdio: ["pipe", "ignore", "pipe"],
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            LANG: "en_US.UTF-8",
            ...launchOptions.extraEnv,
          },
        },
      );

      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-8_000);
      });
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") stderr += error.message;
      });

      const closed = new Promise<HostExitResult>((resolveExit) => {
        child.once("error", (error) => resolveExit({ code: null, signal: null, error }));
        child.once("close", (code, signal) => resolveExit({ code, signal }));
      });

      child.stdin.end(`${authToken}\n`);

      const clientOptions = {
        socketPath,
        authToken,
        protoPath,
        ...(launchOptions.connectTimeoutMs !== undefined
          ? { connectTimeoutMs: launchOptions.connectTimeoutMs }
          : {}),
        ...(launchOptions.callTimeoutMs !== undefined
          ? { callTimeoutMs: launchOptions.callTimeoutMs }
          : {}),
      };
      const client = new PythonHostClient(clientOptions);

      const stop = async (): Promise<HostExitResult> => {
        client.close();
        const force = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
        }, 3_000);
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
        }
        try {
          return await closed;
        } finally {
          clearTimeout(force);
        }
      };

      try {
        await Promise.race([
          client.connect(),
          closed.then(({ error, code, signal }) => {
            throw new Error(
              `Python Host exited during startup (code=${code}, signal=${signal}): ${error?.message ?? stderr}`,
            );
          }),
        ]);
        const readyDurationMs = performance.now() - startedAt;
        return {
          launcher: "python",
          client,
          options: { socketPath, authToken, protoPath },
          pid: child.pid,
          readyDurationMs,
          stop,
        };
      } catch (error) {
        await stop();
        throw error;
      }
    },
  };
}

/** Resolve a registered HostLauncher or fail clearly with the available choices. */
export function resolveHostLauncher(
  name?: string,
  options: {
    registry?: ReadonlyMap<string, HostLauncher>;
    pythonConfig?: PythonHostLauncherConfig;
    env?: NodeJS.ProcessEnv;
  } = {},
): HostLauncher {
  const resolvedName = resolveHostLauncherName(name, options.env);
  if (options.registry) {
    const match = options.registry.get(resolvedName);
    if (match) return match;
    const available = [...options.registry.keys()].sort().join(", ") || "(none)";
    throw new Error(`Unknown Host launcher "${resolvedName}". Available launchers: ${available}`);
  }
  if (resolvedName === "python") {
    return createPythonHostLauncher(options.pythonConfig);
  }
  throw new Error(`Unknown Host launcher "${resolvedName}". Available launchers: python`);
}
