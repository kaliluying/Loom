import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import {
  assertIdempotencyHashEqual,
  assertJsonCanonicalEquivalent,
  assertNoRegression,
  assertSensitivePathEquivalence,
  assertShellOutcomeEquivalent,
  assertSymlinkRejectionEquivalent,
  compareMetricBudgets,
  compareSearchOutputs,
} from "./differential.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "../..");

test("assertIdempotencyHashEqual passes on identical hashes and throws on mismatch", () => {
  assert.doesNotThrow(() => assertIdempotencyHashEqual("abc123", "abc123", "hash"));
  assert.throws(
    () => assertIdempotencyHashEqual("abc123", "def456", "hash"),
    /idempotency hash mismatch/i,
  );
});

test("assertJsonCanonicalEquivalent detects canonical serialization drift", () => {
  const payload = { b: "中文", a: [1, { z: true, y: null }] };
  const ref = (value) => JSON.stringify(value);
  assert.doesNotThrow(() => assertJsonCanonicalEquivalent(ref, ref, payload, "same"));
  assert.throws(
    () =>
      assertJsonCanonicalEquivalent(
        () => '{"a":1,"b":"\\u4e2d\\u6587"}',
        () => '{"a":1,"b":"中文"}',
        payload,
        "cjk",
      ),
    /canonical JSON mismatch/i,
  );
});

test("assertSensitivePathEquivalence catches policy drift across candidate paths", () => {
  const paths = ["/repo/.env", "/repo/.env.example", "/repo/src/index.ts"];
  const baseline = (p) => p.endsWith("/.env");
  assert.doesNotThrow(() => assertSensitivePathEquivalence(baseline, baseline, paths));
  assert.throws(
    () => assertSensitivePathEquivalence(baseline, () => false, paths),
    /sensitive path decision mismatch/i,
  );
});

test("assertSymlinkRejectionEquivalent and assertShellOutcomeEquivalent enforce parity", () => {
  assert.doesNotThrow(() =>
    assertSymlinkRejectionEquivalent(
      { rejected: true, code: "PERMISSION_DENIED" },
      { rejected: true, code: "PERMISSION_DENIED" },
      "escape",
    ),
  );
  assert.throws(
    () =>
      assertSymlinkRejectionEquivalent(
        { rejected: true, code: "PERMISSION_DENIED" },
        { rejected: false, code: "" },
        "escape",
      ),
    /symlink rejection mismatch/i,
  );

  assert.doesNotThrow(() =>
    assertShellOutcomeEquivalent(
      { status: "succeeded", errorCode: "", stdout: "ok\n", stderr: "" },
      { status: "succeeded", errorCode: "", stdout: "ok\n", stderr: "" },
      "echo",
    ),
  );
  assert.throws(
    () =>
      assertShellOutcomeEquivalent(
        { status: "succeeded", errorCode: "", stdout: "ok\n", stderr: "" },
        { status: "failed", errorCode: "TOOL_FAILED", stdout: "ok\n", stderr: "err" },
        "echo",
      ),
    /shell outcome mismatch/i,
  );
});

test("compareSearchOutputs ignores order only when requested and catches missing matches", () => {
  assert.doesNotThrow(() =>
    compareSearchOutputs(["a.ts", "b.ts"], ["a.ts", "b.ts"], "glob"),
  );
  assert.throws(
    () => compareSearchOutputs(["a.ts", "b.ts"], ["a.ts"], "glob"),
    /search output mismatch/i,
  );
});

test("compareMetricBudgets reports latency regressions and assertNoRegression throws", () => {
  const baseline = {
    jsonSerialization: {
      ascii_1kb: { canonicalMedianMs: 1.0 },
    },
    longSessionAround: {
      medianMs: 10.0,
    },
  };
  const okCandidate = {
    jsonSerialization: {
      ascii_1kb: { canonicalMedianMs: 0.8 },
    },
    longSessionAround: {
      medianMs: 11.0,
    },
  };
  const badCandidate = {
    jsonSerialization: {
      ascii_1kb: { canonicalMedianMs: 2.5 },
    },
    longSessionAround: {
      medianMs: 10.2,
    },
  };

  const pass = compareMetricBudgets(baseline, okCandidate, { maxRegressionPct: 20 });
  assert.equal(pass.ok, true);
  assert.equal(pass.regressions.length, 0);
  assert.doesNotThrow(() => assertNoRegression(pass));

  const fail = compareMetricBudgets(baseline, badCandidate, { maxRegressionPct: 20 });
  assert.equal(fail.ok, false);
  assert.equal(fail.regressions.length, 1);
  assert.throws(() => assertNoRegression(fail), /regression/i);
});

