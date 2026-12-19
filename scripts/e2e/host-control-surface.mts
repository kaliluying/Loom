import { existsSync } from "node:fs";
import { resolve } from "node:path";

export type CoveredCoverageEntry = {
  status: "covered";
  scenarios: string[];
  ticket: string;
  notes?: string;
};

export type UnsupportedCoverageEntry = {
  status: "unsupported";
  scenarios: string[];
  ticket: string;
  expectedGrpcCode: number;
  reason: string;
};

export type GapCoverageEntry = {
  status: "gap";
  targetTicket: string;
  reason: string;
  existingPriorArt?: string[];
};

export type CoverageEntry =
  | CoveredCoverageEntry
  | UnsupportedCoverageEntry
  | GapCoverageEntry;

export type HostControlCoverageManifest = {
  version: number;
  feature?: string;
  typedRpcs: Record<string, CoverageEntry>;
  desktopRpcMethods: Record<string, CoverageEntry>;
};

export type CoverageValidationResult = {
  ok: boolean;
  errors: string[];
  summary: {
    typedTotal: number;
    typedCovered: number;
    typedUnsupported: number;
    typedGaps: number;
    desktopTotal: number;
    desktopCovered: number;
    desktopUnsupported: number;
    desktopGaps: number;
  };
};

export type NormalizeContractOptions = {
  pathMap?: Readonly<Record<string, string>>;
  timestampKeys?: ReadonlySet<string>;
  idKeys?: ReadonlySet<string>;
};

export type ContractDiffMismatch = {
  path: string;
  reason: string;
  expected: unknown;
  actual: unknown;
};

export type ContractDiffResult = {
  ok: boolean;
  mismatches: ContractDiffMismatch[];
};

const DEFAULT_TIMESTAMP_KEYS = new Set([
  "createdAt",
  "createdAtMs",
  "updatedAt",
  "updatedAtMs",
  "deletedAtMs",
  "leaseExpiresAtMs",
  "readAt",
  "lastOpenedAtMs",
  "lastOpenedAt",
]);

const DEFAULT_ID_KEYS = new Set([
  "id",
  "sessionId",
  "turnId",
  "taskId",
  "eventId",
  "leaseToken",
  "grantId",
  "groupId",
  "artifactId",
  "providerId",
  "parentToolCallId",
  "toolCallId",
  "messageId",
  "resultHash",
  "executionId",
  "runId",
  "proposalId",
  "requestId",
  "admissionId",
  "rootUserId",
]);

const GENERATED_ID_PREFIXES = [
  "sess_",
  "turn_",
  "task_",
  "evt_",
  "lease_",
  "grant_",
  "group_",
  "artifact_",
  "prov_",
  "msg_",
  "sched_",
  "plan_",
  "mcp_",
  "rev_",
  "cb_",
];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_64_PATTERN = /^[0-9a-f]{64}$/i;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** Extract all typed RPC method names declared inside `service HostControl` in `host.proto`. */
export function extractTypedRpcsFromProto(protoSource: string): string[] {
  const serviceMatch = protoSource.match(/service\s+HostControl\s*\{([\s\S]*?)\}/);
  if (!serviceMatch) {
    throw new Error("Could not locate `service HostControl` block in host.proto");
  }
  const names = new Set<string>();
  for (const match of serviceMatch[1].matchAll(/^\s*rpc\s+([A-Za-z0-9_]+)\s*\(/gm)) {
    names.add(match[1]);
  }
  return [...names].sort();
}

/** Extract all reachable `ExecuteDesktopRpc` method names routed by `LocalHostBridge`. */
export function extractReachableDesktopRpcMethods(bridgeSource: string): string[] {
  const methods = new Set<string>();
  let pendingCases: string[] = [];
  let hasCaseBody = false;

  const recordIfDesktopRpc = (snippet: string) => {
    if (snippet.includes("executeDesktopRpc")) {
      for (const name of pendingCases) {
        methods.add(name);
      }
    }
  };

  for (const rawLine of bridgeSource.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const caseMatch = trimmed.match(/^case\s+"([^"]+)"\s*:/);
    if (caseMatch) {
      if (hasCaseBody) {
        pendingCases = [caseMatch[1]];
        hasCaseBody = false;
      } else {
        pendingCases.push(caseMatch[1]);
      }
      const trailing = trimmed.slice(caseMatch[0].length).trim();
      if (trailing && trailing !== "{" && !trailing.startsWith("//")) {
        hasCaseBody = true;
        recordIfDesktopRpc(trailing);
      }
      continue;
    }
    if (/^default\s*:/.test(trimmed)) {
      pendingCases = [];
      hasCaseBody = false;
      continue;
    }
    if (pendingCases.length > 0 && trimmed && !trimmed.startsWith("//")) {
      hasCaseBody = true;
      recordIfDesktopRpc(rawLine);
    }
  }
  return [...methods].sort();
}

