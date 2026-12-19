import { spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute } from "node:path";

export type HeldFileLock = {
  release: () => Promise<void>;
};

const DARWIN_O_EXLOCK = 0x20;
const SOCKET_PROBE_TIMEOUT_MS = 500;
const LINUX_LOCK_SIGNAL = "LOCKED\n";

function isOwnerOnlyDirectoryMode(mode: number): boolean {
  return (mode & 0o077) === 0;
}

export class UnsafeHostStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeHostStateError";
  }
}

/** Reject unsupported host platforms early (Python and Node Hosts both support macOS and Linux). */
export function assertSupportedPlatform(): void {
  if (process.platform === "win32") {
    throw new Error("The local Node Host supports macOS and Linux only");
  }
}

/** Create or validate an owner-only (`0700`) state directory without widening permissions. */
export function assertPrivateDirectory(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const info = statSync(dirPath);
  if (!info.isDirectory()) {
    throw new UnsafeHostStateError("State path is not a directory");
  }
  const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
  if ((currentUid !== null && info.uid !== currentUid) || !isOwnerOnlyDirectoryMode(info.mode)) {
    throw new UnsafeHostStateError("Node Host requires owner-only state directories");
  }
}

/** Validate an existing owner-only private artifacts directory (`lstat`, non-symlink). */
export function assertPrivateNonSymlinkDirectory(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const info = lstatSync(dirPath);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new UnsafeHostStateError("Private directory cannot be a symlink or non-directory");
  }
  const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
  if ((currentUid !== null && info.uid !== currentUid) || !isOwnerOnlyDirectoryMode(info.mode)) {
    throw new UnsafeHostStateError("Node Host requires owner-only directory permissions");
  }
}

async function acquireDarwinFlock(lockPath: string): Promise<HeldFileLock> {
  const flags =
    constants.O_CREAT |
    constants.O_RDWR |
    constants.O_NOFOLLOW |
    DARWIN_O_EXLOCK |
    constants.O_NONBLOCK;
  let fd: number | null = openSync(lockPath, flags, 0o600);
  return {
    async release(): Promise<void> {
      if (fd !== null) {
        const toClose = fd;
        fd = null;
        closeSync(toClose);
      }
    },
  };
}

async function acquireLinuxFlock(
  lockPath: string,
  helperCommand = "flock",
): Promise<HeldFileLock> {
  const fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(
      helperCommand,
      ["-n", "3", "-c", "printf 'LOCKED\\n'; exec cat"],
      {
        stdio: ["pipe", "pipe", "pipe", fd],
      },
    );
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  closeSync(fd);

  child.stdin?.on("error", () => {
    // Ignore asynchronous EPIPE when the flock helper exits before or during release().
  });

  let exited = false;
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  const onStderrData = (chunk: string) => {
    stderr = (stderr + chunk).slice(-2048);
  };
  child.stderr?.on("data", onStderrData);

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveExit) => {
      child.once("close", (code, signal) => {
        exited = true;
        child.stderr?.off("data", onStderrData);
        resolveExit({ code, signal });
      });
    },
  );

  await new Promise<void>((resolveLocked, rejectLocked) => {
    let stdout = "";
    const cleanup = () => {
      child.stdout?.off("data", onStdout);
      child.off("error", onError);
      child.off("close", onEarlyClose);
      child.stdout?.resume();
    };
    const onStdout = (chunk: string | Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes(LINUX_LOCK_SIGNAL)) {
        cleanup();
        resolveLocked();
      }
    };
    const onError = (error: Error) => {
      cleanup();
      child.stderr?.off("data", onStderrData);
      rejectLocked(error);
    };
    const onEarlyClose = (code: number | null) => {
      cleanup();
      const reason = stderr.trim() || `flock exited with code ${code}`;
      rejectLocked(new Error(`Unable to acquire lockfile ${lockPath}: ${reason}`));
    };
    child.stdout?.on("data", onStdout);
    child.once("error", onError);
    child.once("close", onEarlyClose);
  });

  return {
    async release(): Promise<void> {
      if (exited) return;
      try {
        child.stdin?.end();
      } catch {
        // Ignore broken pipe when helper already exited.
      }
      const killTimer = setTimeout(() => {
        if (!exited) child.kill("SIGKILL");
      }, 1_000);
      try {
        await exitPromise;
      } finally {
        clearTimeout(killTimer);
        child.stderr?.off("data", onStderrData);
      }
    },
  };
}

/**
 * Acquire a non-blocking exclusive advisory flock compatible with Python's `fcntl.flock(LOCK_EX | LOCK_NB)`
 * using `O_NOFOLLOW` so symlink lockfiles fail closed.
 */
export async function acquireFileLock(
  lockPath: string,
  options: { linuxHelperCommand?: string } = {},
): Promise<HeldFileLock> {
  try {
    if (process.platform === "darwin" && !options.linuxHelperCommand) {
      return await acquireDarwinFlock(lockPath);
    }
    return await acquireLinuxFlock(lockPath, options.linuxHelperCommand);
  } catch (error) {
    if (error && typeof error === "object" && Reflect.get(error, "code") === "ELOOP") {
      throw new UnsafeHostStateError("Host lock path cannot be a symlink");
    }
    throw error;
  }
}

function probeUnixSocketListening(socketPath: string): Promise<boolean> {
  return new Promise<boolean>((resolveProbe, rejectProbe) => {
    let settled = false;
    const client = createConnection(socketPath);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      client.destroy();
      rejectProbe(new Error(`Timed out probing Unix domain socket: ${socketPath}`));
    }, SOCKET_PROBE_TIMEOUT_MS);

    client.once("connect", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      resolveProbe(true);
    });

    client.once("error", (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      if (error.code === "ECONNREFUSED") {
        resolveProbe(false);
        return;
      }
      rejectProbe(error);
    });
  });
}

/**
 * Verify that `socketPath` is safe to bind: absolute path, never a symlink or regular file,
 * never an active live socket; unlink only confirmed stale Unix domain sockets.
 */
export async function prepareUnixSocketEndpoint(socketPath: string): Promise<void> {
  if (!isAbsolute(socketPath)) {
    throw new UnsafeHostStateError("Host socket path must be absolute");
  }

  let info: ReturnType<typeof lstatSync> | null = null;
  try {
    info = lstatSync(socketPath);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "ENOENT") throw error;
  }

  if (info === null) return;

  if (info.isSymbolicLink() || !info.isSocket()) {
    throw new UnsafeHostStateError("refusing to replace a non-socket path");
  }

  const active = await probeUnixSocketListening(socketPath);
  if (active) {
    throw new UnsafeHostStateError("A Host process already owns the socket");
  }
  unlinkSync(socketPath);
}

/** Restrict Unix socket permissions to owner read/write (`0600`) and return its inode. */
export function lockDownBoundSocket(socketPath: string): number {
  chmodSync(socketPath, 0o600);
  return Number(lstatSync(socketPath).ino);
}

/** Remove `socketPath` atomically via `lstat` only when it is still a Unix socket with the expected inode. */
export function unlinkOwnedSocket(socketPath: string, expectedIno: number | null): void {
  if (expectedIno === null) return;
  try {
    const info = lstatSync(socketPath);
    if (!info.isSymbolicLink() && info.isSocket() && Number(info.ino) === expectedIno) {
      unlinkSync(socketPath);
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "ENOENT") {
      throw error;
    }
  }
}