test("bench-perf-harness CLI emits structured baseline metrics and exits non-zero on regression", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "loom-perf-harness-test-"));
  const baselinePath = join(scratch, "baseline.json");
  const regressedPath = join(scratch, "regressed.json");
  try {
    const cliPath = resolve(REPO_ROOT, "scripts/bench-perf-harness.mjs");
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--experimental-strip-types",
        cliPath,
        "--quick",
        "--json",
        "--skip-host-baseline",
        "--out",
        baselinePath,
      ],
      { cwd: REPO_ROOT, maxBuffer: 8 * 1024 * 1024 },
    );

    assert.equal(existsSync(baselinePath), true);
    const report = JSON.parse(readFileSync(baselinePath, "utf8"));
    assert.deepStrictEqual(JSON.parse(stdout), report);
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.differentialChecks.ok, true);

    // JSON serialization matrix: ASCII & CJK at 1 KB / 50 KB / 500 KB
    for (const key of [
      "ascii_1kb",
      "ascii_50kb",
      "ascii_500kb",
      "cjk_1kb",
      "cjk_50kb",
      "cjk_500kb",
    ]) {
      assert.ok(report.metrics.jsonSerialization[key], `missing jsonSerialization.${key}`);
      assert.equal(typeof report.metrics.jsonSerialization[key].canonicalMedianMs, "number");
      assert.equal(typeof report.metrics.jsonSerialization[key].nativeBytes, "number");
    }

    // SQLite & query plans
    assert.ok(report.metrics.sqlite.queryPlans.findSessionMessageRow.length > 0);
    assert.ok(report.metrics.sqlite.queryPlans.upsertTurnMessage.length > 0);
    assert.ok(report.metrics.sqlite.queryPlans.around.length > 0);

    // Workspace search cold/warm + stat counts
    assert.equal(typeof report.metrics.workspaceSearch.glob.coldMs, "number");
    assert.equal(typeof report.metrics.workspaceSearch.glob.warmMedianMs, "number");
    assert.equal(typeof report.metrics.workspaceSearch.glob.statSyscallsCold, "number");
    assert.equal(typeof report.metrics.workspaceSearch.grep.coldMs, "number");

    // Shell spawn latency
    assert.equal(typeof report.metrics.shellSpawn.medianMs, "number");

    // Long-session around lookup latency
    assert.equal(typeof report.metrics.longSessionAround.medianMs, "number");

    // Concurrent event subscriptions
    assert.equal(typeof report.metrics.eventSubscriptions.admitted, "number");
    assert.equal(typeof report.metrics.eventSubscriptions.rejected, "number");

    // Compaction budget metadata & latency
    assert.equal(typeof report.metrics.compaction.autoTriggerRatio, "number");
    assert.equal(typeof report.metrics.compaction.budgetEvalMedianMs, "number");

    // Synthetic regression comparison must exit non-zero
    const artificiallyFaster = structuredClone(report);
    artificiallyFaster.metrics.jsonSerialization.cjk_50kb.canonicalMedianMs = 0.01;
    artificiallyFaster.metrics.longSessionAround.medianMs = 0.01;
    writeFileSync(regressedPath, `${JSON.stringify(artificiallyFaster, null, 2)}\n`, "utf8");

    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          [
            "--experimental-strip-types",
            cliPath,
            "--quick",
            "--json",
            "--skip-host-baseline",
            "--compare",
            regressedPath,
            "--max-regression-pct",
            "5",
          ],
          { cwd: REPO_ROOT, maxBuffer: 8 * 1024 * 1024 },
        ),
      (error) => error && typeof error.code === "number" && error.code !== 0,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
