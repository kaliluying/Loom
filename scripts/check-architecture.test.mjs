#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check-architecture.mjs", import.meta.url));

function lines(count, prefix = "export const line") {
  return Array.from({ length: count }, (_, index) => `${prefix}${index} = ${index};`).join("\n") + "\n";
}

function pyLines(count) {
  return Array.from({ length: count }, (_, index) => `LINE_${index} = ${index}`).join("\n") + "\n";
}

function writeFiles(root, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const target = join(root, relPath);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content);
  }
}

function git(root, args) {
  execFileSync("git", args, { cwd: root, stdio: "ignore" });
}

function createRepo(initialFiles, commitFiles = null) {
  const root = mkdtempSync(join(tmpdir(), "check-arch-"));
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.name", "Test"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  writeFiles(root, {
    "apps/desktop/electron/main/index.ts": lines(10),
    "apps/desktop/src/stores/app-store.ts": lines(10),
    ...initialFiles,
  });
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "base"]);
  if (commitFiles) {
    git(root, ["checkout", "-b", "task"]);
    writeFiles(root, commitFiles);
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "task"]);
  }
  return root;
}

function run(root) {
  return spawnSync(process.execPath, [script, "--root", root, "--base", "main"], {
    encoding: "utf8",
    cwd: root,
  });
}

function readHotspots(root) {
  return JSON.parse(readFileSync(join(root, "docs/architecture/hotspots.json"), "utf8"));
}

test("hotspot baseline passes unchanged when file stays at maxLoc", () => {
  const root = createRepo({
    "packages/agent-runtime/src/runtime.ts": lines(900),
    "docs/architecture/hotspots.json": JSON.stringify({
      files: { "packages/agent-runtime/src/runtime.ts": 900 },
    }, null, 2) + "\n",
  });
  try {
    const result = run(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Architecture check passed/);
    assert.equal(readHotspots(root).files["packages/agent-runtime/src/runtime.ts"], 900);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("growing a hotspot past maxLoc fails without rewriting hotspots.json", () => {
  const root = createRepo({
    "packages/agent-runtime/src/runtime.ts": lines(905),
    "docs/architecture/hotspots.json": JSON.stringify({
      files: { "packages/agent-runtime/src/runtime.ts": 900 },
    }, null, 2) + "\n",
  });
  try {
    const result = run(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /hotspot ratchet limit is 900 \(\+5\)/);
    assert.equal(readHotspots(root).files["packages/agent-runtime/src/runtime.ts"], 900);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("shrinking a hotspot lowers its ratchet and removes it upon graduation", () => {
  const root = createRepo({
    "packages/agent-runtime/src/runtime.ts": lines(850),
    "apps/python-host/pi_host/server.py": pyLines(680),
    "docs/architecture/hotspots.json": JSON.stringify({
      files: {
        "apps/python-host/pi_host/server.py": 1100,
        "packages/agent-runtime/src/runtime.ts": 900,
      },
    }, null, 2) + "\n",
  });
  try {
    const result = run(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Hotspot baseline updated/);
    const updated = readHotspots(root).files;
    assert.equal(updated["packages/agent-runtime/src/runtime.ts"], 850);
    assert.equal(updated["apps/python-host/pi_host/server.py"], undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("new Python files over 1000 LOC fail unless allowlisted, while generated agent_host is excluded", () => {
  const root = createRepo(
    {},
    {
      "apps/python-host/pi_host/big_module.py": pyLines(1005),
      "apps/python-host/agent_host/v1/host_pb2.py": pyLines(2000),
    },
  );
  try {
    const result = run(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /apps\/python-host\/pi_host\/big_module\.py \(1005 LOC\)/);
    assert.doesNotMatch(result.stderr, /host_pb2\.py/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
