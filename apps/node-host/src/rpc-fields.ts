import { InvalidArgumentError } from "./errors.js";

/** Return whether `value` is a plain JSON-like object (non-null, non-array). */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Read an own property descriptor value safely from a decoded RPC object without prototype lookup. */
export function readOwnField(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj)) return undefined;
  return Object.getOwnPropertyDescriptor(obj, key)?.value;
}

/** Read a string field from a decoded gRPC/JSON request object. */
export function readStringField(obj: unknown, key: string, fallback = ""): string {
  const value = readOwnField(obj, key);
  return typeof value === "string" ? value : fallback;
}

/** Read an optional string field from a decoded gRPC/JSON request object. */
export function readOptionalStringField(obj: unknown, key: string): string | undefined {
  const value = readOwnField(obj, key);
  return typeof value === "string" ? value : undefined;
}

/** Read a string field returning `undefined` when missing or empty. */
export function readNonEmptyStringField(obj: unknown, key: string): string | undefined {
  const value = readStringField(obj, key);
  return value ? value : undefined;
}

/** Return the first truthy non-empty primitive value matching Python's `or` fallback chain. */
export function firstTruthyString(...values: unknown[]): string {
  for (const value of values) {
    if (
      value !== undefined &&
      value !== null &&
      value !== "" &&
      value !== false &&
      value !== 0
    ) {
      return typeof value === "string" ? value : String(value);
    }
  }
  return "";
}

/** Read a boolean field from a decoded gRPC/JSON request object. */
export function readBooleanField(obj: unknown, key: string, fallback = false): boolean {
  const value = readOwnField(obj, key);
  return typeof value === "boolean" ? value : fallback;
}

/** Read an optional boolean field from a decoded gRPC/JSON request object. */
export function readOptionalBooleanField(obj: unknown, key: string): boolean | undefined {
  const value = readOwnField(obj, key);
  return typeof value === "boolean" ? value : undefined;
}

/** Read a finite numeric field from a decoded gRPC/JSON request object. */
export function readNumberField(obj: unknown, key: string, fallback = 0): number {
  const value = readOwnField(obj, key);
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Read an optional finite numeric field from a decoded gRPC/JSON request object. */
export function readOptionalNumberField(obj: unknown, key: string): number | undefined {
  const value = readOwnField(obj, key);
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Read a string array field from a decoded gRPC/JSON request object. */
export function readStringArrayField(obj: unknown, key: string): string[] {
  const value = readOwnField(obj, key);
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

/** Format an epoch-millisecond timestamp as a UTC ISO-8601 string, rejecting out-of-range values. */
export function msToIsoString(ms: number): string {
  if (!Number.isFinite(ms)) {
    throw new InvalidArgumentError("timestamp must be a finite epoch millisecond value");
  }
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    throw new InvalidArgumentError("timestamp is outside supported ISO-8601 range");
  }
  return date.toISOString();
}
