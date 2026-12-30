import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

export const BENCH_TARGETS = [
  { query: "NodeHostStore", expectedPath: "apps/node-host/src/store.ts" },
  { query: "AdaptiveSubagentPool", expectedPath: "packages/agent-runtime/src/subagent-concurrency-pool.ts" },
  { query: "SpeculativeCompactionController", expectedPath: "packages/agent-runtime/src/speculative-compaction.ts" },
  { query: "tryRipgrepSearch", expectedPath: "apps/node-host/src/workspace-search.ts" },
];

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export async function runRepoMapBenchmark(repoRoot = REPO_ROOT, options = {}) {
  const canonicalRoot = realpathSync(repoRoot);
  const maxChars = options.maxChars ?? 6000;
  const iterations = options.iterations ?? 5;

  const nodeHostDist = resolve(REPO_ROOT, "apps/node-host/dist/index.js");
  const {
    buildRepoMap,
    disposeRepoMapIndex,
    getOrBuildRepoMapIndex,
    invalidateRepoMapIndex,
    searchSymbols,
  } = await import(pathToFileURL(nodeHostDist).href);

  invalidateRepoMapIndex(canonicalRoot);
  const memBefore = process.memoryUsage();

  const coldStart = performance.now();
  const coldIndex = await getOrBuildRepoMapIndex({
    canonicalRoot,
    ignoreDefaults: true,
    deadline: Date.now() + 30_000,
  });
  const coldIndexMs = performance.now() - coldStart;
  const memAfter = process.memoryUsage();

  const warmIndexSamples = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    await getOrBuildRepoMapIndex({
      canonicalRoot,
      ignoreDefaults: true,
      deadline: Date.now() + 30_000,
    });
    warmIndexSamples.push(performance.now() - start);
  }

  const repoMapSamples = [];
  let lastMap = null;
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    lastMap = buildRepoMap(coldIndex, {
      canonicalRoot,
      canonicalStart: canonicalRoot,
      maxChars,
    });
    repoMapSamples.push(performance.now() - start);
  }

  const symbolSamples = [];
  const queryResults = [];
  let top1Hits = 0;
  let top3Hits = 0;

  for (const target of BENCH_TARGETS) {
    let result = null;
    const targetSamples = [];
    for (let i = 0; i < iterations; i += 1) {
      const start = performance.now();
      result = searchSymbols(coldIndex, {
        canonicalRoot,
        canonicalStart: canonicalRoot,
        query: target.query,
        limit: 10,
      });
      targetSamples.push(performance.now() - start);
    }
    const qMedian = median(targetSamples);
    symbolSamples.push(qMedian);
    const rank = result.matches.findIndex((m) => m.path === target.expectedPath);
    if (rank === 0) top1Hits += 1;
    if (rank >= 0 && rank < 3) top3Hits += 1;
    queryResults.push({
      query: target.query,
      expectedPath: target.expectedPath,
      hitRank: rank >= 0 ? rank + 1 : null,
      topMatch: result.matches[0]
        ? `${result.matches[0].path}:${result.matches[0].line}`
        : null,
      outputBytes: Buffer.byteLength(result.text, "utf8"),
      medianMs: Number(qMedian.toFixed(3)),
    });
  }

  disposeRepoMapIndex();

  const symbolSearchBytesMedian = Math.round(
    median(queryResults.map((r) => r.outputBytes)),
  );
  // Typical Glob + Grep + Read navigation loop (conservative estimate: 3 turns, ~12 KB raw file excerpt)
  const baselineLoopRounds = 3;
  const baselineLoopBytes = 12_288;

  return {
    repoRoot: canonicalRoot,
    index: {
      fileCount: coldIndex.stats.fileCount,
      symbolCount: coldIndex.stats.symbolCount,
      edgeCount: coldIndex.stats.edgeCount,
      parsedFilesCold: coldIndex.stats.parsedFiles,
      coldIndexMs: Number(coldIndexMs.toFixed(2)),
      warmIndexMedianMs: Number(median(warmIndexSamples).toFixed(2)),
      heapDeltaBytes: memAfter.heapUsed - memBefore.heapUsed,
      rssDeltaBytes: memAfter.rss - memBefore.rss,
    },
    queries: {
      repoMap: {
        maxChars,
        medianMs: Number(median(repoMapSamples).toFixed(3)),
        filesIncluded: lastMap.filesIncluded,
        symbolsIncluded: lastMap.symbolsIncluded,
        outputBytes: Buffer.byteLength(lastMap.text, "utf8"),
      },
      symbolSearch: {
        medianMs: Number(median(symbolSamples).toFixed(3)),
        top1HitRate: top1Hits / BENCH_TARGETS.length,
        top3HitRate: top3Hits / BENCH_TARGETS.length,
        top1Hits,
        top3Hits,
        totalTargets: BENCH_TARGETS.length,
        outputBytesMedian: symbolSearchBytesMedian,
        results: queryResults,
      },
    },
    comparisonVsGlobGrepRead: {
      symbolSearchRounds: 1,
      baselineRounds: baselineLoopRounds,
      roundSavings: `${baselineLoopRounds} -> 1`,
      symbolSearchBytesMedian,
      baselineBytesEstimate: baselineLoopBytes,
      byteReductionPct: Number(
        (((baselineLoopBytes - symbolSearchBytesMedian) / baselineLoopBytes) * 100).toFixed(1),
      ),
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const report = await runRepoMapBenchmark(REPO_ROOT);
  console.log(JSON.stringify(report, null, 2));
}
