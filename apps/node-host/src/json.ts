import { InvalidArgumentError } from "./errors.js";

const MAX_EVENT_PAYLOAD_BYTES = 4_096;

export type JsonRecord = Record<string, unknown>;

function isPlainJsonObject(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Return a shallow own-property copy of a plain record, skipping `undefined` fields. */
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

/** Parse strict JSON, mapping malformed syntax and non-standard tokens to `InvalidArgumentError`. */
export function parseStrictJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new InvalidArgumentError("invalid JSON");
  }
}

/** Parse a strict JSON string and require a plain JSON object. */
export function parseStrictJsonObject(raw: string, label: string): JsonRecord {
  const parsed = parseStrictJson(raw);
  if (!isPlainJsonObject(parsed)) {
    throw new InvalidArgumentError(`${label} must be an object`);
  }
  return clonePlainRecord(parsed);
}

/** Parse stored JSON safely, returning `undefined` when malformed. */
export function tryParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** Parse a stored nullable JSON text column into a plain record or `null`. */
export function parseStoredJsonObject(raw: string | null): JsonRecord | null {
  if (!raw) return null;
  const parsed = tryParseJson(raw);
  return isPlainJsonObject(parsed) ? clonePlainRecord(parsed) : null;
}

function escapeNonAscii(jsonText: string): string {
  let out = "";
  for (let index = 0; index < jsonText.length; index += 1) {
    const code = jsonText.charCodeAt(index);
    if (code > 0x7f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += jsonText[index];
    }
  }
  return out;
}

export function sortJsonValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new InvalidArgumentError("non-finite number is not valid JSON");
    }
    return value;
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sortJsonValue(item));
  }
  if (typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = Object.getOwnPropertyDescriptor(value, key)?.value;
      if (entry !== undefined) {
        Object.defineProperty(sorted, key, {
          value: sortJsonValue(entry),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
    return sorted;
  }
  return String(value);
}

/**
 * Produce Python-compatible canonical JSON (`sort_keys=True, separators=(",", ":"), ensure_ascii=True`)
 * so SHA-256 idempotency request hashes are byte-identical across Python and Node Hosts.
 */
export function canonicalJsonStringify(value: unknown): string {
  return escapeNonAscii(JSON.stringify(sortJsonValue(value)));
}

/**
 * Produce compact sorted-key UTF-8 JSON matching Python's `json.dumps(..., ensure_ascii=False, separators=(",", ":"))`.
 */
export function compactJsonStringify(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

function formatPythonSortedValue(sorted: unknown): string {
  if (sorted === null || typeof sorted !== "object") {
    return escapeNonAscii(JSON.stringify(sorted));
  }
  if (Array.isArray(sorted)) {
    return `[${sorted.map((item) => formatPythonSortedValue(item)).join(", ")}]`;
  }
  const parts: string[] = [];
  for (const key of Object.keys(sorted)) {
    const entry = Object.getOwnPropertyDescriptor(sorted, key)?.value;
    if (entry !== undefined) {
      parts.push(`${escapeNonAscii(JSON.stringify(key))}: ${formatPythonSortedValue(entry)}`);
    }
  }
  return `{${parts.join(", ")}}`;
}

/**
 * Produce Python's default `json.dumps(value, sort_keys=True)` format (`", "` / `": "` + ASCII escapes).
 */
export function pythonJsonStringify(value: unknown): string {
  return formatPythonSortedValue(sortJsonValue(value));
}

/**
 * Serialize event payloads matching legacy Host's sorted-key JSON encoding and enforce the 4 KiB cap.
 */
export function eventPayloadJsonStringify(value: unknown): string {
  const encoded = JSON.stringify(sortJsonValue(value));
  if (Buffer.byteLength(encoded, "utf8") > MAX_EVENT_PAYLOAD_BYTES) {
    throw new InvalidArgumentError("event payload exceeds 4096 bytes");
  }
  return encoded;
}
