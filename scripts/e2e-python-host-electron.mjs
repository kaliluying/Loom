import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);

export function parseLauncherCli(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--launcher") return argv[index + 1];
    if (argv[index]?.startsWith("--launcher=")) return argv[index].slice("--launcher=".length);
  }
  return undefined;
}

export async function runElectronHostE2E(executable, args, timeoutMs = 30_000, options = {}) {
  if (process.platform === "win32") throw new Error("Python Host E2E currently requires Unix sockets");
  const profile = await mkdtemp(join(tmpdir(), "ph-electron-"));
  const launcher = options.launcher ?? process.env.LOOM_HOST_LAUNCHER;
  const env = {
    ...process.env,
    ...options.env,
    PI_PYTHON_HOST_TEST_PROFILE: profile,
    ...(launcher ? { LOOM_HOST_LAUNCHER: launcher } : {}),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  let interrupted;
  let force;
  try {
    const child = spawn(executable, args, { stdio: "inherit", env, detached: true });
    let permissionError;
    const signalGroup = (signal) => {
      if (child.pid === undefined) return false;
      try {
        process.kill(-child.pid, signal);
        return true;
      } catch (error) {
        if (error.code === "ESRCH") return false;
        if (error.code === "EPERM") {
          permissionError = error;
          return true;
        }
        throw error;
      }
    };
    let reason;
    const terminate = (message) => {
      reason ??= message;
      signalGroup("SIGTERM");
      force ??= setTimeout(() => signalGroup("SIGKILL"), 3_000);
    };
    const timeout = setTimeout(() => terminate("timed out"), timeoutMs);
    interrupted = () => terminate("interrupted");
    process.on("SIGINT", interrupted);
    process.on("SIGTERM", interrupted);
    try {
      return await new Promise((resolveExit, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => {
          if (reason) reject(new Error(`Electron E2E ${reason}`));
          else if (signal) reject(new Error(`Electron E2E exited with ${signal}`));
          else resolveExit(code ?? 1);
        });
      });
    } finally {
      clearTimeout(timeout);
      // Electron may exit before its Host; wait for the owned group as well.
      for (const signal of ["SIGTERM", "SIGKILL"]) {
        if (!signalGroup(signal)) break;
        const deadline = Date.now() + 3_000;
        while (signalGroup(0) && Date.now() < deadline) await delay(25);
      }
      if (signalGroup(0)) throw new Error("Python Host E2E process group did not terminate", { cause: permissionError });
    }
  } finally {
    try {
      await rm(profile, { recursive: true, force: true });
    } finally {
      clearTimeout(force);
      if (interrupted) {
        process.removeListener("SIGINT", interrupted);
        process.removeListener("SIGTERM", interrupted);
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const launcher = parseLauncherCli(process.argv.slice(2));
  process.exitCode = await runElectronHostE2E(
    require("electron"),
    [resolve("apps/desktop/out/main/python-host-e2e.js")],
    30_000,
    launcher ? { launcher } : {},
  );
}
