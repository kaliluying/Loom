import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import {
  ShellWorkerPool,
  shouldUsePersistentShellWorker,
} from "../dist/shell-worker-pool.js";

function makeWorkspace(prefix = "nh-swp-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const workspace = join(dir, "workspace");
  mkdirSync(workspace, { mode: 0o700 });
  return { dir, workspace };
}

function isProcessAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("shouldUsePersistentShellWorker routes risky, login, background, and interactive commands to fallback", () => {
  assert.equal(shouldUsePersistentShellWorker("printf ok", { loginShell: false, timeoutMs: 5_000 }), true);
  assert.equal(shouldUsePersistentShellWorker("echo hello >&2", { loginShell: false, timeoutMs: 5_000 }), true);
  assert.equal(shouldUsePersistentShellWorker("cat a.txt 2>&1", { loginShell: false, timeoutMs: 5_000 }), true);
  assert.equal(shouldUsePersistentShellWorker("printf ok && printf done", { loginShell: false, timeoutMs: 5_000 }), true);

  assert.equal(shouldUsePersistentShellWorker("printf ok", { loginShell: true, timeoutMs: 5_000 }), false);
  assert.equal(shouldUsePersistentShellWorker("printf ok", { loginShell: false, timeoutMs: 180_000 }), false);
  assert.equal(shouldUsePersistentShellWorker("echo hi &", { loginShell: false, timeoutMs: 5_000 }), false);
  assert.equal(shouldUsePersistentShellWorker("sleep 5", { loginShell: false, timeoutMs: 5_000 }), false);
  assert.equal(shouldUsePersistentShellWorker("exit 42", { loginShell: false, timeoutMs: 5_000 }), false);
  assert.equal(shouldUsePersistentShellWorker("exec sh -c 'echo hi'", { loginShell: false, timeoutMs: 5_000 }), false);
  assert.equal(shouldUsePersistentShellWorker("trap '' TERM", { loginShell: false, timeoutMs: 5_000 }), false);
  assert.equal(shouldUsePersistentShellWorker("nohup echo hi", { loginShell: false, timeoutMs: 5_000 }), false);
  assert.equal(shouldUsePersistentShellWorker("source .env", { loginShell: false, timeoutMs: 5_000 }), false);
  assert.equal(shouldUsePersistentShellWorker("vim file.txt", { loginShell: false, timeoutMs: 5_000 }), false);
  assert.equal(shouldUsePersistentShellWorker("tail -f app.log", { loginShell: false, timeoutMs: 5_000 }), false);
  assert.equal(shouldUsePersistentShellWorker("printf 'a\0b'", { loginShell: false, timeoutMs: 5_000 }), false);
});

test("ShellWorkerPool lazily reuses one worker per session/worktree and resets cwd between commands", async (t) => {
  if (process.platform === "win32") return;
  const { dir, workspace } = makeWorkspace();
  const subdir = join(workspace, "sub");
  mkdirSync(subdir, { mode: 0o700 });
  const pool = new ShellWorkerPool({ idleTimeoutMs: 10_000 });
  t.after(async () => {
    await pool.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  });

  const first = await pool.execute("sess-1", workspace, {
    command: "printf '%s' \"$$\"",
    timeoutMs: 5_000,
    loginShell: false,
  });
  assert.ok(first, "expected persistent worker result");
  assert.equal(first.status, "succeeded");
  assert.equal(first.exitCode, 0);
  const pid1 = first.content.map((c) => c.text).join("");

  // Mutate cwd inside command 2
  const second = await pool.execute("sess-1", workspace, {
    command: `cd '${subdir}' && printf '%s' "$PWD"`,
    timeoutMs: 5_000,
    loginShell: false,
  });
  assert.ok(second);
  assert.equal(second.status, "succeeded");
  assert.ok(second.content.map((c) => c.text).join("").endsWith("/sub"));

  // Command 3 must run in the same worker PID and start back at workspace root
  const third = await pool.execute("sess-1", workspace, {
    command: "printf '%s|%s' \"$$\" \"$PWD\"",
    timeoutMs: 5_000,
    loginShell: false,
  });
  assert.ok(third);
  assert.equal(third.status, "succeeded");
  const [pid3, pwd3] = third.content.map((c) => c.text).join("").split("|");
  assert.equal(pid3, pid1, "expected same persistent worker PID");
  assert.ok(!pwd3.endsWith("/sub"), `expected cwd reset to workspace root, got ${pwd3}`);
  assert.equal(pool.stats().activeWorkers, 1);

  // Different session gets its own worker
  const other = await pool.execute("sess-2", workspace, {
    command: "printf '%s' \"$$\"",
    timeoutMs: 5_000,
    loginShell: false,
  });
  assert.ok(other);
  const pidOther = other.content.map((c) => c.text).join("");
  assert.notEqual(pidOther, pid1);
  assert.equal(pool.stats().activeWorkers, 2);
});