/** Extract all registered Node Host Desktop RPC method literals. */
export function extractNodeDesktopRpcMethods(source: string): string[] {
  const methods = new Set<string>();
  for (const match of source.matchAll(/registerDesktopMethod\(\s*"([^"]+)"/g)) {
    methods.add(match[1]);
  }
  for (const match of source.matchAll(/for \(const \[prefix, kind\] of \[\["([^"]+)", [^\]]+\], \["([^"]+)", [^\]]+\]\]\)/g)) {
    for (const prefix of match.slice(1)) {
      methods.add(`${prefix}.disabledBuiltins`);
      methods.add(`${prefix}.setBuiltinEnabled`);
    }
  }
  for (const match of source.matchAll(/for \(const method of \[([\s\S]*?)\]\)\s*\{([\s\S]*?)\}/g)) {
    if (!match[2].includes("registerDesktopMethod(method")) continue;
    for (const name of match[1].matchAll(/"([^"]+)"/g)) methods.add(name[1]);
  }
  for (const match of source.matchAll(/for \(const method of \[([^\]]+)\]\)\s+registry\.registerDesktopMethod\(method/g)) {
    for (const name of match[1].matchAll(/"([^"]+)"/g)) methods.add(name[1]);
  }
  return [...methods].sort();
}

function validateScenarios(
  statusLabel: "Covered" | "Unsupported",
  sectionLabel: string,
  name: string,
  scenarios: readonly string[],
  repoRoot: string,
  errors: string[],
): void {
  if (!scenarios.length) {
    errors.push(`${statusLabel} ${sectionLabel} operation \`${name}\` must list at least one scenario`);
  }
  for (const relPath of scenarios) {
    if (!existsSync(resolve(repoRoot, relPath))) {
      errors.push(`Scenario file for ${sectionLabel} \`${name}\` does not exist: ${relPath}`);
    }
  }
}

function validateSectionEntries(
  sectionLabel: string,
  discovered: readonly string[],
  entries: Record<string, CoverageEntry> | undefined,
  repoRoot: string,
  errors: string[],
): { total: number; covered: number; unsupported: number; gaps: number } {
  const counts = { total: discovered.length, covered: 0, unsupported: 0, gaps: 0 };
  if (!entries || typeof entries !== "object") {
    errors.push(`Manifest section \`${sectionLabel}\` is missing`);
    return counts;
  }

  const discoveredSet = new Set(discovered);
  for (const name of discovered) {
    if (!Object.hasOwn(entries, name)) {
      errors.push(`Unmapped ${sectionLabel} operation: ${name}`);
      continue;
    }
    const entry = entries[name];
    if (entry.status === "covered") {
      counts.covered += 1;
      validateScenarios("Covered", sectionLabel, name, entry.scenarios, repoRoot, errors);
    } else if (entry.status === "unsupported") {
      counts.unsupported += 1;
      validateScenarios("Unsupported", sectionLabel, name, entry.scenarios, repoRoot, errors);
      if (!Number.isInteger(entry.expectedGrpcCode)) {
        errors.push(`Unsupported ${sectionLabel} operation \`${name}\` must declare expectedGrpcCode`);
      }
    } else if (entry.status === "gap") {
      counts.gaps += 1;
      if (!entry.targetTicket || !entry.reason) {
        errors.push(`Gap ${sectionLabel} operation \`${name}\` must include targetTicket and reason`);
      }
    } else {
      errors.push(`Invalid coverage status for ${sectionLabel} \`${name}\``);
    }
  }

  for (const mappedName of Object.keys(entries)) {
    if (!discoveredSet.has(mappedName)) {
      errors.push(`Stale ${sectionLabel} entry in manifest (not present in source): ${mappedName}`);
    }
  }
  return counts;
}

