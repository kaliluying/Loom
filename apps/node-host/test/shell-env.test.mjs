import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildShellEnv,
  resetLoginPathCacheForTests,
  resolveLoginPath,
  resolveShellInvocationArgs,
} from "../dist/shell-env.js";

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "nh-shell-env-"));
  chmodSync(dir, 0o700);
  return dir;
}

function writeExecutable(path, script) {
  writeFileSync(path, script, { encoding: "utf8" });
  chmodSync(path, 0o755);
}

test("resolveShellInvocationArgs defaults to bash -c and supports loginShell opt-in on Unix", () => {
  assert.deepEqual(resolveShellInvocationArgs("printf ok", { platform: "darwin" }), ["-c", "printf ok"]);
  assert.deepEqual(resolveShellInvocationArgs("printf ok", { platform: "linux" }), ["-c", "printf ok"]);
  assert.deepEqual(resolveShellInvocationArgs("printf ok", { platform: "darwin", loginShell: true }), ["-lc", "printf ok"]);
  assert.deepEqual(resolveShellInvocationArgs("printf ok", { platform: "win32", loginShell: true }), ["-c", "printf ok"]);
});

test("buildShellEnv injects probed PATH on Unix and leaves Windows or empty PATH untouched", () => {
  const baseEnv = { FOO: "bar", PATH: "/usr/bin:/bin" };
  assert.deepEqual(buildShellEnv("/opt/homebrew/bin:/usr/bin", baseEnv, "darwin"), {
    FOO: "bar",
    PATH: "/opt/homebrew/bin:/usr/bin",
  });
  assert.equal(buildShellEnv(undefined, baseEnv, "darwin"), undefined);
  assert.equal(buildShellEnv("", baseEnv, "darwin"), undefined);
  assert.equal(buildShellEnv("/opt/homebrew/bin:/usr/bin", baseEnv, "win32"), undefined);
});

test("resolveLoginPath probes once per process, extracts last stdout line, and discards stderr", async (t) => {
  const dir = makeTempDir();
  t.after(() => {
    resetLoginPathCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  });
  const countFile = join(dir, "probe-count");
  const fakeShell = join(dir, "fake-shell");
  writeExecutable(
    fakeShell,
    `#!/bin/sh
echo x >> "${countFile}"
echo "noisy stderr warning" >&2
echo "welcome banner line 1"
echo "/opt/custom/bin:/usr/local/bin:/usr/bin"
`,
  );

  resetLoginPathCacheForTests();
  const [first, second, third] = await Promise.all([
    resolveLoginPath({ shells: [fakeShell], platform: "darwin", timeoutMs: 2_000 }),
    resolveLoginPath({ shells: [fakeShell], platform: "darwin", timeoutMs: 2_000 }),
    resolveLoginPath({ shells: [fakeShell], platform: "darwin", timeoutMs: 2_000 }),
  ]);
  const fourth = await resolveLoginPath({ shells: [fakeShell], platform: "darwin", timeoutMs: 2_000 });

  assert.equal(first, "/opt/custom/bin:/usr/local/bin:/usr/bin");
  assert.equal(second, first);
  assert.equal(third, first);
  assert.equal(fourth, first);
  const invocations = readFileSync(countFile, "utf8").trim().split("\n").length;
  assert.equal(invocations, 1, "expected login shell probe to execute only once");
});

test("resolveLoginPath gracefully falls back on timeout, non-zero exit, missing shell, and Windows", async (t) => {
  const dir = makeTempDir();
  t.after(() => {
    resetLoginPathCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  // Windows never probes
  resetLoginPathCacheForTests();
  assert.equal(await resolveLoginPath({ shells: ["/nonexistent/shell"], platform: "win32" }), undefined);

  // Missing shell
  resetLoginPathCacheForTests();
  assert.equal(await resolveLoginPath({ shells: [join(dir, "missing-shell")], platform: "darwin" }), undefined);

  // Non-zero exit
  const failShell = join(dir, "fail-shell");
  writeExecutable(failShell, "#!/bin/sh\necho /should/ignore\nexit 1\n");
  resetLoginPathCacheForTests();
  assert.equal(await resolveLoginPath({ shells: [failShell], platform: "darwin", timeoutMs: 2_000 }), undefined);

  // Timeout
  const slowShell = join(dir, "slow-shell");
  writeExecutable(slowShell, "#!/bin/sh\nsleep 5\necho /should/timeout\n");
  resetLoginPathCacheForTests();
  const startedAt = Date.now();
  const timedOut = await resolveLoginPath({ shells: [slowShell], platform: "darwin", timeoutMs: 150 });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(timedOut, undefined);
  assert.ok(elapsedMs < 2_000, `expected bounded timeout fallback, got ${elapsedMs}ms`);
});
