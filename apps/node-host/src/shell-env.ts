import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

export const LOGIN_PATH_PROBE_TIMEOUT_MS = 5_000;
const MAX_PROBE_STDOUT_BYTES = 64 * 1024;

export type ResolveLoginPathOptions = {
  timeoutMs?: number;
  shells?: ReadonlyArray<string | undefined>;
  platform?: NodeJS.Platform;
};

let cachedLoginPathPromise: Promise<string | undefined> | null = null;

export function resetLoginPathCacheForTests(): void {
  cachedLoginPathPromise = null;
}

/**
 * Determine bash argv flags for a command.
 * Per ADR 0045, routine Unix calls use `bash -c` with the cached login PATH injected,
 * while explicit `loginShell: true` opts in to `bash -lc`. Windows always uses `bash -c`.
 */
export function resolveShellInvocationArgs(
  command: string,
  options: { loginShell?: boolean; platform?: NodeJS.Platform } = {},
): [string, string] {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return ["-c", command];
  }
  return [options.loginShell === true ? "-lc" : "-c", command];
}

/**
 * Build the child process environment with the probed login PATH injected on Unix.
 * Returns undefined when the inherited environment should be used unchanged.
 */
export function buildShellEnv(
  probedPath: string | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv | undefined {
  if (platform === "win32" || !probedPath) {
    return undefined;
  }
  return { ...baseEnv, PATH: probedPath };
}

function defaultCandidateShells(): Array<string | undefined> {
  return [process.env.SHELL, "/bin/zsh", "/bin/bash", "/bin/sh"];
}

function extractLastLine(stdout: string): string | undefined {
  const lines = stdout.trim().split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const candidate = lines[i]?.trim();
    if (candidate) return candidate;
  }
  return undefined;
}

function probeShellPathOnce(
  shells: ReadonlyArray<string | undefined>,
  timeoutMs: number,
): Promise<string | undefined> {
  const shell = shells.find(
    (candidate): candidate is string =>
      typeof candidate === "string" && candidate.length > 0 && existsSync(candidate),
  );
  if (!shell) return Promise.resolve(undefined);

  return new Promise<string | undefined>((resolve) => {
    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    const finish = (value: string | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    let child;
    try {
      child = spawn(shell, ["-lic", 'printf %s "$PATH"'], {
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      finish(undefined);
      return;
    }

    const killProbe = () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }
    };

    const timer = setTimeout(() => {
      killProbe();
      finish(undefined);
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (totalBytes >= MAX_PROBE_STDOUT_BYTES) return;
      const kept = chunk.subarray(0, MAX_PROBE_STDOUT_BYTES - totalBytes);
      chunks.push(kept);
      totalBytes += kept.length;
    });

    child.once("error", () => finish(undefined));
    child.once("close", (code) => {
      if (code !== 0) {
        finish(undefined);
        return;
      }
      const stdout = Buffer.concat(chunks).toString("utf8");
      finish(extractLastLine(stdout));
    });
  });
}

/**
 * Probe the user's Unix login shell PATH at most once per process and cache the result.
 * Strictly best-effort: timeout, missing shell, or non-zero exit falls back to host PATH.
 */
export function resolveLoginPath(
  options: ResolveLoginPathOptions = {},
): Promise<string | undefined> {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return Promise.resolve(undefined);
  }
  if (cachedLoginPathPromise !== null) {
    return cachedLoginPathPromise;
  }
  const shells = options.shells ?? defaultCandidateShells();
  const timeoutMs = options.timeoutMs ?? LOGIN_PATH_PROBE_TIMEOUT_MS;
  cachedLoginPathPromise = probeShellPathOnce(shells, timeoutMs).catch(() => undefined);
  return cachedLoginPathPromise;
}
