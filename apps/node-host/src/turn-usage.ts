import { InvalidArgumentError } from "./errors.js";
import { compactJsonStringify, parseStrictJson } from "./json.js";
import { isPlainRecord, readOwnField } from "./rpc-fields.js";
import {
  readNullableString,
  type NodeHostStore,
} from "./store.js";

export type JsonRecord = Record<string, unknown>;

export type TurnUsageCost = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
};

const USAGE_TOKEN_FIELDS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "totalTokens",
] as const;
const USAGE_COST_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;

/** Create a shallow own-property copy of a plain record, skipping `undefined` fields. */
export function clonePlainRecord(record: JsonRecord): JsonRecord {
  const out: JsonRecord = {};
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) {
      Object.defineProperty(out, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return out;
}

/** Parse a strict JSON string and require a plain JSON object. */
export function parseStrictJsonObject(raw: string, label: string): JsonRecord {
  const parsed = parseStrictJson(raw);
  if (!isPlainRecord(parsed)) {
    throw new InvalidArgumentError(`${label} must be an object`);
  }
  return clonePlainRecord(parsed);
}

/** Parse a stored nullable JSON text column into a plain record or `null`. */
export function parseStoredJsonObject(raw: string | null): JsonRecord | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? clonePlainRecord(parsed) : null;
  } catch {
    return null;
  }
}

/** Extract physical request usage operations from a single or aggregated usage object. */
export function usageOperations(usage: JsonRecord): JsonRecord[] {
  const rawOps = readOwnField(usage, "operations");
  if (Array.isArray(rawOps) && rawOps.length > 0) {
    return rawOps.filter((item): item is JsonRecord => isPlainRecord(item)).map(clonePlainRecord);
  }
  const opId = readOwnField(usage, "operationId");
  if (typeof opId === "string" && opId.length > 0) {
    const single = clonePlainRecord(usage);
    delete single.operations;
    delete single.aggregation;
    return [single];
  }
  return [];
}

function readUsageToken(record: JsonRecord, field: (typeof USAGE_TOKEN_FIELDS)[number]): number {
  const value = readOwnField(record, field);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  return 0;
}

function parseValidCost(raw: unknown): TurnUsageCost | null {
  if (!isPlainRecord(raw)) return null;
  const values: Record<string, number> = {};
  for (const field of USAGE_COST_FIELDS) {
    const num = readOwnField(raw, field);
    if (typeof num !== "number" || !Number.isFinite(num) || num < 0) {
      return null;
    }
    values[field] = num;
  }
  return {
    input: values.input,
    output: values.output,
    cacheRead: values.cacheRead,
    cacheWrite: values.cacheWrite,
    total: values.total,
  };
}

/** Validate that `usage` contains at least one physical operation with valid integer token counts. */
export function validateUsage(usage: JsonRecord): void {
  const records = usageOperations(usage);
  if (records.length === 0) {
    throw new InvalidArgumentError("usage requires operationId or operations");
  }
  for (const record of records) {
    const opId = readOwnField(record, "operationId");
    if (typeof opId !== "string" || opId.trim().length === 0) {
      throw new InvalidArgumentError("usage operationId is required");
    }
    for (const field of USAGE_TOKEN_FIELDS) {
      const value = readOwnField(record, field);
      if (value === undefined || value === null) continue;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new InvalidArgumentError(`invalid usage ${field}`);
      }
    }
  }
}

function shouldReplaceUsageRecord(previous: JsonRecord, candidate: JsonRecord): boolean {
  const prevTotal = readUsageToken(previous, "totalTokens");
  const nextTotal = readUsageToken(candidate, "totalTokens");
  if (nextTotal > prevTotal) return true;
  if (nextTotal < prevTotal) return false;

  const prevCostKnown =
    parseValidCost(readOwnField(previous, "cost")) !== null &&
    readOwnField(previous, "costStatus") === "reported";
  const nextCostKnown =
    parseValidCost(readOwnField(candidate, "cost")) !== null &&
    readOwnField(candidate, "costStatus") === "reported";
  return nextCostKnown && !prevCostKnown;
}

