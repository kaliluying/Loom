const BYTES_PER_MIB = 1024 * 1024;

function roundValue(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Convert bytes to binary mebibytes (MiB), rounded to 2 decimal places. */
export function bytesToMiB(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return null;
  return roundValue(bytes / BYTES_PER_MIB, 2);
}

function summarizeNumbers(values, digits = 3) {
  const clean = values.filter((value) => typeof value === "number" && Number.isFinite(value));
  if (clean.length === 0) {
    return {
      sampleCount: 0,
      min: null,
      median: null,
      p95: null,
      mean: null,
      max: null,
    };
  }
  const sorted = [...clean].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const p95Index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  return {
    sampleCount: sorted.length,
    min: roundValue(sorted[0], digits),
    median: roundValue(median, digits),
    p95: roundValue(sorted[p95Index], digits),
    mean: roundValue(sum / sorted.length, digits),
    max: roundValue(sorted[sorted.length - 1], digits),
  };
}

/** Compute deterministic min, median, p95 (nearest-rank), mean, and max over latency samples in ms. */
export function computeLatencyStats(values) {
  const summary = summarizeNumbers(values, 3);
  return {
    sampleCount: summary.sampleCount,
    minMs: summary.min,
    medianMs: summary.median,
    p95Ms: summary.p95,
    meanMs: summary.mean,
    maxMs: summary.max,
  };
}

/** Compute deterministic min, median, mean, and max over numeric benchmark samples. */
export function computeNumericSummary(values, digits = 2) {
  const summary = summarizeNumbers(values, digits);
  return {
    sampleCount: summary.sampleCount,
    min: summary.min,
    median: summary.median,
    mean: summary.mean,
    max: summary.max,
  };
}

function readFlagValue(argv, index, flag) {
  const arg = argv[index];
  if (arg === flag) {
    if (index + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
    return { value: argv[index + 1], nextIndex: index + 1 };
  }
  if (arg?.startsWith(`${flag}=`)) {
    return { value: arg.slice(flag.length + 1), nextIndex: index };
  }
  return null;
}

function parsePositiveInt(raw, flag) {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`Expected positive integer for ${flag}, received: ${raw}`);
  }
  return parsed;
}

/** Parse CLI flags for `scripts/bench-host-baseline.mjs`. */
export function parseBenchArgs(argv) {
  const result = {
    launcher: undefined,
    coldRuns: 10,
    rpcSamples: 200,
    sqliteRuns: 5,
    sqliteConcurrency: 8,
    sqliteOpsPerWorker: 25,
    buildInstaller: false,
    json: false,
    outPath: undefined,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--build-installer") {
      result.buildInstaller = true;
      continue;
    }
    if (arg === "--json") {
      result.json = true;
      continue;
    }
    const launcherFlag = readFlagValue(argv, index, "--launcher");
    if (launcherFlag) {
      result.launcher = launcherFlag.value;
      index = launcherFlag.nextIndex;
      continue;
    }
    const outFlag = readFlagValue(argv, index, "--out");
    if (outFlag) {
      result.outPath = outFlag.value;
      index = outFlag.nextIndex;
      continue;
    }
    const intFlags = [
      ["--cold-runs", "coldRuns"],
      ["--rpc-samples", "rpcSamples"],
      ["--sqlite-runs", "sqliteRuns"],
      ["--sqlite-concurrency", "sqliteConcurrency"],
      ["--sqlite-ops-per-worker", "sqliteOpsPerWorker"],
    ];
    let matched = false;
    for (const [flag, key] of intFlags) {
      const parsed = readFlagValue(argv, index, flag);
      if (parsed) {
        result[key] = parsePositiveInt(parsed.value, flag);
        index = parsed.nextIndex;
        matched = true;
        break;
      }
    }
    if (!matched) {
      throw new Error(`Unknown benchmark option: ${arg}`);
    }
  }

  return result;
}