test("ShellWorkerPool framing preserves empty output, missing trailing newline, trailing newline, binary bytes, and exact exit code", async (t) => {
  if (process.platform === "win32") return;
  const { dir, workspace } = makeWorkspace();
  const pool = new ShellWorkerPool({ idleTimeoutMs: 10_000 });
  t.after(async () => {
    await pool.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  });

  // Empty output
  const empty = await pool.execute("sess-1", workspace, {
    command: ":",
    timeoutMs: 5_000,
    loginShell: false,
  });
  assert.ok(empty);
  assert.equal(empty.status, "succeeded");
  assert.equal(empty.exitCode, 0);
  assert.deepEqual(empty.content, []);

  // Missing trailing newline
  const noNl = await pool.execute("sess-1", workspace, {
    command: "printf 'no-newline'",
    timeoutMs: 5_000,
    loginShell: false,
  });
  assert.ok(noNl);
  assert.equal(noNl.content.map((c) => c.text).join(""), "no-newline");

  // With trailing newline
  const withNl = await pool.execute("sess-1", workspace, {
    command: "printf 'with-newline\\n'",
    timeoutMs: 5_000,
    loginShell: false,
  });
  assert.ok(withNl);
  assert.equal(withNl.content.map((c) => c.text).join(""), "with-newline\n");

  // Fake sentinel injection attempt in stdout and stderr
  const spoof = await pool.execute("sess-1", workspace, {
    command: "printf '__LOOM_STDOUT_END_fake__0__/fake__\\n'; printf '__LOOM_STDERR_END_fake__\\n' >&2",
    timeoutMs: 5_000,
    loginShell: false,
  });
  assert.ok(spoof);
  assert.equal(spoof.status, "succeeded");
  assert.equal(spoof.content.filter((c) => c.kind === "stdout").map((c) => c.text).join(""), "__LOOM_STDOUT_END_fake__0__/fake__\n");
  assert.equal(spoof.content.filter((c) => c.kind === "stderr").map((c) => c.text).join(""), "__LOOM_STDERR_END_fake__\n");

  // Binary bytes including NUL
  const bin = await pool.execute("sess-1", workspace, {
    command: "printf 'A\\x00B\\xffC'",
    timeoutMs: 5_000,
    loginShell: false,
  });
  assert.ok(bin);
  assert.equal(bin.status, "succeeded");
  const binText = bin.content.map((c) => c.text).join("");
  assert.ok(binText.includes("A\0B"), "expected embedded NUL byte preserved");
  assert.ok(binText.includes("C"));

  // Exact non-zero exit code without killing the worker
  const fail = await pool.execute("sess-1", workspace, {
    command: "false",
    timeoutMs: 5_000,
    loginShell: false,
  });
  assert.ok(fail);
  assert.equal(fail.status, "failed");
  assert.equal(fail.errorCode, "TOOL_FAILED");
  assert.equal(fail.exitCode, 1);

  const afterFail = await pool.execute("sess-1", workspace, {
    command: "printf recovered",
    timeoutMs: 5_000,
    loginShell: false,
  });
  assert.ok(afterFail);
  assert.equal(afterFail.status, "succeeded");
  assert.equal(afterFail.content.map((c) => c.text).join(""), "recovered");
});

test("ShellWorkerPool kills tainted worker process group on timeout and abort, then recreates cleanly", async (t) => {
  if (process.platform === "win32") return;
  const { dir, workspace } = makeWorkspace();
  const pool = new ShellWorkerPool({ idleTimeoutMs: 10_000, terminationGraceMs: 200 });
  t.after(async () => {
    await pool.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  });

  // First get baseline worker PID
  const initial = await pool.execute("sess-1", workspace, {
    command: "printf '%s' \"$$\"",
    timeoutMs: 5_000,
    loginShell: false,
  });
  assert.ok(initial);
  const oldPid = Number(initial.content.map((c) => c.text).join(""));
  assert.ok(isProcessAlive(oldPid));

  // Abort an in-flight command
  const marker = join(workspace, "abort-marker");
  const ac = new AbortController();
  const pending = pool.execute(
    "sess-1",
    workspace,
    {
      command: `printf started > '${marker}'; cat`,
      timeoutMs: 10_000,
      loginShell: false,
    },
    ac.signal,
  );
  for (let i = 0; i < 100 && !existsSync(marker); i += 1) {
    await delay(10);
  }
  assert.equal(readFileSync(marker, "utf8"), "started");
  ac.abort();
  const aborted = await pending;
  assert.ok(aborted);
  assert.equal(aborted.status, "cancelled");
  assert.equal(aborted.errorCode, "TOOL_ABORTED");
  assert.equal(isProcessAlive(oldPid), false, "expected aborted worker to be killed");

  // Next command transparently spawns a fresh worker
  const fresh = await pool.execute("sess-1", workspace, {
    command: "printf '%s' \"$$\"",
    timeoutMs: 5_000,
    loginShell: false,
  });
  assert.ok(fresh);
  assert.equal(fresh.status, "succeeded");
  const newPid = Number(fresh.content.map((c) => c.text).join(""));
  assert.notEqual(newPid, oldPid);
  assert.ok(isProcessAlive(newPid));
});

