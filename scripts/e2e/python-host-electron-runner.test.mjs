import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, watch } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { parseLauncherCli, runElectronHostE2E } from "../e2e-python-host-electron.mjs";

test("parseLauncherCli parses --launcher flag variants", () => {
  assert.equal(parseLauncherCli(["--foo", "--launcher", "python"]), "python");
  assert.equal(parseLauncherCli(["--launcher=node"]), "node");
  assert.equal(parseLauncherCli(["--foo"]), undefined);
});

test("runner retries transient EPERM during process-group cleanup", {
  skip: process.platform === "win32",
}, async (t) => {
  const kill = process.kill.bind(process);
  const deniedSignals = [];
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid < 0 && deniedSignals.length < 2) {
      deniedSignals.push(signal);
      throw Object.assign(new Error("synthetic cleanup EPERM"), { code: "EPERM" });
    }
    return kill(pid, signal);
  });
  assert.equal(await runElectronHostE2E(process.execPath, ["-e", "process.exit(0)"]), 0);
  assert.deepEqual(deniedSignals, ["SIGTERM", 0]);
});

test("runner fails with the permission cause when process-group cleanup stays denied", {
  skip: process.platform === "win32",
  timeout: 15_000,
}, async (t) => {
  const kill = process.kill.bind(process);
  const denial = Object.assign(new Error("synthetic persistent EPERM"), { code: "EPERM" });
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid < 0) throw denial;
    return kill(pid, signal);
  });
  await assert.rejects(
    runElectronHostE2E(process.execPath, ["-e", "process.exit(0)"]),
    error => /process group did not terminate/.test(error.message) && error.cause === denial,
  );
});

test("a runner timeout terminates its real Python Host and removes its profile", {
  skip: process.platform === "win32",
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "ph-runner-"));
  const pidFile = join(root, "pid.json");
  const fixture = join(root, "parent.mjs");
  let pid;
  try {
    await writeFile(fixture, `
      import { spawn } from "node:child_process";
      import { writeFile } from "node:fs/promises";
      import { join } from "node:path";
      import { PythonHostClient } from ${JSON.stringify(pathToFileURL(resolve("apps/desktop/electron/main/python-host-client.ts")).href)};
      const profile = process.env.PI_PYTHON_HOST_TEST_PROFILE;
      const child = spawn(${JSON.stringify(resolve("apps/python-host/.venv/bin/python"))},
        ["-m", "pi_host.server", "--socket", join(profile, "host.sock"),
          "--db", join(profile, "host.sqlite")],
        { cwd: ${JSON.stringify(resolve("apps/python-host"))}, stdio: ["pipe", "ignore", "ignore"] });
      child.stdin.end("1".repeat(64) + "\\n");
      process.on("SIGTERM", () => {});
      const client = new PythonHostClient({
        socketPath: join(profile, "host.sock"), authToken: "1".repeat(64),
        protoPath: ${JSON.stringify(resolve("packages/host-protocol/proto/agent_host/v1/host.proto"))},
      });
      await client.connect();
      if ((await client.health()).status !== "SERVING") throw new Error("Host is not ready");
      client.close();
      await writeFile(process.argv[2], JSON.stringify({ pid: child.pid, profile }));
      setInterval(() => {}, 1000);
    `);
    await assert.rejects(
      runElectronHostE2E(process.execPath, ["--experimental-strip-types", fixture, pidFile], 5_000),
      /SIGKILL|timed out/,
    );
    const metadata = JSON.parse(await readFile(pidFile, "utf8"));
    pid = metadata.pid;
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(existsSync(metadata.profile), false);
  } finally {
    if (pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("repeated interruptions during cleanup still reap a TERM-resistant descendant", {
  skip: process.platform === "win32",
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "ph-interrupt-"));
  const marker = join(root, "signals");
  const pidFile = join(root, "pid.json");
  const fixture = join(root, "parent.mjs");
  const pythonCode = `
import signal
from pathlib import Path
def on_term(*_):
    with Path(${JSON.stringify(marker)}).open("a") as output:
        output.write("T")
signal.signal(signal.SIGTERM, on_term)
print("ready", flush=True)
while True:
    signal.pause()
`;
  await writeFile(fixture, `
    import { spawn } from "node:child_process";
    import { writeFile } from "node:fs/promises";
    const child = spawn(${JSON.stringify(resolve("apps/python-host/.venv/bin/python"))},
      ["-c", ${JSON.stringify(pythonCode)}], { stdio: ["ignore", "pipe", "ignore"] });
    child.stdout.once("data", async () => {
      await writeFile(process.argv[2], JSON.stringify({
        pid: child.pid, profile: process.env.PI_PYTHON_HOST_TEST_PROFILE,
      }));
      process.exit(0);
    });
  `);
  const wrapper = spawn(process.execPath, ["--input-type=module", "-e", `
    import { runElectronHostE2E } from ${JSON.stringify(new URL("../e2e-python-host-electron.mjs", import.meta.url).href)};
    process.exitCode = await runElectronHostE2E(${JSON.stringify(process.execPath)},
      [${JSON.stringify(fixture)}, ${JSON.stringify(pidFile)}]);
  `], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  wrapper.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const closed = new Promise((done, reject) => {
    wrapper.once("error", reject);
    wrapper.once("close", (code, signal) => done({ code, signal }));
  });
  async function waitForSignals(count) {
    let watcher;
    let timeout;
    try {
      await new Promise((done, reject) => {
        const check = () => {
          if (existsSync(marker) && readFileSync(marker, "utf8").length >= count) done();
        };
        watcher = watch(root, check);
        watcher.on("error", reject);
        timeout = setTimeout(() => reject(new Error("descendant did not receive forwarded signals")), 3_000);
        check();
      });
    } finally {
      watcher?.close();
      clearTimeout(timeout);
    }
  }
  try {
    await waitForSignals(1);
    wrapper.kill("SIGINT");
    await waitForSignals(2);
    wrapper.kill("SIGINT");
    await waitForSignals(3);
    assert.deepEqual(await closed, { code: 0, signal: null }, stderr);
    const metadata = JSON.parse(await readFile(pidFile, "utf8"));
    assert.throws(() => process.kill(metadata.pid, 0), { code: "ESRCH" });
    assert.equal(existsSync(metadata.profile), false);
  } finally {
    if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill("SIGKILL");
    await closed;
    if (existsSync(pidFile)) {
      const { pid, profile } = JSON.parse(await readFile(pidFile, "utf8"));
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
      await rm(profile, { recursive: true, force: true });
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("runner forwards explicit launcher selection to Electron E2E and cleans up its profile", {
  skip: process.platform === "win32",
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "ph-launcher-"));
  const outFile = join(root, "env.json");
  const fixture = join(root, "child.mjs");
  try {
    await writeFile(fixture, `
      import { writeFile } from "node:fs/promises";
      await writeFile(process.argv[2], JSON.stringify({
        launcher: process.env.LOOM_HOST_LAUNCHER ?? null,
        profile: process.env.PI_PYTHON_HOST_TEST_PROFILE ?? null,
      }));
    `);
    const exitCode = await runElectronHostE2E(
      process.execPath,
      [fixture, outFile],
      10_000,
      { launcher: "python" },
    );
    assert.equal(exitCode, 0);
    const recorded = JSON.parse(await readFile(outFile, "utf8"));
    assert.equal(recorded.launcher, "python");
    assert.ok(recorded.profile);
    assert.equal(existsSync(recorded.profile), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
