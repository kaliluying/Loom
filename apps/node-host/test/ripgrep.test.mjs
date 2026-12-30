import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  LOOM_RG_PATH_ENV,
  resolveRipgrepBinary,
  rewriteAsarPath,
} from "../dist/ripgrep.js";

function makeFakeExecutable(dir, name = "rg", content = "#!/bin/sh\necho fake-rg\n") {
  const filePath = join(dir, name);
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
}

test("rewriteAsarPath converts app.asar segments to app.asar.unpacked without corrupting already-unpacked paths", () => {
  assert.equal(
    rewriteAsarPath("/Applications/loom.app/Contents/Resources/app.asar/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg"),
    "/Applications/loom.app/Contents/Resources/app.asar.unpacked/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg",
  );
  assert.equal(
    rewriteAsarPath("/Applications/loom.app/Contents/Resources/app.asar.unpacked/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg"),
    "/Applications/loom.app/Contents/Resources/app.asar.unpacked/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg",
  );
  assert.equal(
    rewriteAsarPath("C:\\app\\resources\\app.asar\\node_modules\\@vscode\\ripgrep-win32-x64\\bin\\rg.exe"),
    "C:\\app\\resources\\app.asar.unpacked\\node_modules\\@vscode\\ripgrep-win32-x64\\bin\\rg.exe",
  );
  assert.equal(
    rewriteAsarPath("/plain/path/to/my-app.asar-file/rg"),
    "/plain/path/to/my-app.asar-file/rg",
  );
});

test("bundled @vscode/ripgrep binary resolves, exists, and executes --version", () => {
  const resolved = resolveRipgrepBinary({ env: {} });
  assert.equal(resolved.source, "bundled");
  assert.ok(resolved.path, "expected bundled rg path");
  const versionRun = spawnSync(resolved.path, ["--version"], { encoding: "utf8" });
  assert.equal(versionRun.status, 0, versionRun.stderr);
  assert.match(versionRun.stdout, /^ripgrep\s+\d+\.\d+\.\d+/);
});

test("LOOM_RG_PATH overrides bundled rg when valid and executable", () => {
  const dir = mkdtempSync(join(tmpdir(), "loom-rg-env-"));
  try {
    const fakeRg = makeFakeExecutable(dir, "custom-rg");
    const resolved = resolveRipgrepBinary({
      env: { [LOOM_RG_PATH_ENV]: fakeRg },
    });
    assert.deepEqual(resolved, { path: fakeRg, source: "env" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LOOM_RG_PATH empty string or disable sentinels disable ripgrep cleanly", () => {
  for (const sentinel of ["", "   ", "0", "false", "none", "disabled", "off", "FALSE"]) {
    const resolved = resolveRipgrepBinary({
      env: { [LOOM_RG_PATH_ENV]: sentinel },
    });
    assert.deepEqual(resolved, { path: null, source: "none" }, `sentinel=${JSON.stringify(sentinel)}`);
  }
});

test("falls back from invalid env and invalid bundled path to system PATH rg", () => {
  const dir = mkdtempSync(join(tmpdir(), "loom-rg-system-"));
  try {
    const systemRg = makeFakeExecutable(dir, "rg");
    const resolved = resolveRipgrepBinary({
      env: {
        [LOOM_RG_PATH_ENV]: join(dir, "missing-env-rg"),
        PATH: dir,
      },
      getBundledPath: () => join(dir, "missing-bundled-rg"),
    });
    assert.deepEqual(resolved, { path: systemRg, source: "system" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("returns source none when env, bundled, and system rg are all unavailable", () => {
  const dir = mkdtempSync(join(tmpdir(), "loom-rg-none-"));
  try {
    const resolved = resolveRipgrepBinary({
      env: {
        [LOOM_RG_PATH_ENV]: join(dir, "missing-env-rg"),
        PATH: dir,
      },
      getBundledPath: () => join(dir, "missing-bundled-rg"),
    });
    assert.deepEqual(resolved, { path: null, source: "none" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rewrites app.asar bundled path before checking executability", () => {
  const asarPath =
    "/Applications/loom.app/Contents/Resources/app.asar/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg";
  const expectedUnpacked =
    "/Applications/loom.app/Contents/Resources/app.asar.unpacked/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg";
  const checked = [];
  const resolved = resolveRipgrepBinary({
    env: {},
    getBundledPath: () => asarPath,
    isExecutable: (candidate) => {
      checked.push(candidate);
      return candidate === expectedUnpacked;
    },
  });
  assert.deepEqual(resolved, { path: expectedUnpacked, source: "bundled" });
  assert.deepEqual(checked, [expectedUnpacked]);
});

test("explicitBinary missing returns none instead of silently using another rg", () => {
  const resolved = resolveRipgrepBinary({
    explicitBinary: "definitely-missing-rg-binary-loom-test",
    env: process.env,
  });
  assert.deepEqual(resolved, { path: null, source: "none" });
});

test("disableRipgrep flag forces source none", () => {
  const resolved = resolveRipgrepBinary({
    disableRipgrep: true,
    env: process.env,
  });
  assert.deepEqual(resolved, { path: null, source: "none" });
});
