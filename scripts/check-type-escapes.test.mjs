#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("./check-type-escapes.mjs", import.meta.url));

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), "type-escapes-"));
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

function run(root) {
  return spawnSync(process.execPath, [script, "--root", root], {
    encoding: "utf8",
    cwd: root,
  });
}

function baseline(root) {
  return JSON.parse(readFileSync(join(root, "scripts/type-escapes-allowlist.json"), "utf8"));
}

test("an existing baseline passes and is left alone", () => {
  const root = fixture({
    "apps/a.ts": "const value = source as unknown as Target;\n",
    "scripts/type-escapes-allowlist.json": JSON.stringify({
      files: { "apps/a.ts": { asUnknownAs: 1, asAny: 0, reason: "fixture" } },
    }),
  });
  try {
    const result = run(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Type escape check passed/);
    assert.equal(baseline(root).files["apps/a.ts"].asUnknownAs, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a new escape fails and names the file and count", () => {
  const root = fixture({
    "apps/a.ts": "const value = source as unknown as Target;\n",
    "apps/b.ts": "const other = source as any;\n",
    "scripts/type-escapes-allowlist.json": JSON.stringify({
      files: { "apps/a.ts": { asUnknownAs: 1, asAny: 0, reason: "fixture" } },
    }),
  });
  try {
    const result = run(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Type escape check failed/);
    assert.match(result.stderr, /apps\/b\.ts: \+1 asAny/);
    // A failing run never rewrites the baseline it compares against.
    assert.equal(baseline(root).files["apps/b.ts"], undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an escape that disappeared lowers the baseline", () => {
  const root = fixture({
    "apps/a.ts": "const value = source;\n",
    "apps/b.ts": "const other = source as any;\n",
    "scripts/type-escapes-allowlist.json": JSON.stringify({
      files: {
        "apps/a.ts": { asUnknownAs: 1, asAny: 0, reason: "fixture" },
        "apps/b.ts": { asUnknownAs: 0, asAny: 1, reason: "fixture" },
      },
    }),
  });
  try {
    const result = run(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Baseline updated/);
    assert.equal(baseline(root).files["apps/a.ts"], undefined);
    assert.equal(baseline(root).files["apps/b.ts"].asAny, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
