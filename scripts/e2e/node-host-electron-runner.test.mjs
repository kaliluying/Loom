import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, watch } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { runElectronHostE2E } from "../e2e-node-host-runner.mjs";

test("runner retries transient EPERM during process-group cleanup", { skip: process.platform === "win32" }, async (t) => {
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
  await assert.rejects(runElectronHostE2E(process.execPath, ["-e", "process.exit(0)"]),
    error => /process group did not terminate/.test(error.message) && error.cause === denial);
});

test("runner timeout kills its Node child and removes the temporary profile", {
  skip: process.platform === "win32",
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "node-host-runner-"));
  const pidFile = join(root, "pid.json");
  const fixture = join(root, "child.mjs");
  let pid;
  try {
    await writeFile(fixture, [
      'import { writeFile } from "node:fs/promises";',
      'await writeFile(process.argv[2], JSON.stringify({pid: process.pid, profile: process.env.PI_NODE_HOST_TEST_PROFILE}));',
      'process.on("SIGTERM", () => {});',
      'setInterval(() => {}, 1000);',
    ].join("\n"));
    await assert.rejects(runElectronHostE2E(process.execPath, [fixture, pidFile], 5_000), /timed out/);
    const metadata = JSON.parse(await readFile(pidFile, "utf8"));
    pid = metadata.pid;
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(existsSync(metadata.profile), false);
  } finally {
    if (pid) {
      try { process.kill(pid, "SIGKILL"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("repeated interruptions still reap a TERM-resistant Node descendant", {
  skip: process.platform === "win32",
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "node-host-interrupt-"));
  const marker = join(root, "signals");
  const pidFile = join(root, "pid.json");
  const childFixture = join(root, "descendant.mjs");
  const parentFixture = join(root, "parent.mjs");
  await writeFile(childFixture, [
    'import { appendFileSync } from "node:fs";',
    'const marker = process.argv[2];',
    'process.on("SIGTERM", () => appendFileSync(marker, "T"));',
    'process.stdout.write("ready\\n");',
    'setInterval(() => {}, 1000);',
  ].join("\n"));
  await writeFile(parentFixture, [
    'import { spawn } from "node:child_process";',
    'import { writeFile } from "node:fs/promises";',
    'const child = spawn(process.execPath, [process.argv[3], process.argv[4]], {stdio: ["ignore", "pipe", "ignore"]});',
    'child.stdout.once("data", async () => {',
    '  await writeFile(process.argv[2], JSON.stringify({pid: child.pid, profile: process.env.PI_NODE_HOST_TEST_PROFILE}));',
    '  process.exit(0);',
    '});',
  ].join("\n"));
  const runnerUrl = pathToFileURL(resolve("scripts/e2e-node-host-runner.mjs")).href;
  const wrapperCode = [
    'import { runElectronHostE2E } from ' + JSON.stringify(runnerUrl) + ';',
    'process.exitCode = await runElectronHostE2E(process.execPath, process.argv.slice(1));',
  ].join("\n");
  const wrapper = spawn(process.execPath, ["--input-type=module", "-e", wrapperCode,
    parentFixture, pidFile, childFixture, marker], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  wrapper.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const closed = new Promise((done, reject) => {
    wrapper.once("error", reject);
    wrapper.once("close", (code, signal) => done({ code, signal }));
  });
  async function waitFor(path, ready, message) {
    let watcher;
    let timeout;
    try {
      await new Promise((done, reject) => {
        const check = () => { if (ready()) done(); };
        watcher = watch(root, check);
        watcher.on("error", reject);
        timeout = setTimeout(() => reject(new Error(message)), 3_000);
        check();
      });
    } finally {
      watcher?.close();
      clearTimeout(timeout);
    }
  }
  try {
    await waitFor(pidFile, () => existsSync(pidFile), "fixture did not become ready");
    await waitFor(marker, () => existsSync(marker) && readFileSync(marker, "utf8").length >= 1,
      "runner cleanup did not signal the descendant");
    for (let count = 2; count <= 3; count++) {
      wrapper.kill("SIGINT");
      await waitFor(marker, () => existsSync(marker) && readFileSync(marker, "utf8").length >= count,
        "descendant did not receive forwarded signals");
    }
    const result = await closed;
    assert.deepEqual(result, { code: 0, signal: null }, stderr);
    const metadata = JSON.parse(await readFile(pidFile, "utf8"));
    assert.throws(() => process.kill(metadata.pid, 0), { code: "ESRCH" });
    assert.equal(existsSync(metadata.profile), false);
  } finally {
    if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill("SIGKILL");
    await closed;
    if (existsSync(pidFile)) {
      const { pid: childPid, profile } = JSON.parse(await readFile(pidFile, "utf8"));
      try { process.kill(childPid, "SIGKILL"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
      await rm(profile, { recursive: true, force: true });
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("runner provides an isolated Node Host profile and forwards caller environment", {
  skip: process.platform === "win32",
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "node-host-profile-"));
  const outFile = join(root, "env.json");
  const fixture = join(root, "child.mjs");
  try {
    await writeFile(fixture, [
      'import { writeFile } from "node:fs/promises";',
      'await writeFile(process.argv[2], JSON.stringify({marker: process.env.NODE_HOST_TEST_MARKER ?? null, profile: process.env.PI_NODE_HOST_TEST_PROFILE ?? null}));',
    ].join("\n"));
    const exitCode = await runElectronHostE2E(process.execPath, [fixture, outFile], 10_000,
      { NODE_HOST_TEST_MARKER: "node-only" });
    assert.equal(exitCode, 0);
    const recorded = JSON.parse(await readFile(outFile, "utf8"));
    assert.equal(recorded.marker, "node-only");
    assert.ok(recorded.profile);
    assert.equal(existsSync(recorded.profile), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
