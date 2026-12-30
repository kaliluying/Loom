import assert from "node:assert/strict";

/**
 * Assert byte-for-byte equality for legacy idempotency request/result hashes.
 */
export function assertIdempotencyHashEqual(baselineHash, candidateHash, label = "idempotency") {
  if (baselineHash !== candidateHash) {
    throw new Error(
      `Idempotency hash mismatch (${label}): expected ${baselineHash}, received ${candidateHash}`,
    );
  }
}

/**
 * Assert that a candidate JSON serializer produces identical canonical output to the baseline.
 */
export function assertJsonCanonicalEquivalent(baselineFn, candidateFn, payload, label = "json") {
  const expected = baselineFn(payload);
  const actual = candidateFn(payload);
  if (expected !== actual) {
    throw new Error(
      `Canonical JSON mismatch (${label}): expected length=${expected.length}, actual length=${actual.length}`,
    );
  }
  return expected;
}

/**
 * Assert identical sensitive-path filtering decisions across every supplied path.
 */
export function assertSensitivePathEquivalence(baselineFn, candidateFn, paths) {
  for (const path of paths) {
    const expected = Boolean(baselineFn(path));
    const actual = Boolean(candidateFn(path));
    if (expected !== actual) {
      throw new Error(
        `Sensitive path decision mismatch for ${path}: expected ${expected}, received ${actual}`,
      );
    }
  }
}

/**
 * Assert that symlink escape rejection status and error code match between implementations.
 */
export function assertSymlinkRejectionEquivalent(baselineOutcome, candidateOutcome, label = "symlink") {
  if (
    Boolean(baselineOutcome?.rejected) !== Boolean(candidateOutcome?.rejected) ||
    String(baselineOutcome?.code ?? "") !== String(candidateOutcome?.code ?? "")
  ) {
    throw new Error(
      `Symlink rejection mismatch (${label}): expected ${JSON.stringify(baselineOutcome)}, received ${JSON.stringify(candidateOutcome)}`,
    );
  }
}

/**
 * Assert identical shell execution outcome semantics (status, errorCode, stdout, stderr).
 */
export function assertShellOutcomeEquivalent(baselineOutcome, candidateOutcome, label = "shell") {
  const norm = (value) => ({
    status: String(value?.status ?? ""),
    errorCode: String(value?.errorCode ?? ""),
    stdout: String(value?.stdout ?? ""),
    stderr: String(value?.stderr ?? ""),
  });
  const expected = norm(baselineOutcome);
  const actual = norm(candidateOutcome);
  try {
    assert.deepStrictEqual(actual, expected);
  } catch {
    throw new Error(
      `Shell outcome mismatch (${label}): expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
    );
  }
}

/**
 * Assert identical workspace search outputs (optionally ignoring ordering).
 */
export function compareSearchOutputs(baselineItems, candidateItems, label = "search", options = {}) {
  const normalize = (items) => {
    const list = Array.from(items).map((item) =>
      typeof item === "string" ? item : JSON.stringify(item),
    );
    return options.ignoreOrder ? list.sort() : list;
  };
  const expected = normalize(baselineItems);
  const actual = normalize(candidateItems);
  try {
    assert.deepStrictEqual(actual, expected);
  } catch {
    throw new Error(
      `Search output mismatch (${label}): expected ${expected.length} items, received ${actual.length} items`,
    );
  }
}

function collectLatencyLeaves(node, prefix = "", out = new Map()) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return out;
  for (const [key, value] of Object.entries(node)) {
    const nextPath = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "number" && Number.isFinite(value) && /Ms$/.test(key)) {
      out.set(nextPath, value);
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      collectLatencyLeaves(value, nextPath, out);
    }
  }
  return out;
}

/**
 * Compare all `*Ms` numeric metrics present in both baseline and candidate reports.
 */
export function compareMetricBudgets(baselineMetrics, candidateMetrics, options = {}) {
  const maxRegressionPct = options.maxRegressionPct ?? 25;
  const minDeltaMs = options.minDeltaMs ?? 0.05;
  const baselineLeaves = collectLatencyLeaves(baselineMetrics);
  const candidateLeaves = collectLatencyLeaves(candidateMetrics);
  const regressions = [];

  for (const [metric, baseMs] of baselineLeaves.entries()) {
    if (!candidateLeaves.has(metric)) continue;
    const candMs = candidateLeaves.get(metric);
    if (baseMs <= 0) continue;
    const deltaMs = candMs - baseMs;
    const pct = (deltaMs / baseMs) * 100;
    if (deltaMs >= minDeltaMs && pct > maxRegressionPct) {
      regressions.push({
        metric,
        baselineMs: Math.round(baseMs * 1000) / 1000,
        candidateMs: Math.round(candMs * 1000) / 1000,
        deltaMs: Math.round(deltaMs * 1000) / 1000,
        regressionPct: Math.round(pct * 10) / 10,
      });
    }
  }

  return {
    ok: regressions.length === 0,
    maxRegressionPct,
    comparedCount: [...baselineLeaves.keys()].filter((k) => candidateLeaves.has(k)).length,
    regressions,
  };
}

/**
 * Throw an error summarizing any detected performance regressions so callers exit non-zero.
 */
export function assertNoRegression(comparison) {
  if (!comparison.ok) {
    const details = comparison.regressions
      .map(
        (item) =>
          `${item.metric}: ${item.baselineMs}ms -> ${item.candidateMs}ms (+${item.regressionPct}%)`,
      )
      .join("; ");
    throw new Error(`Performance regression detected: ${details}`);
  }
}
