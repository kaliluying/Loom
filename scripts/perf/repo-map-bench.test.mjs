import assert from "node:assert/strict";
import test from "node:test";
import { BENCH_TARGETS, runRepoMapBenchmark } from "./repo-map-bench.mjs";

test("repo-map benchmark indexes Loom repository and hits target definitions in Top-1", async () => {
  const report = await runRepoMapBenchmark(undefined, { iterations: 3, maxChars: 6000 });

  assert.ok(report.index.fileCount > 500, `expected >500 indexed source files, got ${report.index.fileCount}`);
  assert.ok(report.index.symbolCount > 2000, `expected >2000 symbols, got ${report.index.symbolCount}`);
  assert.ok(report.index.edgeCount > 500, `expected >500 import edges, got ${report.index.edgeCount}`);
  assert.equal(typeof report.index.coldIndexMs, "number");
  assert.equal(typeof report.index.warmIndexMedianMs, "number");
  assert.ok(report.queries.repoMap.outputBytes <= 6000);
  assert.ok(report.queries.repoMap.filesIncluded > 0);

  assert.equal(report.queries.symbolSearch.totalTargets, BENCH_TARGETS.length);
  assert.equal(
    report.queries.symbolSearch.top1HitRate,
    1,
    `expected 100% Top-1 hit rate, got ${JSON.stringify(report.queries.symbolSearch.results)}`,
  );
  assert.equal(report.queries.symbolSearch.top3HitRate, 1);
  assert.ok(report.comparisonVsGlobGrepRead.byteReductionPct > 0);
});