/** Validate that every typed RPC and reachable ExecuteDesktopRpc method is mapped with no unmapped or stale entries. */
export function validateHostControlCoverage(input: {
  typedRpcs: readonly string[];
  desktopRpcMethods: readonly string[];
  manifest: HostControlCoverageManifest;
  repoRoot: string;
}): CoverageValidationResult {
  const errors: string[] = [];
  const typed = validateSectionEntries(
    "typedRpcs",
    input.typedRpcs,
    input.manifest.typedRpcs,
    input.repoRoot,
    errors,
  );
  const desktop = validateSectionEntries(
    "desktopRpcMethods",
    input.desktopRpcMethods,
    input.manifest.desktopRpcMethods,
    input.repoRoot,
    errors,
  );
  return {
    ok: errors.length === 0,
    errors,
    summary: {
      typedTotal: typed.total,
      typedCovered: typed.covered,
      typedUnsupported: typed.unsupported,
      typedGaps: typed.gaps,
      desktopTotal: desktop.total,
      desktopCovered: desktop.covered,
      desktopUnsupported: desktop.unsupported,
      desktopGaps: desktop.gaps,
    },
  };
}

function isGeneratedIdValue(value: string, key: string | undefined, idKeys: ReadonlySet<string>): boolean {
  if (UUID_PATTERN.test(value) || HEX_64_PATTERN.test(value)) return true;
  if (GENERATED_ID_PREFIXES.some((prefix) => value.startsWith(prefix))) return true;
  return Boolean(key && idKeys.has(key) && /^[A-Za-z0-9._:-]+$/.test(value) && value.length >= 6);
}

type NormalizationState = {
  idMap: Map<string, string>;
  numericTimestampMap: Map<number, string>;
  isoTimestampMap: Map<number, string>;
  pathEntries: ReadonlyArray<readonly [string, string]>;
  timestampKeys: ReadonlySet<string>;
  idKeys: ReadonlySet<string>;
};

function replacePathPrefix(
  value: string,
  pathEntries: ReadonlyArray<readonly [string, string]>,
): string | undefined {
  for (const [rawPrefix, replacement] of pathEntries) {
    if (value === rawPrefix) return replacement;
    if (value.startsWith(`${rawPrefix}/`)) return `${replacement}${value.slice(rawPrefix.length)}`;
  }
  return undefined;
}

function parseIsoTimestampMs(value: string): number | undefined {
  if (!ISO_TIMESTAMP_PATTERN.test(value)) return undefined;
  const epochMs = Date.parse(value);
  return Number.isNaN(epochMs) ? undefined : epochMs;
}

function collectTimestamps(
  value: unknown,
  key: string | undefined,
  pathEntries: ReadonlyArray<readonly [string, string]>,
  timestampKeys: ReadonlySet<string>,
  numericTimestamps: Set<number>,
  isoTimestamps: Set<number>,
): void {
  if (typeof value === "number") {
    if (key && timestampKeys.has(key) && value !== 0 && Number.isFinite(value)) {
      numericTimestamps.add(value);
    }
    return;
  }
  if (typeof value === "string") {
    if (replacePathPrefix(value, pathEntries) !== undefined) return;
    const epochMs = parseIsoTimestampMs(value);
    if (epochMs !== undefined) isoTimestamps.add(epochMs);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectTimestamps(item, undefined, pathEntries, timestampKeys, numericTimestamps, isoTimestamps);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [childKey, childValue] of Object.entries(value)) {
      collectTimestamps(childValue, childKey, pathEntries, timestampKeys, numericTimestamps, isoTimestamps);
    }
  }
}

function buildRankMap(values: Iterable<number>, prefix: string): Map<number, string> {
  const sorted = [...values].sort((left, right) => left - right);
  return new Map(sorted.map((value, index) => [value, `<${prefix}:${index + 1}>`]));
}

function normalizeStringValue(
  value: string,
  key: string | undefined,
  state: NormalizationState,
): string {
  const replacedPath = replacePathPrefix(value, state.pathEntries);
  if (replacedPath !== undefined) return replacedPath;

  const isoEpochMs = parseIsoTimestampMs(value);
  if (isoEpochMs !== undefined) {
    return state.isoTimestampMap.get(isoEpochMs) ?? value;
  }
  if (isGeneratedIdValue(value, key, state.idKeys)) {
    let placeholder = state.idMap.get(value);
    if (!placeholder) {
      placeholder = `<id:${state.idMap.size + 1}>`;
      state.idMap.set(value, placeholder);
    }
    return placeholder;
  }
  return value;
}

