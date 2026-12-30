import { fileURLToPath } from "node:url";
import { distillCliOutput } from "../../apps/node-host/dist/cli-output-distiller.js";

function estimateTokens(text) {
  return Math.ceil(text.length / 4);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function buildDistillerCorpora() {
  // 1. Large vitest run with 2 failures, assertion diffs, and stack frames
  const vitestPass = Array.from(
    { length: 180 },
    (_, i) => ` ✓ packages/core/src/feature_${i}.test.ts > verifies behavior ${i} (${(i % 17) + 2}ms)`,
  );
  const vitestText = [
    " RUN  v2.1.8 /workspace/loom",
    ...vitestPass,
    " ❯ packages/core/src/budget.test.ts (2 tests | 1 failed) 48ms",
    "   ✓ packages/core/src/budget.test.ts > baseline budget check 3ms",
    "   × packages/core/src/budget.test.ts > enforces token cap on huge output 45ms",
    "     → expected 4200 to be less than or equal to 2048",
    " FAIL  packages/core/src/budget.test.ts > enforces token cap on huge output",
    "AssertionError: expected 4200 to be less than or equal to 2048",
    " ❯ packages/core/src/budget.test.ts:57:16",
    "    at verifyTokenCap (packages/core/src/budget.ts:24:9)",
    " FAIL  packages/core/src/replay.test.ts > preserves idempotent artifact handle",
    "AssertionError: expected 'artifact_missing' to match /^artifact_[0-9a-f]{32}$/",
    " ❯ packages/core/src/replay.test.ts:103:12",
    "    at assertReplayParity (packages/core/src/replay.ts:41:7)",
    " Test Files  2 failed | 180 passed (182)",
    "      Tests  2 failed | 181 passed (183)",
    "   Duration  4.18s",
  ].join("\n");

  // 2. Large node --test run with failure & AssertionError
  const nodePass = Array.from({ length: 150 }, (_, i) => `ok ${i + 1} - handles request case #${i}`);
  const nodeTestText = [
    "TAP version 13",
    ...nodePass,
    "not ok 151 - rejects expired lease token during ExecuteTool",
    "  ---",
    "  duration_ms: 14.23",
    "  location: 'apps/node-host/test/shell.test.mjs:184:1'",
    "  failureType: 'testCodeFailure'",
    "  error: 'Expected values to be strictly equal: 2 !== 9'",
    "  code: 'ERR_ASSERTION'",
    "  stack: |-",
    "    TestContext.<anonymous> (apps/node-host/test/shell.test.mjs:192:10)",
    "  ...",
    "# tests 151",
    "# suites 0",
    "# pass 150",
    "# fail 1",
    "# duration_ms 912.4",
  ].join("\n");

  // 3. Large git diff with long unchanged context blocks
  const ctxLines = (tag, count) =>
    Array.from({ length: count }, (_, i) => `  const ${tag}_${i} = computeStep(${i}, state); // unchanged context line`);
  const gitDiffText = [
    "diff --git a/apps/node-host/src/shell.ts b/apps/node-host/src/shell.ts",
    "index 1111111111..2222222222 100644",
    "--- a/apps/node-host/src/shell.ts",
    "+++ b/apps/node-host/src/shell.ts",
    "@@ -10,45 +10,47 @@",
    ...ctxLines("pre", 25),
    "-const rawOutput = outcome.content;",
    "+const distilled = distillShellContent(args.command, outcome.content);",
    "+const shouldPersist = distilled.applied || totalOutputBytes > THRESHOLD;",
    ...ctxLines("mid", 30),
    "-return { status: outcome.status, content: rawOutput };",
    "+return { status: outcome.status, content: deliveredContent, artifact };",
    ...ctxLines("post", 25),
    "diff --git a/apps/node-host/src/index.ts b/apps/node-host/src/index.ts",
    "index 3333333333..4444444444 100644",
    "--- a/apps/node-host/src/index.ts",
    "+++ b/apps/node-host/src/index.ts",
    "@@ -380,30 +380,33 @@",
    ...ctxLines("idx", 22),
    "+export { distillCliOutput, distillShellContent } from './cli-output-distiller.js';",
    ...ctxLines("idxEnd", 20),
  ].join("\n");

  // 4. git status with many modified/untracked files + hints
  const gitStatusText = [
    "On branch feat/cli-distiller",
    "Your branch is up to date with 'origin/feat/cli-distiller'.",
    "",
    "Changes to be committed:",
    '  (use "git restore --staged <file>..." to unstage)',
    "\tnew file:   apps/node-host/src/cli-output-distiller.ts",
    "",
    "Changes not staged for commit:",
    '  (use "git add <file>..." to update what will be committed)',
    '  (use "git restore <file>..." to discard changes in working directory)',
    ...Array.from({ length: 75 }, (_, i) => `\tmodified:   packages/runtime/src/handler_${i}.ts`),
    "",
    "Untracked files:",
    '  (use "git add <file>..." to include in what will be committed)',
    ...Array.from({ length: 45 }, (_, i) => `\tscripts/tmp/artifact_note_${i}.md`),
  ].join("\n");

  // 5. git log with verbose multi-line commit blocks
  const gitLogText = Array.from({ length: 40 }, (_, i) => [
    `commit ${String(i).padStart(40, "c")}`,
    "Author: Loom Maintainer <maintainer@loom.dev>",
    `Date:   Wed Dec 30 12:${String(i % 60).padStart(2, "0")}:00 2026 +0800`,
    "",
    `    feat(host): optimize execution pipeline step ${i}`,
    "",
  ].join("\n")).join("\n");

  // 6. tsc + pnpm build mixed noise & diagnostics
  const buildNoise = Array.from(
    { length: 200 },
    (_, i) => `\x1b[32mtransforming (${i})\x1b[0m packages/desktop/src/components/view_${i}.tsx`,
  );
  const buildLintText = [
    "> @loom/desktop@0.1.0 build",
    "vite v7.3.6 building for production...",
    ...buildNoise,
    "apps/node-host/src/shell.ts:294:18 - error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.",
    "  294   const x = check(input);",
    "                        ~~~~~",
    "packages/agent-runtime/src/budget.ts:44:7 - error TS2322: Type 'null' is not assignable to type 'string'.",
    "apps/desktop/src/panel.tsx:18:10 - warning: Unused variable 'oldFlag'",
    "Found 2 errors in 2 files.",
  ].join("\n");

  // 7. ls -la with 250+ files & directories
  const lsText = [
    "total 4096",
    ...Array.from(
      { length: 245 },
      (_, i) => `-rw-r--r--@ 1 developer staff   8192 Dec 30 15:10 module_${String(i).padStart(3, "0")}.ts`,
    ),
    ...Array.from(
      { length: 10 },
      (_, i) => `drwxr-xr-x@ 4 developer staff    128 Dec 30 15:10 subdir_${String(i).padStart(2, "0")}`,
    ),
  ].join("\n");

  return [
    {
      name: "vitest",
      command: "pnpm vitest run",
      text: vitestText,
      exitCode: 1,
      minSavedPct: 50,
      requiredSignals: [
        "FAIL  packages/core/src/budget.test.ts > enforces token cap on huge output",
        "AssertionError: expected 4200 to be less than or equal to 2048",
        "packages/core/src/budget.test.ts:57:16",
        "at verifyTokenCap (packages/core/src/budget.ts:24:9)",
        "FAIL  packages/core/src/replay.test.ts > preserves idempotent artifact handle",
        "packages/core/src/replay.test.ts:103:12",
        "Test Files  2 failed | 180 passed (182)",
        "Tests  2 failed | 181 passed (183)",
      ],
    },
    {
      name: "node-test",
      command: "node --test apps/node-host/test/*.test.mjs",
      text: nodeTestText,
      exitCode: 1,
      minSavedPct: 50,
      requiredSignals: [
        "not ok 151 - rejects expired lease token during ExecuteTool",
        "apps/node-host/test/shell.test.mjs:184:1",
        "Expected values to be strictly equal: 2 !== 9",
        "ERR_ASSERTION",
        "apps/node-host/test/shell.test.mjs:192:10",
        "# tests 151",
        "# pass 150",
        "# fail 1",
      ],
    },
    {
      name: "git-diff",
      command: "git diff",
      text: gitDiffText,
      exitCode: 0,
      minSavedPct: 50,
      requiredSignals: [
        "diff --git a/apps/node-host/src/shell.ts b/apps/node-host/src/shell.ts",
        "-const rawOutput = outcome.content;",
        "+const distilled = distillShellContent(args.command, outcome.content);",
        "+const shouldPersist = distilled.applied || totalOutputBytes > THRESHOLD;",
        "-return { status: outcome.status, content: rawOutput };",
        "+return { status: outcome.status, content: deliveredContent, artifact };",
        "export { distillCliOutput, distillShellContent } from './cli-output-distiller.js';",
      ],
    },
    {
      name: "git-status",
      command: "git status",
      text: gitStatusText,
      exitCode: 0,
      minSavedPct: 50,
      requiredSignals: [
        "apps/node-host/src/cli-output-distiller.ts",
        "packages/runtime/src/:",
        "handler_0.ts",
        "handler_74.ts",
        "scripts/tmp/:",
        "artifact_note_0.md",
        "artifact_note_44.md",
      ],
    },
    {
      name: "git-log",
      command: "git log -n 40",
      text: gitLogText,
      exitCode: 0,
      minSavedPct: 40,
      requiredSignals: [
        "feat(host): optimize execution pipeline step 0",
        "feat(host): optimize execution pipeline step 39",
      ],
    },
    {
      name: "tsc-build",
      command: "pnpm build",
      text: buildLintText,
      exitCode: 2,
      minSavedPct: 60,
      requiredSignals: [
        "apps/node-host/src/shell.ts:294:18 - error TS2345",
        "packages/agent-runtime/src/budget.ts:44:7 - error TS2322",
        "apps/desktop/src/panel.tsx:18:10 - warning: Unused variable 'oldFlag'",
        "Found 2 errors in 2 files.",
      ],
    },
    {
      name: "ls-la",
      command: "ls -la",
      text: lsText,
      exitCode: 0,
      minSavedPct: 60,
      requiredSignals: [
        "module_000.ts",
        "module_244.ts",
        "subdir_00/",
        "subdir_09/",
        "255 entries",
      ],
    },
  ];
}

export function runDistillerBenchmark(iterations = 200) {
  const corpora = buildDistillerCorpora();
  const results = [];
  let totalOrigBytes = 0;
  let totalDistBytes = 0;
  let totalOrigTokens = 0;
  let totalDistTokens = 0;
  let totalSignals = 0;
  let recalledSignals = 0;

  for (const corpus of corpora) {
    // Warmup
    for (let i = 0; i < 10; i += 1) {
      distillCliOutput(corpus.command, corpus.text);
    }

    const latenciesUs = [];
    let last = null;
    for (let i = 0; i < iterations; i += 1) {
      const start = performance.now();
      last = distillCliOutput(corpus.command, corpus.text);
      latenciesUs.push((performance.now() - start) * 1_000);
    }
    latenciesUs.sort((a, b) => a - b);

    const missingSignals = corpus.requiredSignals.filter((sig) => !last.text.includes(sig));
    totalSignals += corpus.requiredSignals.length;
    recalledSignals += corpus.requiredSignals.length - missingSignals.length;

    const origTokens = estimateTokens(corpus.text);
    const distTokens = estimateTokens(last.text);
    const tokenSavedPct =
      origTokens > 0 ? Math.round(((origTokens - distTokens) / origTokens) * 1000) / 10 : 0;

    totalOrigBytes += last.originalBytes;
    totalDistBytes += last.distilledBytes;
    totalOrigTokens += origTokens;
    totalDistTokens += distTokens;

    results.push({
      name: corpus.name,
      family: last.family,
      exitCode: corpus.exitCode,
      applied: last.applied,
      originalBytes: last.originalBytes,
      distilledBytes: last.distilledBytes,
      savedPct: last.savedPct,
      originalTokensEst: origTokens,
      distilledTokensEst: distTokens,
      tokenSavedPct,
      latencyP50Us: Math.round(percentile(latenciesUs, 50) * 10) / 10,
      latencyP95Us: Math.round(percentile(latenciesUs, 95) * 10) / 10,
      signalsTotal: corpus.requiredSignals.length,
      signalsRecalled: corpus.requiredSignals.length - missingSignals.length,
      missingSignals,
      minSavedPct: corpus.minSavedPct,
    });
  }

  const aggregateSavedPct =
    totalOrigBytes > 0
      ? Math.round(((totalOrigBytes - totalDistBytes) / totalOrigBytes) * 1000) / 10
      : 0;
  const aggregateTokenSavedPct =
    totalOrigTokens > 0
      ? Math.round(((totalOrigTokens - totalDistTokens) / totalOrigTokens) * 1000) / 10
      : 0;

  return {
    iterations,
    results,
    summary: {
      totalOriginalBytes: totalOrigBytes,
      totalDistilledBytes: totalDistBytes,
      aggregateSavedPct,
      totalOriginalTokensEst: totalOrigTokens,
      totalDistilledTokensEst: totalDistTokens,
      aggregateTokenSavedPct,
      signalRecallPct: totalSignals > 0 ? Math.round((recalledSignals / totalSignals) * 1000) / 10 : 100,
      allSignalsRecalled: recalledSignals === totalSignals,
    },
  };
}

function printHumanReport(report) {
  console.log(`CLI Output Distiller Benchmark (${report.iterations} iterations/corpus)`);
  console.log("------------------------------------------------------------------------------------------------");
  console.log(
    "Corpus".padEnd(12),
    "Orig B".padStart(8),
    "Dist B".padStart(8),
    "Saved%".padStart(8),
    "Tok Orig".padStart(9),
    "Tok Dist".padStart(9),
    "P50 us".padStart(9),
    "P95 us".padStart(9),
    "Recall".padStart(8),
  );
  for (const r of report.results) {
    console.log(
      r.name.padEnd(12),
      String(r.originalBytes).padStart(8),
      String(r.distilledBytes).padStart(8),
      `${r.savedPct.toFixed(1)}%`.padStart(8),
      String(r.originalTokensEst).padStart(9),
      String(r.distilledTokensEst).padStart(9),
      String(r.latencyP50Us).padStart(9),
      String(r.latencyP95Us).padStart(9),
      `${r.signalsRecalled}/${r.signalsTotal}`.padStart(8),
    );
  }
  console.log("------------------------------------------------------------------------------------------------");
  console.log(
    `AGGREGATE: ${report.summary.totalOriginalBytes}B -> ${report.summary.totalDistilledBytes}B ` +
      `(saved ${report.summary.aggregateSavedPct}% bytes, ${report.summary.aggregateTokenSavedPct}% est tokens), ` +
      `signal recall ${report.summary.signalRecallPct}%`,
  );
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const json = process.argv.includes("--json");
  const report = runDistillerBenchmark(200);
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanReport(report);
  }
  const failures = report.results.filter(
    (r) => !r.applied || r.missingSignals.length > 0 || r.savedPct < r.minSavedPct,
  );
  if (failures.length > 0) {
    console.error("Benchmark assertions failed:", failures.map((f) => f.name).join(", "));
    process.exitCode = 1;
  }
}
