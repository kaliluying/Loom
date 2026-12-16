#!/usr/bin/env node
/**
 * Repeatable HostControl baseline benchmark across cold readiness, idle/peak memory,
 * RPC latency, concurrent SQLite throughput, and packaged installer size.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import os, { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  bytesToMiB,
  computeLatencyStats,
  computeNumericSummary,
  parseBenchArgs,
} from "./e2e/host-control-bench-stats.mjs";
import { resolveHostLauncher } from "./e2e/host-control-launcher.mts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function gitOutput(args) {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
}

function readRssMiB(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const raw = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const kb = Number.parseInt(raw, 10);
    return Number.isFinite(kb) && kb > 0 ? Math.round((kb / 1024) * 100) / 100 : null;
  } catch (error) {
    // `ps -p <pid>` exits 1 when the child process has already terminated.
    const exited = error && typeof error === "object" && "status" in error && error.status === 1;
    if (!exited) {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`Failed to sample RSS for PID ${pid}: ${detail}`);
    }
    return null;
  }
}

async function directorySizeBytes(targetPath) {
  if (!existsSync(targetPath)) return null;
  const rootInfo = await lstat(targetPath);
  if (rootInfo.isSymbolicLink()) return null;
  if (rootInfo.isFile()) return rootInfo.size;
  if (!rootInfo.isDirectory()) return null;
  let total = 0;
  const pending = [targetPath];
  while (pending.length > 0) {
    const current = pending.pop();
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(fullPath);
      } else if (entry.isFile()) {
        const fileInfo = await lstat(fullPath);
        if (!fileInfo.isSymbolicLink() && fileInfo.isFile()) {
          total += fileInfo.size;
        }
      }
    }
  }
  return total;
}

function readEnvironmentMetadata(launcherName) {
  const pkgJson = JSON.parse(readFileSync(join(repoRoot, "apps/desktop/package.json"), "utf8"));
  const appVersion = String(pkgJson.version ?? "");
  let electronVersion = String(pkgJson.devDependencies?.electron ?? "unknown");
  const installedElectronVersionPath = resolve(
    repoRoot,
    "apps/desktop/node_modules/electron/dist/version",
  );
  if (existsSync(installedElectronVersionPath)) {
    try {
      const installed = readFileSync(installedElectronVersionPath, "utf8").trim();
      if (installed) electronVersion = installed;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`Failed to read installed Electron version: ${detail}`);
    }
  }
  let pythonVersion = null;
  const pythonBin =
    process.env.LOOM_PYTHON_HOST_BIN || resolve(repoRoot, "apps/python-host/.venv/bin/python");
  if (existsSync(pythonBin)) {
    try {
      pythonVersion = execFileSync(pythonBin, ["--version"], { encoding: "utf8" }).trim();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`Failed to query Python version from ${pythonBin}: ${detail}`);
      pythonVersion = null;
    }
  }
  let osProductVersion = os.release();
  if (process.platform === "darwin") {
    try {
      const swName = execFileSync("sw_vers", ["-productName"], { encoding: "utf8" }).trim();
      const swVer = execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim();
      const swBuild = execFileSync("sw_vers", ["-buildVersion"], { encoding: "utf8" }).trim();
      osProductVersion = `${swName} ${swVer} (${swBuild})`;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`Failed to query macOS version via sw_vers: ${detail}`);
    }
  }
  return {
    appVersion,
    environment: {
      timestamp: new Date().toISOString(),
      launcher: launcherName,
      gitSha: gitOutput(["rev-parse", "HEAD"]),
      gitShortSha: gitOutput(["rev-parse", "--short", "HEAD"]),
      gitDirty: gitOutput(["status", "--porcelain"]).length > 0,
      platform: process.platform,
      arch: process.arch,
      osVersion: osProductVersion,
      cpuModel: os.cpus()[0]?.model ?? "unknown",
      cpuCores: os.cpus().length,
      totalMemoryGiB: Math.round((os.totalmem() / 1024 ** 3) * 100) / 100,
      nodeVersion: process.version,
      electronVersion,
      pythonVersion,
    },
  };
}

async function measureColdReadiness(launcher, runs) {
  const samplesMs = [];
  for (let index = 0; index < runs; index += 1) {
    const root = await mkdtemp(join(tmpdir(), "hcb-cold-"));
    let running;
    try {
      const started = performance.now();
      running = await launcher.start({ root });
      await running.client.handshake("electron-main", "loom-bench");
      const health = await running.client.health();
      if (health.status !== "SERVING") {
        throw new Error(`Unexpected Host health status during benchmark: ${health.status}`);
      }
      samplesMs.push(Math.round((performance.now() - started) * 1000) / 1000);
      await running.stop();
      running = undefined;
    } finally {
      await running?.stop().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  }
  return {
    ...computeLatencyStats(samplesMs),
    samplesMs,
  };
}

async function measureWorkloadAndMemory(launcher, options) {
  const root = await mkdtemp(join(tmpdir(), "hcb-work-"));
  const project = join(root, "project");
  let running;
  let samplerTimer;
  const peakSamplesMiB = [];

  try {
    await mkdir(project);
    await writeFile(join(project, "README.md"), "baseline benchmark fixture\n", "utf8");

    running = await launcher.start({ root });
    const { client } = running;
    await client.handshake("electron-main", "loom-bench-work");
    await client.health();

    const idleSamplesMiB = [];
    for (let index = 0; index < 5; index += 1) {
      const rss = readRssMiB(running.pid);
      if (rss !== null) {
        idleSamplesMiB.push(rss);
        peakSamplesMiB.push(rss);
      }
      if (index < 4) await delay(100);
    }

    samplerTimer = setInterval(() => {
      const rss = readRssMiB(running?.pid);
      if (rss !== null) peakSamplesMiB.push(rss);
    }, 50);

    const session = await client.createSession(project, "benchmark rpc session");
    await client.grantCapability(session.id, project, "bench-read");

    for (let warmup = 0; warmup < 10; warmup += 1) {
      await client.health();
      await client.getSession(session.id);
    }

    const rpcOps = [
      ["Health", () => client.health()],
      ["GetSettings", () => client.getSettings()],
      ["GetSession", () => client.getSession(session.id)],
      ["GetSnapshot", () => client.getSnapshot(session.id)],
      [
        "ExecuteTool(Read)",
        (idx) => client.executeRead(session.id, `bench-read-${idx}`, "README.md", `bench-read-${idx}`),
      ],
    ];

    const perOperation = {};
    const combinedSamples = [];
    for (const [label, op] of rpcOps) {
      const opSamples = [];
      for (let index = 0; index < options.rpcSamples; index += 1) {
        const start = performance.now();
        await op(index);
        const elapsed = performance.now() - start;
        opSamples.push(elapsed);
        combinedSamples.push(elapsed);
      }
      perOperation[label] = computeLatencyStats(opSamples);
    }

    const perRunOpsPerSec = [];
    const opsPerWorker = options.sqliteOpsPerWorker;
    const opsPerRun = options.sqliteConcurrency * opsPerWorker;

    for (let runIndex = 0; runIndex < options.sqliteRuns; runIndex += 1) {
      const workerPairs = await Promise.all(
        Array.from({ length: options.sqliteConcurrency }, async (_, workerIndex) => {
          const workerSession = await client.createSession(
            project,
            `sqlite-bench-${runIndex}-${workerIndex}`,
          );
          const workerTurn = await client.beginTurn(
            workerSession.id,
            1,
            "electron-main",
            `sqlite-task-${runIndex}-${workerIndex}`,
          );
          return { workerSession, workerTurn };
        }),
      );
      const started = performance.now();
      await Promise.all(
        workerPairs.map(async ({ workerSession, workerTurn }, workerIndex) => {
          for (let step = 0; step < opsPerWorker; step += 1) {
            const phase = step % 4;
            if (phase === 0) {
              await client.updateState("bench", `k-${runIndex}-${workerIndex}-${step}`, { step });
            } else if (phase === 1) {
              await client.appendMessage({
                sessionId: workerSession.id,
                turnId: workerTurn.turnId,
                message: {
                  id: `msg-${runIndex}-${workerIndex}-${step}`,
                  role: "user",
                  content: `bench payload ${step}`,
                  createdAt: new Date().toISOString(),
                  status: "complete",
                },
              });
            } else if (phase === 2) {
              await client.getSnapshot(workerSession.id);
            } else {
              await client.listSessions();
            }
          }
        }),
      );
      const elapsedSec = (performance.now() - started) / 1000;
      perRunOpsPerSec.push(Math.round((opsPerRun / elapsedSec) * 100) / 100);
    }

    clearInterval(samplerTimer);
    samplerTimer = undefined;
    const finalRss = readRssMiB(running.pid);
    if (finalRss !== null) peakSamplesMiB.push(finalRss);

    await running.stop();
    running = undefined;

    const idleSummary = computeNumericSummary(idleSamplesMiB, 2);
    const throughputSummary = computeNumericSummary(perRunOpsPerSec, 2);

    return {
      memoryMiB: {
        idleSampleCount: idleSummary.sampleCount,
        idleMedianMiB: idleSummary.median,
        idleMinMiB: idleSummary.min,
        idleMaxMiB: idleSummary.max,
        peakSampleCount: peakSamplesMiB.length,
        peakMiB: peakSamplesMiB.length ? Math.max(...peakSamplesMiB) : null,
      },
      rpcLatencyMs: {
        samplesPerOperation: options.rpcSamples,
        aggregate: computeLatencyStats(combinedSamples),
        perOperation,
      },
      sqliteThroughput: {
        runs: options.sqliteRuns,
        concurrency: options.sqliteConcurrency,
        opsPerWorker,
        opsPerRun,
        totalOps: options.sqliteRuns * opsPerRun,
        medianOpsPerSec: throughputSummary.median,
        meanOpsPerSec: throughputSummary.mean,
        minOpsPerSec: throughputSummary.min,
        maxOpsPerSec: throughputSummary.max,
        perRunOpsPerSec,
      },
    };
  } finally {
    if (samplerTimer) clearInterval(samplerTimer);
    await running?.stop().catch((error) => {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`Benchmark cleanup failed while stopping Host: ${detail}`);
    });
    await rm(root, { recursive: true, force: true });
  }
}

async function runInstallerBuildIfRequested(buildInstaller, appVersion) {
  if (buildInstaller) {
    const script = process.platform === "darwin" ? "dist:mac" : "dist:linux";
    await new Promise((resolveBuild, rejectBuild) => {
      const child = spawn("pnpm", ["--filter", "@loom/desktop", "run", script], {
        cwd: repoRoot,
        stdio: "inherit",
        env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: "false" },
      });
      child.once("error", rejectBuild);
      child.once("close", (code) => {
        if (code === 0) resolveBuild();
        else rejectBuild(new Error(`Installer build (${script}) exited with code ${code}`));
      });
    });
  }

  const releaseDir = join(repoRoot, "apps/desktop/release");
  const artifacts = [];
  if (existsSync(releaseDir)) {
    const entries = await readdir(releaseDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!/\.(dmg|zip|AppImage|deb|rpm)$/i.test(entry.name)) continue;
      if (appVersion && !entry.name.includes(appVersion)) continue;
      const bytes = (await stat(join(releaseDir, entry.name))).size;
      artifacts.push({ name: entry.name, bytes, mib: bytesToMiB(bytes) });
    }
  }
  if (!buildInstaller && artifacts.length === 0) {
    console.warn(
      `Warning: no matching installer artifacts found in ${releaseDir}; pass --build-installer to measure packaged installers.`,
    );
  }

  const bundleDirName = process.platform === "darwin" ? "dist-bundle-mac" : "dist-bundle-linux";
  const hostBundlePath = join(repoRoot, "apps/python-host", bundleDirName);
  const hostBundleBytes = await directorySizeBytes(hostBundlePath);

  return {
    builtInRun: buildInstaller,
    pythonHostBundle: hostBundleBytes === null
      ? null
      : { path: `apps/python-host/${bundleDirName}`, bytes: hostBundleBytes, mib: bytesToMiB(hostBundleBytes) },
    artifacts: artifacts.sort((left, right) => left.name.localeCompare(right.name)),
  };
}

const args = parseBenchArgs(process.argv.slice(2));
const launcher = resolveHostLauncher(args.launcher);
const { environment, appVersion } = readEnvironmentMetadata(launcher.name);
const coldReadinessMs = await measureColdReadiness(launcher, args.coldRuns);
const workload = await measureWorkloadAndMemory(launcher, args);
const installerSize = await runInstallerBuildIfRequested(args.buildInstaller, appVersion);

const report = {
  environment,
  coldReadinessMs,
  memoryMiB: workload.memoryMiB,
  rpcLatencyMs: workload.rpcLatencyMs,
  sqliteThroughput: workload.sqliteThroughput,
  installerSize,
};

if (args.outPath) {
  await mkdir(dirname(resolve(args.outPath)), { recursive: true });
  await writeFile(resolve(args.outPath), `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

if (args.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`Host baseline (${launcher.name}) @ ${environment.gitShortSha} (${environment.platform}/${environment.arch}, ${environment.osVersion})`);
  console.log(`  Cold readiness (${coldReadinessMs.sampleCount} runs): median=${coldReadinessMs.medianMs}ms, p95=${coldReadinessMs.p95Ms}ms`);
  console.log(`  Memory RSS: idle_med=${report.memoryMiB.idleMedianMiB}MiB (${report.memoryMiB.idleSampleCount} samples), peak=${report.memoryMiB.peakMiB}MiB (${report.memoryMiB.peakSampleCount} samples)`);
  console.log(`  RPC latency (${report.rpcLatencyMs.aggregate.sampleCount} total across 5 ops): median=${report.rpcLatencyMs.aggregate.medianMs}ms, p95=${report.rpcLatencyMs.aggregate.p95Ms}ms`);
  console.log(`  SQLite throughput (${report.sqliteThroughput.runs}x${report.sqliteThroughput.opsPerRun} ops @ ${report.sqliteThroughput.concurrency} concurrency): median=${report.sqliteThroughput.medianOpsPerSec} ops/s`);
  console.log(`  Installer artifacts: ${JSON.stringify(report.installerSize)}`);
}
