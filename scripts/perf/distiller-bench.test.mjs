import assert from "node:assert/strict";
import test from "node:test";
import { runDistillerBenchmark } from "./distiller-bench.mjs";

test("distiller benchmark achieves compression targets, sub-millisecond latency, and 100% critical signal recall", () => {
  const report = runDistillerBenchmark(50);

  assert.equal(report.summary.allSignalsRecalled, true, "expected 100% recall of critical signals");
  assert.equal(report.summary.signalRecallPct, 100);
  assert.ok(
    report.summary.aggregateSavedPct >= 50,
    `expected aggregate byte savings >= 50%, got ${report.summary.aggregateSavedPct}%`,
  );
  assert.ok(
    report.summary.aggregateTokenSavedPct >= 50,
    `expected aggregate token savings >= 50%, got ${report.summary.aggregateTokenSavedPct}%`,
  );

  for (const row of report.results) {
    assert.equal(row.applied, true, `${row.name}: expected distillation to apply`);
    assert.deepEqual(row.missingSignals, [], `${row.name}: missing critical signals`);
    assert.ok(
      row.savedPct >= row.minSavedPct,
      `${row.name}: expected >= ${row.minSavedPct}% saved, got ${row.savedPct}%`,
    );
    assert.ok(
      row.latencyP95Us < 1_000,
      `${row.name}: expected P95 < 1000us (1ms), got ${row.latencyP95Us}us`,
    );
  }
});
