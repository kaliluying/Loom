#!/usr/bin/env node
/**
 * Reproducible zero-side-effect baseline benchmark and differential regression harness
 * for the loom-100x-performance program.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  benchCompactionBudget,
  benchConcurrentEventSubscriptions,
  benchJsonSerialization,
  benchLongSessionAround,
  benchShellSpawn,
  benchSqliteAndQueryPlans,
  benchWorkspaceSearch,
  collectHostColdStart,
  runBuiltinDifferentialChecks,
} from "./perf/benchmarks.mjs";
import { assertNoRegression, compareMetricBudgets } from "./perf/differential.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const opts = {
    json: false,
    quick: false,
    skipHostBaseline: false,
    outPath: undefined,
    comparePath: undefined,
    maxRegressionPct: 25,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--quick") opts.quick = true;
    else if (arg === "--skip-host-baseline") opts.skipHostBaseline = true;
    else if (arg === "--out") opts.outPath = argv[++i];
    else if (arg === "--compare") opts.comparePath = argv[++i];
    else if (arg === "--max-regression-pct") opts.maxRegressionPct = Number(argv[++i]);
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

function readEnvironment() {
  const gitSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim();
  return {
    timestamp: new Date().toISOString(),
    gitSha,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    cpuModel: os.cpus()[0]?.model ?? "unknown",
    cpuCores: os.cpus().length,
    totalMemoryGiB: Math.round((os.totalmem() / 1024 ** 3) * 100) / 100,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const jsonIterations = opts.quick ? 5 : 25;
  const sqliteMessages = opts.quick ? 80 : 250;
  const searchFiles = opts.quick ? 80 : 250;
  const warmRuns = opts.quick ? 3 : 5;
  const shellRuns = opts.quick ? 3 : 8;
  const aroundMessages = opts.quick ? 200 : 1_000;
  const aroundSamples = opts.quick ? 6 : 20;
  const coldRuns = opts.quick ? 1 : 3;

  const differentialChecks = runBuiltinDifferentialChecks();
  const metrics = {
    jsonSerialization: benchJsonSerialization({ iterations: jsonIterations }),
    sqlite: benchSqliteAndQueryPlans({ messageCount: sqliteMessages, iterations: opts.quick ? 15 : 50 }),
    workspaceSearch: await benchWorkspaceSearch({ fileCount: searchFiles, warmRuns }),
    shellSpawn: await benchShellSpawn({ runs: shellRuns }),
    longSessionAround: benchLongSessionAround({ messageCount: aroundMessages, samples: aroundSamples }),
    eventSubscriptions: await benchConcurrentEventSubscriptions({ attempted: 20 }),
    compaction: benchCompactionBudget({ messageCount: opts.quick ? 40 : 160, iterations: opts.quick ? 10 : 25 }),
    hostColdStart: opts.skipHostBaseline ? null : await collectHostColdStart({ coldRuns }),
  };

  let comparison = null;
  if (opts.comparePath) {
    const baseline = JSON.parse(readFileSync(resolve(opts.comparePath), "utf8"));
    comparison = compareMetricBudgets(baseline.metrics ?? baseline, metrics, {
      maxRegressionPct: opts.maxRegressionPct,
    });
  }

  const report = {
    schemaVersion: 1,
    environment: readEnvironment(),
    differentialChecks,
    metrics,
    comparison,
  };

  if (opts.outPath) {
    const target = resolve(opts.outPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Loom 100x perf harness @ ${report.environment.gitSha.slice(0, 7)} (${report.environment.nodeVersion})`);
    console.log(`  Differential checks: ok=${report.differentialChecks.ok} (${report.differentialChecks.checks.join(", ")})`);
    console.log(`  JSON cjk_50kb: canonical=${metrics.jsonSerialization.cjk_50kb.canonicalMedianMs}ms, native=${metrics.jsonSerialization.cjk_50kb.nativeMedianMs}ms`);
    console.log(`  SQLite: write=${metrics.sqlite.writeMedianMs}ms, find=${metrics.sqlite.findMessageMedianMs}ms, events_noop=${metrics.sqlite.readEventsNoopMedianMs}ms`);
    console.log(`  Glob: cold=${metrics.workspaceSearch.glob.coldMs}ms, warm=${metrics.workspaceSearch.glob.warmMedianMs}ms, stats=${metrics.workspaceSearch.glob.statSyscallsCold}`);
    console.log(`  Grep: cold=${metrics.workspaceSearch.grep.coldMs}ms, warm=${metrics.workspaceSearch.grep.warmMedianMs}ms, stats=${metrics.workspaceSearch.grep.statSyscallsCold}`);
    console.log(`  Shell spawn: median=${metrics.shellSpawn.medianMs}ms`);
    console.log(`  Long-session around (${metrics.longSessionAround.messageCount} msgs): median=${metrics.longSessionAround.medianMs}ms`);
    console.log(`  Event subscriptions: admitted=${metrics.eventSubscriptions.admitted}/${metrics.eventSubscriptions.attempted}, rejected=${metrics.eventSubscriptions.rejected}`);
    console.log(`  Compaction budget: ratio=${metrics.compaction.autoTriggerRatio}, eval=${metrics.compaction.budgetEvalMedianMs}ms`);
    if (metrics.hostColdStart) {
      console.log(`  Host cold start: median=${metrics.hostColdStart.coldReadinessMs.medianMs}ms`);
    }
  }

  if (comparison) {
    assertNoRegression(comparison);
  }
}

await main();