/** Merge incoming usage into an existing turn usage object, deduplicating by `operationId`. */
export function mergeUsage(existing: JsonRecord | null | undefined, incoming: JsonRecord): JsonRecord {
  const existingRecord = existing ? clonePlainRecord(existing) : null;
  const priorRecords = existingRecord ? usageOperations(existingRecord) : [];
  const nextRecords = usageOperations(incoming);
  if (priorRecords.length === 0 && nextRecords.length === 0) {
    return clonePlainRecord(incoming);
  }

  const byId = new Map<string, JsonRecord>();
  for (const record of [...priorRecords, ...nextRecords]) {
    const opId = readOwnField(record, "operationId");
    if (typeof opId !== "string" || opId.length === 0) continue;
    const prev = byId.get(opId);
    if (!prev || shouldReplaceUsageRecord(prev, record)) {
      byId.set(opId, record);
    }
  }

  const mergedOps = [...byId.values()];
  const result: JsonRecord = {
    aggregation: "aggregate",
    operations: mergedOps,
  };

  for (const field of USAGE_TOKEN_FIELDS) {
    let opSum = 0;
    for (const record of mergedOps) {
      opSum += readUsageToken(record, field);
    }
    let legacyRemainder = 0;
    if (existingRecord) {
      let priorOpSum = 0;
      for (const prior of priorRecords) {
        priorOpSum += readUsageToken(prior, field);
      }
      const existingFieldTotal = readUsageToken(existingRecord, field);
      legacyRemainder = Math.max(0, existingFieldTotal - priorOpSum);
    }
    result[field] = opSum + legacyRemainder;
  }

  if (mergedOps.length > 0) {
    const validCosts: TurnUsageCost[] = [];
    let allReported = true;
    let hasAnyCostStatus = false;
    for (const record of mergedOps) {
      const costStatus = readOwnField(record, "costStatus");
      if (typeof costStatus === "string" && costStatus.length > 0) {
        hasAnyCostStatus = true;
      }
      if (costStatus !== "reported") {
        allReported = false;
      }
      const cost = parseValidCost(readOwnField(record, "cost"));
      if (cost) validCosts.push(cost);
    }
    if (validCosts.length === mergedOps.length) {
      const aggregatedCost: TurnUsageCost = {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
      };
      for (const cost of validCosts) {
        aggregatedCost.input += cost.input;
        aggregatedCost.output += cost.output;
        aggregatedCost.cacheRead += cost.cacheRead;
        aggregatedCost.cacheWrite += cost.cacheWrite;
        aggregatedCost.total += cost.total;
      }
      result.cost = aggregatedCost;
      result.costStatus = allReported ? "reported" : "estimated";
    } else if (hasAnyCostStatus || validCosts.length > 0) {
      result.costStatus = "unknown";
    }
  }

  return result;
}

/** Merge physical request usage onto an existing turn; returns `false` if the turn is missing. */
export function recordUsage(
  store: NodeHostStore,
  sessionId: string,
  turnId: string,
  usage: JsonRecord,
): boolean {
  const cleanUsage = clonePlainRecord(usage);
  validateUsage(cleanUsage);

  return store.withImmediateTransaction(() => {
    const row = store.queryOne(
      "SELECT usage_json, result_json FROM turns WHERE id = ? AND session_id = ?",
      turnId,
      sessionId,
    );
    if (!row) {
      return false;
    }
    const existingUsage = parseStoredJsonObject(readNullableString(row, "usage_json"));
    const merged = mergeUsage(existingUsage, cleanUsage);
    store.db
      .prepare("UPDATE turns SET usage_json = ? WHERE id = ?")
      .run(compactJsonStringify(merged), turnId);

    const existingResult = parseStoredJsonObject(readNullableString(row, "result_json"));
    if (existingResult) {
      existingResult.usage = merged;
      store.db
        .prepare("UPDATE turns SET result_json = ? WHERE id = ?")
        .run(compactJsonStringify(existingResult), turnId);
    }
    return true;
  });
}
