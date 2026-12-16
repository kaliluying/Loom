import { InvalidArgumentError } from "./errors.js";

const MAX_EVENT_PAYLOAD_BYTES = 4_096;

const NON_STANDARD_JSON_TOKEN = /(^|[:,[\s])(NaN|-?Infinity)(?=$|[,\]}\s])/;

/**
 * Parse JSON while rejecting non-standard numeric constants (NaN/Infinity) even if pre-serialized.
 */
export function parseStrictJson(raw: string): unknown {
  const parsed: unknown = JSON.parse(raw);
  if (NON_STANDARD_JSON_TOKEN.test(raw)) {
    throw new InvalidArgumentError("non-standard JSON constant");
  }
  return parsed;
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

function sortJsonValue(value: unknown): unknown {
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
        sorted[key] = sortJsonValue(entry);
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
 * Serialize event payloads matching Python Host's sorted-key JSON encoding and enforce the 4 KiB cap.
 */
export function eventPayloadJsonStringify(value: unknown): string {
  const encoded = JSON.stringify(sortJsonValue(value));
  if (Buffer.byteLength(encoded, "utf8") > MAX_EVENT_PAYLOAD_BYTES) {
    throw new InvalidArgumentError("event payload exceeds 4096 bytes");
  }
  return encoded;
}