function normalizeNode(
  value: unknown,
  key: string | undefined,
  state: NormalizationState,
): unknown {
  if (value === null || value === undefined || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (key && state.timestampKeys.has(key)) {
      if (value === 0) return 0;
      return state.numericTimestampMap.get(value) ?? value;
    }
    return value;
  }
  if (typeof value === "string") {
    return normalizeStringValue(value, key, state);
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeNode(item, undefined, state));
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    // Preserve property insertion order (`session` before `events`) so deterministic `<id:N>`
    // numbering mirrors payload structure instead of alphabetical key order breaking cross-references.
    for (const childKey of Object.keys(record)) {
      normalized[childKey] = normalizeNode(record[childKey], childKey, state);
    }
    return normalized;
  }
  return String(value);
}

/**
 * Normalize volatile generated IDs, timestamps, and temp paths deterministically within one
 * captured contract value while preserving cross-references, chronological ordering, zeroes,
 * and array ordering.
 */
export function normalizeContractValue(
  value: unknown,
  options: NormalizeContractOptions = {},
): unknown {
  const pathEntries = Object.entries(options.pathMap ?? {}).sort(
    ([left], [right]) => right.length - left.length,
  );
  const timestampKeys = options.timestampKeys ?? DEFAULT_TIMESTAMP_KEYS;
  const idKeys = options.idKeys ?? DEFAULT_ID_KEYS;
  const numericTimestamps = new Set<number>();
  const isoTimestamps = new Set<number>();
  collectTimestamps(value, undefined, pathEntries, timestampKeys, numericTimestamps, isoTimestamps);

  return normalizeNode(value, undefined, {
    idMap: new Map<string, string>(),
    numericTimestampMap: buildRankMap(numericTimestamps, "ts"),
    isoTimestampMap: buildRankMap(isoTimestamps, "iso-ts"),
    pathEntries,
    timestampKeys,
    idKeys,
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectDiffs(
  expected: unknown,
  actual: unknown,
  path: string,
  mismatches: ContractDiffMismatch[],
): void {
  if (Object.is(expected, actual)) return;

  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) {
      mismatches.push({
        path: `${path}.length`,
        reason: `Expected array length ${expected.length}, received ${actual.length}`,
        expected: expected.length,
        actual: actual.length,
      });
    }
    const count = Math.min(expected.length, actual.length);
    for (let index = 0; index < count; index += 1) {
      collectDiffs(expected[index], actual[index], `${path}[${index}]`, mismatches);
    }
    return;
  }

  if (isPlainRecord(expected) && isPlainRecord(actual)) {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    for (const key of [...keys].sort()) {
      const childPath = `${path}.${key}`;
      if (!Object.hasOwn(expected, key)) {
        mismatches.push({
          path: childPath,
          reason: "Unexpected property in actual response",
          expected: undefined,
          actual: actual[key],
        });
        continue;
      }
      if (!Object.hasOwn(actual, key)) {
        mismatches.push({
          path: childPath,
          reason: "Missing expected property in actual response",
          expected: expected[key],
          actual: undefined,
        });
        continue;
      }
      collectDiffs(expected[key], actual[key], childPath, mismatches);
    }
    return;
  }

  mismatches.push({
    path,
    reason: "Value mismatch",
    expected,
    actual,
  });
}

/** Compare an actual contract payload against an expected contract payload, reporting exact changed paths. */
export function diffContractResponse(expected: unknown, actual: unknown): ContractDiffResult {
  const mismatches: ContractDiffMismatch[] = [];
  collectDiffs(expected, actual, "$", mismatches);
  return {
    ok: mismatches.length === 0,
    mismatches,
  };
}

/** Assert that an actual contract payload matches the expected contract specification. */
export function assertContractMatch(
  expected: unknown,
  actual: unknown,
  label = "HostControl response",
): void {
  const diff = diffContractResponse(expected, actual);
  if (!diff.ok) {
    const detail = diff.mismatches
      .slice(0, 5)
      .map(
        (item) =>
          `${item.path}: ${item.reason} (expected=${JSON.stringify(item.expected)}, actual=${JSON.stringify(item.actual)})`,
      )
      .join("\n");
    throw new Error(`${label} drifted from contract:\n${detail}`);
  }
}