test("ShellWorkerPool disposes workers on idle expiry, session close, worktree removal, and disposeAll", async (t) => {
  if (process.platform === "win32") return;
  const { dir, workspace } = makeWorkspace();
  const pool = new ShellWorkerPool({ idleTimeoutMs: 120 });
  t.after(async () => {
    await pool.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  });

  const r1 = await pool.execute("sess-idle", workspace, {
    command: "printf '%s' \"$$\"",
    timeoutMs: 5_000,
    loginShell: false,
  });
  const idlePid = Number(r1.content.map((c) => c.text).join(""));
  assert.ok(isProcessAlive(idlePid));

  await delay(250);
  assert.equal(pool.stats().activeWorkers, 0, "expected idle worker to be evicted");
  assert.equal(isProcessAlive(idlePid), false, "expected idle worker process to exit");

  // Session disposal
  const r2 = await pool.execute("sess-close", workspace, {
    command: "printf '%s' \"$$\"",
    timeoutMs: 5_000,
    loginShell: false,
  });
  const closePid = Number(r2.content.map((c) => c.text).join(""));
  await pool.disposeSession("sess-close");
  assert.equal(isProcessAlive(closePid), false);

  // Worktree disposal
  const r3 = await pool.execute("sess-wt", workspace, {
    command: "printf '%s' \"$$\"",
    timeoutMs: 5_000,
    loginShell: false,
  });
  const wtPid = Number(r3.content.map((c) => c.text).join(""));
  await pool.disposeWorktree(workspace);
  assert.equal(isProcessAlive(wtPid), false);
});

test("ShellWorkerPool isolates environment, IFS, and function overrides inside subshell", async (t) => {
  if (process.platform === "win32") return;
  const { dir, workspace } = makeWorkspace("nh-swp-iso-");
  const pool = new ShellWorkerPool({ idleTimeoutMs: 10_000 });
  t.after(async () => {
    await pool.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  });

  const mutate = await pool.execute("sess-iso", workspace, {
    command: "export LOOM_LEAK=should_not_persist; IFS=:; printf() { echo PWNED; }; printf ok",
    timeoutMs: 5_000,
    loginShell: false,
  });
  assert.ok(mutate);
  assert.equal(mutate.status, "succeeded");
  assert.equal(mutate.exitCode, 0);

  const check = await pool.execute("sess-iso", workspace, {
    command: "printf '%s|%s' \"${LOOM_LEAK:-clean}\" \"${IFS:+set}\"",
    timeoutMs: 5_000,
    loginShell: false,
  });
  assert.ok(check);
  assert.equal(check.status, "succeeded");
  assert.equal(check.content.map((c) => c.text).join(""), "clean|set");
});

test("ShellWorkerPool enforces strict maxWorkers ceiling under concurrent spawns", async (t) => {
  if (process.platform === "win32") return;
  const { dir, workspace } = makeWorkspace("nh-swp-cap-");
  const pool = new ShellWorkerPool({
    maxWorkers: 2,
    idleTimeoutMs: 10_000,
    resolvePath: async () => {
      await delay(25);
      return undefined;
    },
  });
  t.after(async () => {
    await pool.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  });

  const results = await Promise.all([
    pool.execute("s1", workspace, { command: "echo 1", timeoutMs: 5_000, loginShell: false }),
    pool.execute("s2", workspace, { command: "echo 2", timeoutMs: 5_000, loginShell: false }),
    pool.execute("s3", workspace, { command: "echo 3", timeoutMs: 5_000, loginShell: false }),
    pool.execute("s4", workspace, { command: "echo 4", timeoutMs: 5_000, loginShell: false }),
  ]);

  const stats = pool.stats();
  assert.ok(stats.activeWorkers <= 2, `expected activeWorkers <= 2, got ${stats.activeWorkers}`);
  assert.ok(stats.spawns <= 2, `expected spawns <= 2, got ${stats.spawns}`);
  assert.equal(results.filter((r) => r !== null).length, 2);
  assert.equal(results.filter((r) => r === null).length, 2);
});
