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
]);

const GENERATED_ID_PREFIXES = [
  "sess_",
  "turn_",
  "task_",
  "evt_",
  "lease_",
  "grant_",
  "group_",
  "art_",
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

/** Extract all reachable `ExecuteDesktopRpc` method names routed by `PythonHostBridge`. */
export function extractReachableDesktopRpcMethods(bridgeSource: string): string[] {
  const methods = new Set<string>();
  let pendingCases: string[] = [];
  for (const line of bridgeSource.split(/\r?\n/)) {
    const caseMatch = line.match(/case\s+"([^"]+)"\s*:/);
    if (caseMatch) {
      pendingCases.push(caseMatch[1]);
      continue;
    }
    if (line.includes("executeDesktopRpc")) {
      for (const name of pendingCases) {
        methods.add(name);
      }
      pendingCases = [];
      continue;
    }
    if (line.includes("return ") || line.includes("throw ") || line.includes("break;")) {
      pendingCases = [];
    }
  }
  return [...methods].sort();
}

/** Extract all desktop method literals explicitly dispatched by Python Host's `rpc.py` and `capabilities.py`. */
export function extractPythonDesktopRpcMethods(
  rpcPySource: string,
  capabilitiesPySource: string,
): string[] {
  const methods = new Set<string>();
  for (const source of [rpcPySource, capabilitiesPySource]) {
    for (const match of source.matchAll(/method\s*==\s*"([^"]+)"/g)) {
      methods.add(match[1]);
    }
    for (const match of source.matchAll(/method\s+in\s*\{([^}]+)\}/g)) {
      for (const item of match[1].matchAll(/"([^"]+)"/g)) {
        methods.add(item[1]);
      }
    }
  }
  return [...methods].sort();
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
      if (!entry.scenarios.length) {
        errors.push(`Covered ${sectionLabel} operation \`${name}\` must list at least one scenario`);
      }
      for (const relPath of entry.scenarios) {
        if (!existsSync(resolve(repoRoot, relPath))) {
          errors.push(`Scenario file for ${sectionLabel} \`${name}\` does not exist: ${relPath}`);
        }
      }
    } else if (entry.status === "unsupported") {
      counts.unsupported += 1;
      if (!entry.scenarios.length) {
        errors.push(`Unsupported ${sectionLabel} operation \`${name}\` must list at least one scenario`);
      }
      for (const relPath of entry.scenarios) {
        if (!existsSync(resolve(repoRoot, relPath))) {
          errors.push(`Scenario file for ${sectionLabel} \`${name}\` does not exist: ${relPath}`);
        }
      }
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

function normalizeStringValue(
  value: string,
  key: string | undefined,
  state: {
    idMap: Map<string, string>;
    pathEntries: ReadonlyArray<readonly [string, string]>;
    timestampKeys: ReadonlySet<string>;
    idKeys: ReadonlySet<string>;
  },
): string {
  for (const [rawPrefix, replacement] of state.pathEntries) {
    if (value === rawPrefix) return replacement;
    if (value.startsWith(`${rawPrefix}/`)) return `${replacement}${value.slice(rawPrefix.length)}`;
  }
  if ((key && state.timestampKeys.has(key) && ISO_TIMESTAMP_PATTERN.test(value)) || ISO_TIMESTAMP_PATTERN.test(value)) {
    return "<iso-timestamp>";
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
  state: {
    idMap: Map<string, string>;
    pathEntries: ReadonlyArray<readonly [string, string]>;
    timestampKeys: ReadonlySet<string>;
    idKeys: ReadonlySet<string>;
  },
): unknown {
  if (value === null || value === undefined || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (key && state.timestampKeys.has(key)) {
      return value === 0 ? 0 : "<timestamp-ms>";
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
 * captured contract value while preserving cross-references, zeroes, and array ordering.
 */
export function normalizeContractValue(
  value: unknown,
  options: NormalizeContractOptions = {},
): unknown {
  const pathEntries = Object.entries(options.pathMap ?? {}).sort(
    ([left], [right]) => right.length - left.length,
  );
  return normalizeNode(value, undefined, {
    idMap: new Map<string, string>(),
    pathEntries,
    timestampKeys: options.timestampKeys ?? DEFAULT_TIMESTAMP_KEYS,
    idKeys: options.idKeys ?? DEFAULT_ID_KEYS,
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
