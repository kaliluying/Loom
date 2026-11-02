import { createDecipheriv, createHash, randomBytes } from "node:crypto";
import { spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import type { Readable, Writable } from "node:stream";
import { dirname, join } from "node:path";
import { assertLinuxGlibcSupported } from "./linux-glibc.ts";
import { PythonHostClient } from "./python-host-client.ts";
import { getModuleDirectory } from "./module-path.ts";

export type ProcessExitHandler = (info: {
  code: number | null;
  signal: NodeJS.Signals | null;
  intentional: boolean;
}) => void;

type PythonHostProcessOptions = {
  dataDir: string;
  onStderr?: (text: string) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
};

type PythonHostChild = ChildProcessByStdio<Writable, null, Readable>;

function resolvePythonHostRoot(): string {
  const moduleDirectory = getModuleDirectory(import.meta.url);
  const candidates = [
    process.env.PI_DESKTOP_PYTHON_HOST_ROOT,
    process.resourcesPath ? join(process.resourcesPath, "python-host") : undefined,
    join(moduleDirectory, "../../../../apps/python-host/dist-bundle-mac"),
    join(moduleDirectory, "../../../../apps/python-host/dist-bundle-linux"),
    join(moduleDirectory, "../../../../apps/python-host"),
    join(moduleDirectory, "../../../../../apps/python-host"),
  ];
  const root = candidates.find((candidate) => candidate && existsSync(join(candidate, "pi_host", "server.py")));
  if (!root) throw new Error("Python Host package not found");
  return root;
}

function resolvePythonBinary(root: string): string {
  const candidates = [
    process.env.PI_DESKTOP_PYTHON_HOST_BIN,
    join(root, ".venv", "bin", "python"),
    join(root, ".venv", "bin", "python3"),
    join(root, "runtime", "bin", "python3"),
    join(root, "runtime", "bin", "python"),
    join(root, "bin", "python3"),
    join(root, "bin", "python"),
    process.resourcesPath ? join(process.resourcesPath, "python-runtime", "bin", "python3") : undefined,
    process.resourcesPath ? join(process.resourcesPath, "python-runtime", "bin", "python") : undefined,
  ];
  const binary = candidates.find((candidate) => candidate && existsSync(candidate));
  if (binary) return binary;
  return "python3";
}

export function resolvePythonHostCommand(args: string[] = []): { command: string; args: string[]; cwd: string } {
  const cwd = resolvePythonHostRoot();
  return { command: resolvePythonBinary(cwd), args, cwd };
}

function resolveBuiltinPluginsDir(): string | null {
  const moduleDirectory = getModuleDirectory(import.meta.url);
  const candidates = [
    process.resourcesPath ? join(process.resourcesPath, "plugins") : undefined,
    join(moduleDirectory, "../../resources/plugins"),
    join(moduleDirectory, "../../../resources/plugins"),
  ];
  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? null;
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Owns the Python Host process and its private authenticated gRPC endpoint. */
export class PythonHostProcess {
  private child: PythonHostChild | null = null;
  private client: PythonHostClient | null = null;
  private disposing = false;
  private readonly exitHandlers = new Set<ProcessExitHandler>();
  private readonly options: PythonHostProcessOptions;

  constructor(options: PythonHostProcessOptions) {
    this.options = options;
  }

  isAvailable(): boolean {
    return this.client?.isAvailable() === true && this.child?.exitCode === null;
  }

  onExit(handler: ProcessExitHandler): () => void {
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  getClient(): PythonHostClient | null {
    return this.client;
  }

  async start(): Promise<PythonHostClient> {
    if (this.client?.isAvailable()) return this.client;
    if (process.platform === "win32") {
      throw new Error("The local Python Host supports macOS and Linux only.");
    }
    this.disposing = false;
    assertLinuxGlibcSupported();
    const root = resolvePythonHostRoot();
    const runtimeDir = join(this.options.dataDir, "python-host");
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    chmodSync(runtimeDir, 0o700);
    const socketPath = join(runtimeDir, "host.sock");
    const dbPath = join(runtimeDir, "host.sqlite");

    const rustDbPath = join(this.options.dataDir, "pi.sqlite");
    if (existsSync(rustDbPath)) {
      let shouldMigrate = !existsSync(dbPath);
      if (!shouldMigrate) {
        try {
          const req = createRequire(import.meta.url);
          const { DatabaseSync } = req("node:sqlite");
          const targetDb = new DatabaseSync(dbPath, { readOnly: true });
          const targetRows = targetDb.prepare("SELECT count(*) as count FROM providers").all() as [{ count: number }];
          targetDb.close();
          if (targetRows[0]?.count === 0) {
            const rustDb = new DatabaseSync(rustDbPath, { readOnly: true });
            const rustRows = rustDb.prepare("SELECT count(*) as count FROM providers").all() as [{ count: number }];
            rustDb.close();
            if (rustRows[0]?.count > 0) {
              shouldMigrate = true;
            }
          }
        } catch {}
      }
      if (shouldMigrate) {
        if (existsSync(dbPath)) {
          try {
            copyFileSync(dbPath, `${dbPath}.bak`);
          } catch {}
        }
        for (const suffix of ["-wal", "-shm"]) {
          try { unlinkSync(`${dbPath}${suffix}`); } catch {}
        }
        const temporaryPath = `${dbPath}.migration-${process.pid}.tmp`;
        copyFileSync(rustDbPath, temporaryPath);
        renameSync(temporaryPath, dbPath);
        if (existsSync(`${rustDbPath}-wal`) && statSync(`${rustDbPath}-wal`).size > 0) {
          try {
            copyFileSync(`${rustDbPath}-wal`, `${dbPath}-wal`);
          } catch {}
        }
      }
    }
    const authToken = randomBytes(32).toString("hex");
    const pythonBin = resolvePythonBinary(root);
    const builtinPlugins = resolveBuiltinPluginsDir();
    const pythonEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONPATH: root,
      ...(builtinPlugins ? { PI_DESKTOP_BUILTIN_PLUGINS_DIR: builtinPlugins } : {}),
    };
    delete pythonEnv.PYTHONHOME;
    const binDir = dirname(pythonBin);
    if (existsSync(join(binDir, "..", "lib"))) {
      pythonEnv.VIRTUAL_ENV = dirname(binDir);
      pythonEnv.PATH = `${binDir}:${pythonEnv.PATH || ""}`;
    }
    const child = spawn(
      pythonBin,
      ["-m", "pi_host.server", "--socket", socketPath, "--db", dbPath],
      {
        cwd: root,
        env: pythonEnv,
        stdio: ["pipe", "ignore", "pipe"],
      },
    );
    this.child = child;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text: string) => this.options.onStderr?.(text));
    child.once("exit", (code, signal) => {
      const client = this.client;
      this.client = null;
      client?.close();
      const info = { code, signal, intentional: this.disposing };
      if (!this.disposing) this.options.onExit?.(code, signal);
      for (const handler of this.exitHandlers) {
        try {
          handler(info);
        } catch {}
      }
    });
    child.stdin.write(`${authToken}\n`);

    const client = new PythonHostClient({ socketPath, authToken, connectTimeoutMs: 10_000 });
    try {
      await client.connect();
      await client.handshake("electron-main", "pi-desktop-python-host");
      this.client = client;
      await this.migrateLegacySecrets(client);
      return client;
    } catch (error) {
      client.close();
      await this.dispose();
      throw error;
    }
  }

  private async migrateLegacySecrets(client: PythonHostClient): Promise<void> {
    try {
      const secretsDir = join(this.options.dataDir, "secrets");
      const machineKeyPath = join(secretsDir, ".machine-key");
      if (!existsSync(machineKeyPath)) return;
      const machineKey = readFileSync(machineKeyPath);
      if (machineKey.length !== 32) return;

      const { providers } = await client.listProviders(true).catch(() => ({ providers: [] }));
      for (const provider of providers) {
        const secretRef = `secret:provider:${provider.id}:api_key`;
        const hash = createHash("sha256").update(secretRef).digest("hex");
        const secretFile = join(secretsDir, `${hash}.bin`);
        if (!existsSync(secretFile)) continue;
        try {
          const raw = readFileSync(secretFile, "utf8").trim();
          const blob = Buffer.from(raw, "base64");
          if (blob.length < 28) continue;
          const nonce = blob.subarray(0, 12);
          const tag = blob.subarray(blob.length - 16);
          const ciphertext = blob.subarray(12, blob.length - 16);
          const decipher = createDecipheriv("aes-256-gcm", machineKey, nonce);
          decipher.setAuthTag(tag);
          const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
          if (plain) {
            await client.setProviderSecret(provider.id, plain).catch(() => {});
          }
        } catch {}
      }
    } catch {}
  }

  async dispose(): Promise<void> {
    this.disposing = true;
    const client = this.client;
    this.client = null;
    client?.close();
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await waitForExit(child, 2_000);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await waitForExit(child, 500);
  }
}
