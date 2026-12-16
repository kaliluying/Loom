import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PythonHostClient } from "../../apps/desktop/electron/main/python-host-client.ts";

export const HOST_LAUNCHER_ENV = "LOOM_HOST_LAUNCHER";

export type HostLaunchOptions = {
  root: string;
  extraEnv?: Record<string, string>;
  entrypoint?: string[];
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

export type NodeHostLauncherConfig = {
  nodeBin?: string;
  entryPath?: string;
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

const READY_SIGNAL_TIMEOUT_MS = 1_500;
const READY_SIGNAL_PATTERN = /(?:^|\r?\n)READY\r?\n/;

type ReadySignalChild = {
  stdout: NodeJS.ReadableStream | null;
  once: (
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ) => unknown;
  off: (
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ) => unknown;
};

function waitForReadySignal(
  child: ReadySignalChild,
  timeoutMs: number,
  label: string,
  readStderr: () => string,
): Promise<void> {
  const { stdout } = child;
  if (!stdout) {
    return Promise.reject(new Error(`${label} stdout pipe is unavailable during startup`));
  }

  return new Promise<void>((resolveReady, rejectReady) => {
    let buffer = "";
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      stdout.off("data", onData);
      child.off("close", onClose);
      stdout.resume();
    };

    const onData = (chunk: string | Buffer) => {
      if (settled) return;
      buffer = (buffer + chunk.toString()).slice(-256);
      if (READY_SIGNAL_PATTERN.test(buffer)) {
        settled = true;
        cleanup();
        resolveReady();
      }
    };

    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectReady(
        new Error(
          `${label} exited before READY signal (code=${code}, signal=${signal}): ${readStderr()}`,
        ),
      );
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectReady(
        new Error(`Timed out waiting ${timeoutMs}ms for ${label} READY signal: ${readStderr()}`),
      );
    }, timeoutMs);

    stdout.on("data", onData);
    child.once("close", onClose);
  });
}

function createProcessHostLauncher(spec: {
  name: string;
  label: string;
  command: string;
  defaultEntrypoint: string[];
  cwd: string;
  protoPath: string;
  extraArgs?: string[];
  extraBaseEnv?: Record<string, string>;
}): HostLauncher {
  return {
    name: spec.name,
    async start(launchOptions: HostLaunchOptions): Promise<RunningHost> {
      const authToken = randomBytes(32).toString("hex");
      const socketPath = join(launchOptions.root, "host.sock");
      const dbPath = join(launchOptions.root, "host.sqlite");
      const entrypoint = launchOptions.entrypoint ?? spec.defaultEntrypoint;

      const child = spawn(
        spec.command,
        [...entrypoint, "--socket", socketPath, "--db", dbPath, ...(spec.extraArgs ?? [])],
        {
          cwd: spec.cwd,
          stdio: ["pipe", "pipe", "pipe"],
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            LANG: "en_US.UTF-8",
            ...spec.extraBaseEnv,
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

      const ready = waitForReadySignal(child, READY_SIGNAL_TIMEOUT_MS, spec.label, () => stderr);
      ready.catch(() => {});
      child.stdin.end(`${authToken}\n`);

      const client = new PythonHostClient({
        socketPath,
        authToken,
        protoPath: spec.protoPath,
      });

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
        const connectPromise = ready.then(() => client.connect());
        connectPromise.catch(() => {});
        await Promise.race([
          connectPromise,
          closed.then(({ error, code, signal }) => {
            throw new Error(
              `${spec.label} exited during startup (code=${code}, signal=${signal}): ${error?.message ?? stderr}`,
            );
          }),
        ]);
        return {
          launcher: spec.name,
          client,
          options: { socketPath, authToken, protoPath: spec.protoPath },
          pid: child.pid,
          stop,
        };
      } catch (error) {
        await stop();
        throw error;
      }
    },
  };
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

  return createProcessHostLauncher({
    name: "python",
    label: "Python Host",
    command: pythonBin,
    defaultEntrypoint: ["-m", "pi_host.server"],
    cwd: pythonHostDir,
    protoPath,
  });
}

/** Create the parameterized launcher for the Node Local Host over Unix domain socket gRPC. */
export function createNodeHostLauncher(config: NodeHostLauncherConfig = {}): HostLauncher {
  const repoRoot = findRepoRoot();
  const nodeBin = config.nodeBin ?? process.execPath;
  const entryPath = resolveExistingPath(
    [
      config.entryPath,
      process.env.LOOM_NODE_HOST_ENTRY,
      join(repoRoot, "apps/node-host/dist/cli.js"),
    ],
    "Node Host CLI entrypoint",
  );
  const protoPath = resolveExistingPath(
    [
      config.protoPath,
      process.env.LOOM_HOST_PROTO,
      join(repoRoot, "packages/host-protocol/proto/agent_host/v1/host.proto"),
    ],
    "HostControl protobuf schema",
  );

  const runningUnderElectron = Boolean(process.versions.electron) && !config.nodeBin;
  return createProcessHostLauncher({
    name: "node",
    label: "Node Host",
    command: nodeBin,
    defaultEntrypoint: [entryPath],
    cwd: dirname(entryPath),
    protoPath,
    extraArgs: ["--proto", protoPath],
    ...(runningUnderElectron ? { extraBaseEnv: { ELECTRON_RUN_AS_NODE: "1" } } : {}),
  });
}

/** Resolve a registered HostLauncher or fail clearly with the available choices. */
export function resolveHostLauncher(
  name?: string,
  options: {
    pythonConfig?: PythonHostLauncherConfig;
    nodeConfig?: NodeHostLauncherConfig;
    env?: NodeJS.ProcessEnv;
  } = {},
): HostLauncher {
  const resolvedName = resolveHostLauncherName(name, options.env);
  if (resolvedName === "python") {
    return createPythonHostLauncher(options.pythonConfig);
  }
  if (resolvedName === "node") {
    return createNodeHostLauncher(options.nodeConfig);
  }
  throw new Error(`Unknown Host launcher "${resolvedName}". Available launchers: python, node`);
}
