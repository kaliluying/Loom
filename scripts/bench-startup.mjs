#!/usr/bin/env node
/**
 * Measure end-to-end Electron startup latency across every main + renderer stage.
 *
 * Usage:
 *   node scripts/bench-startup.mjs [--runs 3] [--profile-dir /path] [--json]
 *
 * Prereqs: `pnpm --filter @loom/shared build && pnpm --filter @loom/desktop build`
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  createTempDataDir,
  repositoryRoot,
  resolveElectronBinary,
} from "./e2e/boot.mjs";

const args = process.argv.slice(2);
function readArg(flag, fallback) {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return fallback;
  return args[idx + 1];
}

const runs = Math.max(1, Number.parseInt(readArg("--runs", "3"), 10) || 3);
const explicitProfileDir = readArg("--profile-dir", "");
const emitJson = args.includes("--json");
const timeoutMs = Math.max(
  10_000,
  Number.parseInt(readArg("--timeout-ms", "45000"), 10) || 45_000,
);

const root = repositoryRoot();
const { appDir, electronBinary } = resolveElectronBinary(root);

if (!existsSync(join(appDir, "out/main/index.js"))) {
  console.error("desktop app not built. Run: pnpm --filter @loom/desktop build");
  process.exit(1);
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function mean(values) {
  if (values.length === 0) return null;
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

function fmt(value) {
  return typeof value === "number" && Number.isFinite(value)
    ? `${value.toFixed(1)}ms`
    : "-";
}

async function runOnce(index) {
  const tempRoot = explicitProfileDir ? null : createTempDataDir("loom-bench-");
  const dataDir = explicitProfileDir || join(tempRoot, "data");
  const fixtureHome = tempRoot ? join(tempRoot, "home") : process.env.HOME;
  if (tempRoot) {
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(fixtureHome, { recursive: true });
  }

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const spawnAt = performance.now();
  const child = spawn(electronBinary, ["."], {
    cwd: appDir,
    env: {
      ...env,
      ...(fixtureHome ? { HOME: fixtureHome, USERPROFILE: fixtureHome } : {}),
      LOOM_DATA_DIR: dataDir,
      LOOM_STARTUP_PROFILE: "1",
      LOOM_STARTUP_PROFILE_QUIT: "1",
      ELECTRON_RENDERER_URL: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    return await new Promise((resolve, reject) => {
      let report = null;
      let outputTail = "";
      const pendingLines = new Map();
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`run ${index + 1} timed out after ${timeoutMs}ms\n${outputTail.slice(-1200)}`));
      }, timeoutMs);

      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (buf) => {
          const text = String(buf);
          outputTail = (outputTail + text).slice(-4000);
          const lines = `${pendingLines.get(stream) ?? ""}${text}`.split(/\r?\n/);
          pendingLines.set(stream, lines.pop());
          for (const line of lines) {
            if (!line.startsWith("STARTUP_PROFILE ")) continue;
            try {
              report = JSON.parse(line.slice("STARTUP_PROFILE ".length));
            } catch {
              // ignore malformed line
            }
          }
        });
      }

      child.on("close", (code) => {
        clearTimeout(timer);
        const wallMs = Math.round((performance.now() - spawnAt) * 10) / 10;
        if (!report) {
          reject(
            new Error(
              `run ${index + 1} exited with code ${code} without STARTUP_PROFILE\n${outputTail.slice(-1200)}`,
            ),
          );
          return;
        }
        resolve({ wallMs, report });
      });
    });
  } finally {
    if (tempRoot) {
      try {
        rmSync(tempRoot, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup errors
      }
    }
  }
}

const samples = [];
for (let i = 0; i < runs; i += 1) {
  const sample = await runOnce(i);
  samples.push(sample);
  if (!emitJson) {
    const r = sample.report;
    console.log(
      `[run ${i + 1}/${runs}] entry+${fmt(r.processUptimeAtEntryMs)} | ready-to-show=${fmt(r.totalToReadyToShowMs)} | renderer-ready=${fmt(r.totalToRendererReadyMs)} | splash-done=${fmt(r.totalToSplashDoneMs)} | wall=${fmt(sample.wallMs)}`,
    );
  }
}

const markNames = [];
const spanNames = [];
for (const { report } of samples) {
  for (const m of report.marks) {
    if (!markNames.includes(m.name)) markNames.push(m.name);
  }
  for (const s of report.spans) {
    if (!spanNames.includes(s.name)) spanNames.push(s.name);
  }
}

const markStats = markNames.map((name) => {
  const vals = samples
    .map(({ report }) => report.marks.find((m) => m.name === name)?.atMs)
    .filter((v) => typeof v === "number");
  return {
    name,
    medianMs: median(vals),
    meanMs: mean(vals),
    minMs: Math.min(...vals),
    maxMs: Math.max(...vals),
  };
});

const spanStats = spanNames.map((name) => {
  const matches = samples
    .map(({ report }) => report.spans.find((s) => s.name === name))
    .filter(Boolean);
  const starts = matches.map((s) => s.startMs);
  const durs = matches.map((s) => s.durationMs);
  return {
    name,
    startMedianMs: median(starts),
    durationMedianMs: median(durs),
    durationMeanMs: mean(durs),
    minMs: Math.min(...durs),
    maxMs: Math.max(...durs),
  };
});

const summary = {
  runs,
  profileMode: explicitProfileDir ? "custom" : "clean-temp",
  meta: samples[0]?.report.meta ?? null,
  processUptimeAtEntryMedianMs: median(samples.map((s) => s.report.processUptimeAtEntryMs)),
  readyToShowMedianMs: median(samples.map((s) => s.report.totalToReadyToShowMs).filter((v) => typeof v === "number")),
  rendererReadyMedianMs: median(samples.map((s) => s.report.totalToRendererReadyMs).filter((v) => typeof v === "number")),
  splashDoneMedianMs: median(samples.map((s) => s.report.totalToSplashDoneMs).filter((v) => typeof v === "number")),
  wallMedianMs: median(samples.map((s) => s.wallMs)),
  marks: markStats,
  spans: spanStats,
};

if (emitJson) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log("\n=== Startup Milestones (relative to main.entry) ===");
  console.log("Milestone".padEnd(36), "Median".padStart(10), "Mean".padStart(10), "Min".padStart(10), "Max".padStart(10));
  for (const row of markStats) {
    console.log(
      row.name.padEnd(36),
      fmt(row.medianMs).padStart(10),
      fmt(row.meanMs).padStart(10),
      fmt(row.minMs).padStart(10),
      fmt(row.maxMs).padStart(10),
    );
  }

  console.log("\n=== Startup Spans (sorted by start time) ===");
  console.log(
    "Span".padEnd(36),
    "Start(med)".padStart(12),
    "Dur(med)".padStart(10),
    "Dur(mean)".padStart(10),
    "Min".padStart(10),
    "Max".padStart(10),
  );
  for (const row of spanStats) {
    console.log(
      row.name.padEnd(36),
      fmt(row.startMedianMs).padStart(12),
      fmt(row.durationMedianMs).padStart(10),
      fmt(row.durationMeanMs).padStart(10),
      fmt(row.minMs).padStart(10),
      fmt(row.maxMs).padStart(10),
    );
  }

  console.log("\n=== Summary ===");
  console.log(`Electron spawn -> main.entry: ${fmt(summary.processUptimeAtEntryMedianMs)}`);
  console.log(`main.entry -> window.readyToShow: ${fmt(summary.readyToShowMedianMs)}`);
  console.log(`main.entry -> renderer.ready:     ${fmt(summary.rendererReadyMedianMs)}`);
  console.log(`main.entry -> splashDone:         ${fmt(summary.splashDoneMedianMs)}`);
  console.log(`Total wall (spawn -> quit):       ${fmt(summary.wallMedianMs)}`);
}
