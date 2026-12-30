import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { performance } from "node:perf_hooks";
import * as grpc from "@grpc/grpc-js";
import { NodeHostStore, beginTurn, createSession, resolveRipgrepBinary } from "../dist/index.js";
import {
  SMALL_REPO_GREP_MAX_BYTES,
  SMALL_REPO_GREP_MAX_FILES,
  executeWorkspaceSearch,
  invalidateWorkspaceSearchIndex,
} from "../dist/workspace-search.js";

function setupSession(workspace) {
  const dir = mkdtempSync(join(tmpdir(), "loom-grep-diff-state-"));
  const dbPath = join(dir, "host.sqlite");
  const store = new NodeHostStore(dbPath);
  const session = createSession(store, {
    title: "diff",
    projectRoot: workspace,
    mode: "agent",
    modelId: "",
    providerId: "",
    thinkingLevel: "",
    idempotencyKey: "",
    isolated: false,
    configurationJson: "",
  });
  store.db
    .prepare(
      "INSERT INTO capability_grants(id, session_id, project_root, capability, capability_class, revoked, created_at_ms) VALUES (?, ?, ?, 'read', 'workspace.read', 0, ?)",
    )
    .run(store.generateId("cap"), session.id, session.projectRoot, store.nowMs());
  const admission = beginTurn(store, {
    sessionId: session.id,
    runtimeGeneration: 1,
    owner: "test-runtime",
  });
  const baseReq = {
    sessionId: session.id,
    turnId: admission.turnId,
    runtimeGeneration: admission.runtimeGeneration,
    owner: admission.owner,
    leaseToken: admission.leaseToken,
    principal: "agent-runtime",
    toolCallId: "tc-diff-1",
  };
  return { dir, store, baseReq };
}

function normalizeMatches(result) {
  return [...result.matches]
    .map((m) => `${m.path}:${m.line}:${m.text}`)
    .sort();
}

test("small-repo indexed Grep matches ripgrep 100% on semantics, sensitivity, symlinks, and binary files", async () => {
  const rg = resolveRipgrepBinary();
  assert.ok(rg.path, "expected ripgrep binary to be available for differential test");

  const workspace = mkdtempSync(join(tmpdir(), "loom-grep-diff-ws-"));
  const outside = mkdtempSync(join(tmpdir(), "loom-grep-diff-out-"));
  const { dir, store, baseReq } = setupSession(workspace);

  try {
    mkdirSync(join(workspace, "src"), { recursive: true });
    for (let i = 0; i < 90; i += 1) {
      const marker = i % 10 === 0 ? "NEEDLE_TOKEN" : "filler";
      writeFileSync(
        join(workspace, "src", `mod_${i}.ts`),
        `export const v${i} = "${marker}";\nexport const n${i} = ${i};\n`,
      );
    }

    // Trailing newline edge case (must not emit spurious trailing empty line match).
    writeFileSync(join(workspace, "src", "trailing.txt"), "alpha\nbeta\n");

    // Binary file with null byte containing NEEDLE_TOKEN must be skipped by both.
    writeFileSync(
      join(workspace, "src", "blob.bin"),
      Buffer.from("NEEDLE_TOKEN\0after-null\n", "utf8"),
    );

    // Sensitive files must be excluded by both; .env.example is allowed.
    writeFileSync(join(workspace, ".env"), "SECRET=NEEDLE_TOKEN\n");
    writeFileSync(join(workspace, ".env.production"), "PROD=NEEDLE_TOKEN\n");
    writeFileSync(join(workspace, ".env.example"), "EXAMPLE=NEEDLE_TOKEN\n");
    writeFileSync(join(workspace, ".npmrc"), "//registry/:_authToken=NEEDLE_TOKEN\n");
    writeFileSync(join(workspace, "server.pem"), "NEEDLE_TOKEN\n");

    // Outside file and escaping symlink must never leak.
    writeFileSync(join(outside, "secret.txt"), "NEEDLE_TOKEN_OUTSIDE\n");
    symlinkSync(join(outside, "secret.txt"), join(workspace, "src", "escape-link.txt"));
    symlinkSync(join(workspace, "src", "mod_0.ts"), join(workspace, "src", "internal-link.ts"));

    // Warm the index via Glob so Grep hits the small-repo fast path.
    invalidateWorkspaceSearchIndex();
    await executeWorkspaceSearch(store, {
      ...baseReq,
      toolName: "Glob",
      argsJson: JSON.stringify({ pattern: "**/*" }),
    });

    const cases = [
      { pattern: "NEEDLE_TOKEN" },
      { pattern: "needle_token", caseInsensitive: true },
      { pattern: "NEEDLE_TOKEN", include: "src/*.ts" },
      { pattern: "alpha|beta", include: "*.txt" },
      { pattern: "^$", include: "src/trailing.txt" },
      { pattern: "NEEDLE_TOKEN_OUTSIDE" },
    ];

    for (const args of cases) {
      const fastResult = await executeWorkspaceSearch(store, {
        ...baseReq,
        toolName: "Grep",
        argsJson: JSON.stringify(args),
      });
      const rgResult = await executeWorkspaceSearch(
        store,
        {
          ...baseReq,
          toolName: "Grep",
          argsJson: JSON.stringify(args),
        },
        { rgBinary: rg.path },
      );
      assert.deepEqual(
        normalizeMatches(fastResult),
        normalizeMatches(rgResult),
        `differential mismatch for ${JSON.stringify(args)}`,
      );
      assert.equal(fastResult.truncated, rgResult.truncated);
    }

    // Escaping symlink direct access must be rejected with PERMISSION_DENIED.
    await assert.rejects(
      () =>
        executeWorkspaceSearch(store, {
          ...baseReq,
          toolName: "Grep",
          argsJson: JSON.stringify({ path: "src/escape-link.txt", pattern: "OUTSIDE" }),
        }),
      (err) => err && err.code === grpc.status.PERMISSION_DENIED,
    );

    // Quick micro-benchmark comparing warm fast path vs explicit rg spawn.
    const iterations = 20;
    const t0 = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      await executeWorkspaceSearch(store, {
        ...baseReq,
        toolName: "Grep",
        argsJson: JSON.stringify({ pattern: "NEEDLE_TOKEN" }),
      });
    }
    const fastAvgMs = (performance.now() - t0) / iterations;

    const t1 = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      await executeWorkspaceSearch(
        store,
        {
          ...baseReq,
          toolName: "Grep",
          argsJson: JSON.stringify({ pattern: "NEEDLE_TOKEN" }),
        },
        { rgBinary: rg.path },
      );
    }
    const rgAvgMs = (performance.now() - t1) / iterations;
    console.log(
      `[bench] small-repo Grep (90 files): fast-path=${fastAvgMs.toFixed(2)}ms vs rg-spawn=${rgAvgMs.toFixed(2)}ms (speedup=${(rgAvgMs / Math.max(fastAvgMs, 0.01)).toFixed(2)}x, limits=${SMALL_REPO_GREP_MAX_FILES} files/${SMALL_REPO_GREP_MAX_BYTES}B)`,
    );
  } finally {
    invalidateWorkspaceSearchIndex();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
