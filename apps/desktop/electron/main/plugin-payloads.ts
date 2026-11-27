import {
  PLUGIN_COMPOSER_SUGGESTION_MAX_CHARS,
  PLUGIN_COMPOSER_SUGGESTION_TTL_MAX_MS,
  PLUGIN_COMPOSER_SUGGESTION_TTL_MIN_MS,
  PLUGIN_COMPOSER_SUGGESTION_TTL_MS,
} from "@pi-desktop/plugin-sdk";

/** A plugin-facing failure: an Error carrying the code the host reported. */
export type PluginApiError = Error & { code?: string };

export function apiError(code: string, message: string): PluginApiError {
  const err = new Error(message) as PluginApiError;
  err.code = code;
  return err;
}

/**
 * What a plugin hands the host, checked before it reaches any state.
 *
 * A plugin payload is untrusted: session imports, usage windows, composer
 * suggestions, and speech adapter replies are validated or normalized here.
 * These live apart from the runtime that calls them so the checks can be read
 * and tested without the process and window machinery around them.
 */

const PLUGIN_SESSION_MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
const PLUGIN_SESSION_MAX_CONTENT_BYTES = 512 * 1024;
const PLUGIN_SESSION_MAX_TOOL_VALUE_BYTES = 256 * 1024;
const PLUGIN_SESSION_MAX_JSON_DEPTH = 8;
const PLUGIN_SESSION_RFC3339 =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
export const MAX_SESSION_ID_CHARS = 128;
const PLUGIN_USAGE_MAX_WINDOW_MS = 365 * 24 * 60 * 60 * 1000;
const PLUGIN_USAGE_DEFAULT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const SPEECH_HTTP_PARSE = new Set([
  "bytes",
  "json-text",
  "json-path",
  "openai-transcription",
  "openai-chat-audio",
]);

/**
 * Error code one host API call answers with. Host services classify their own
 * failures as `errorCode` (agent-runtime, Python Host) while this runtime's own
 * refusals carry `code`; the broker forwards whichever is present so a plugin
 * can branch on the same documented code the app uses instead of reading every
 * service failure as a generic one. Every other host boundary reads the same
 * precedence — `data.errorCode`, then `errorCode`, then `code`.
 */
export function pluginCallErrorCode(error: unknown): string {
  const candidate = error as
    | { code?: string; errorCode?: string; data?: { errorCode?: string } }
    | null
    | undefined;
  return (
    candidate?.data?.errorCode ??
    candidate?.errorCode ??
    candidate?.code ??
    "PLUGIN_API_FAILED"
  );
}

export function pluginActionEnum(schema: unknown): readonly string[] | null {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return null;
  const properties = (schema as { properties?: unknown }).properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return null;
  const action = (properties as Record<string, unknown>).action;
  if (!action || typeof action !== "object" || Array.isArray(action)) return null;
  const enumValue = (action as { enum?: unknown }).enum;
  if (!Array.isArray(enumValue)) return null;
  const values: string[] = [];
  for (const entry of enumValue) {
    if (typeof entry !== "string") return null;
    values.push(entry);
  }
  return values;
}

/**
 * Normalize and validate a plugin tools `planSafeActions` declaration
 * (ADR 0211). Every entry must be a string and, when the schema carries an
 * `action` enum, must be one of that enum. The validation here is the
 * final defense in depth: the runtime normally hides unsafe tools from the
 * model in Plan mode, but a stray call must still be rejected.
 */
export function normalizePlanSafeActions(
  raw: unknown,
  schema: unknown,
  toolName: string,
): readonly string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw apiError(
      "INVALID_ARGUMENT",
      `plugin tool ${toolName} planSafeActions must be a string array`,
    );
  }
  const cleaned: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !entry) {
      throw apiError(
        "INVALID_ARGUMENT",
        `plugin tool ${toolName} planSafeActions entries must be non-empty strings`,
      );
    }
    if (cleaned.includes(entry)) continue;
    cleaned.push(entry);
  }
  const actionEnum = pluginActionEnum(schema);
  if (actionEnum) {
    const actionSet = new Set(actionEnum);
    for (const action of cleaned) {
      if (!actionSet.has(action)) {
        throw apiError(
          "INVALID_ARGUMENT",
          `plugin tool ${toolName} planSafeActions entry ${action} is not in the schema action enum`,
        );
      }
    }
  }
  return cleaned;
}

export function pluginSessionJsonDepth(value: unknown): number {
  if (Array.isArray(value)) {
    return 1 + Math.max(0, ...value.map(pluginSessionJsonDepth));
  }
  if (value && typeof value === "object") {
    return 1 + Math.max(0, ...Object.values(value).map(pluginSessionJsonDepth));
  }
  return 1;
}

export function pluginSessionJsonBytes(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? Number.POSITIVE_INFINITY : new TextEncoder().encode(serialized).byteLength;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export function validatePluginSessionPayload(input: unknown, kind: "import" | "batch" | "other"): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw apiError("INVALID_PARAMS", "session input must be an object");
  }
  if (pluginSessionJsonBytes(input) > PLUGIN_SESSION_MAX_PAYLOAD_BYTES) {
    throw apiError("LIMIT_EXCEEDED", "session payload exceeds 32 MiB");
  }
  if (pluginSessionJsonDepth(input) > PLUGIN_SESSION_MAX_JSON_DEPTH) {
    throw apiError("LIMIT_EXCEEDED", "session JSON depth exceeds 8");
  }
  if (kind === "other") return;
  const value = input as Record<string, unknown>;
  const entries = kind === "batch" ? value.sessions : [value];
  if (!Array.isArray(entries)) throw apiError("INVALID_PARAMS", "sessions must be an array");
  if (kind === "batch" && entries.length > 100) {
    throw apiError("LIMIT_EXCEEDED", "session batch exceeds 100 items");
  }
  if (kind === "import" && entries.length > 1) {
    throw apiError("INVALID_PARAMS", "session import accepts one item");
  }
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw apiError("INVALID_PARAMS", "session item must be an object");
    }
    const item = entry as Record<string, unknown>;
    const title = typeof item.title === "string" ? item.title : "";
    const externalId = typeof item.externalId === "string" ? item.externalId : "";
    if (!title || [...title].length > 200) throw apiError("LIMIT_EXCEEDED", "title is invalid");
    if (!externalId || [...externalId].length > 256) {
      throw apiError("LIMIT_EXCEEDED", "externalId is invalid");
    }
    const createdAt = typeof item.createdAt === "string" ? item.createdAt : "";
    const updatedAt = typeof item.updatedAt === "string" ? item.updatedAt : "";
    const createdMs = Date.parse(createdAt);
    const updatedMs = Date.parse(updatedAt);
    if (!PLUGIN_SESSION_RFC3339.test(createdAt) || Number.isNaN(createdMs)) {
      throw apiError("INVALID_PARAMS", "createdAt must be RFC3339");
    }
    if (!PLUGIN_SESSION_RFC3339.test(updatedAt) || Number.isNaN(updatedMs)) {
      throw apiError("INVALID_PARAMS", "updatedAt must be RFC3339");
    }
    if (createdMs > updatedMs) throw apiError("INVALID_PARAMS", "createdAt is after updatedAt");
    if (!Array.isArray(item.messages) || item.messages.length > 2000) {
      throw apiError("LIMIT_EXCEEDED", "messages must contain at most 2000 items");
    }
    let previous = Number.NEGATIVE_INFINITY;
    for (const message of item.messages) {
      if (!message || typeof message !== "object" || Array.isArray(message)) {
        throw apiError("INVALID_PARAMS", "message must be an object");
      }
      const row = message as Record<string, unknown>;
      if (!["user", "assistant", "tool"].includes(String(row.role))) {
        throw apiError("INVALID_PARAMS", "message role is invalid");
      }
      if (typeof row.content !== "string" || new TextEncoder().encode(row.content).byteLength > PLUGIN_SESSION_MAX_CONTENT_BYTES) {
        throw apiError("LIMIT_EXCEEDED", "message content exceeds 512 KiB");
      }
      const messageAt = typeof row.createdAt === "string" ? row.createdAt : "";
      const messageMs = Date.parse(messageAt);
      if (!PLUGIN_SESSION_RFC3339.test(messageAt) || Number.isNaN(messageMs) || messageMs < previous) {
        throw apiError("INVALID_PARAMS", "message timestamps must be monotonic RFC3339 values");
      }
      previous = messageMs;
      if (row.role === "tool") {
        if (!row.toolName || !row.toolCallId || !["success", "error"].includes(String(row.toolStatus))) {
          throw apiError("INVALID_PARAMS", "tool message fields are invalid");
        }
        for (const field of ["toolArgs", "toolResult"]) {
          if (row[field] !== undefined && pluginSessionJsonBytes(row[field]) > PLUGIN_SESSION_MAX_TOOL_VALUE_BYTES) {
            throw apiError("LIMIT_EXCEEDED", `${field} exceeds 256 KiB`);
          }
        }
      }
    }
  }
}

export function normalizePluginSessionInput(
  input: unknown,
  kind: "import" | "batch" | "other",
): Record<string, unknown> {
  validatePluginSessionPayload(input, kind);
  return { ...(input as Record<string, unknown>) };
}

/**
 * One line of suggestion text, in the form the composer draws: line breaks and
 * runs of whitespace fold to single spaces, and the result is cut at the SDK
 * ceiling. Shaping rather than refusing is deliberate — a plugin that asked for
 * a long or multi-line string still gets a usable suggestion instead of an
 * error it cannot repair from inside a turn.
 */
export function composerSuggestionText(value: unknown): string {
  if (typeof value !== "string") return "";
  const line = value.replace(/\s+/g, " ").trim();
  return [...line].slice(0, PLUGIN_COMPOSER_SUGGESTION_MAX_CHARS).join("").trim();
}

/** The requested lifetime, clamped into the range the SDK publishes. */
export function composerSuggestionTtl(value: unknown): number {
  if (value === undefined || value === null) return PLUGIN_COMPOSER_SUGGESTION_TTL_MS;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw apiError("INVALID_PARAMS", "ttlMs must be a number of milliseconds");
  }
  return Math.min(
    Math.max(Math.round(value), PLUGIN_COMPOSER_SUGGESTION_TTL_MIN_MS),
    PLUGIN_COMPOSER_SUGGESTION_TTL_MAX_MS,
  );
}

/** Absent/null keeps the host default; anything else must be an integer. */
export function pluginUsageProjectId(value: Record<string, unknown>): number | undefined {
  const raw = value.projectId;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    throw apiError("INVALID_PARAMS", "projectId must be an integer");
  }
  return raw;
}

/**
 * Mirrors the host-side validation for `usage.listTurns`: absent/null fields
 * stay absent (the host applies the 30-day default window and 200-row page),
 * and anything out of range is rejected here so a plugin sees a plain
 * INVALID_PARAMS instead of a host round-trip. Implied bounds (now / now-30d)
 * are used only to check order and the 365-day cap.
 */
export function normalizePluginUsageListTurnsInput(input: unknown): Record<string, unknown> {
  if (input === undefined || input === null) return {};
  if (typeof input !== "object" || Array.isArray(input)) {
    throw apiError("INVALID_PARAMS", "usage input must be an object");
  }
  const value = input as Record<string, unknown>;
  const normalized: Record<string, unknown> = {};
  const intField = (key: string): number | undefined => {
    const raw = value[key];
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
      throw apiError("INVALID_PARAMS", `${key} must be a non-negative integer`);
    }
    normalized[key] = raw;
    return raw;
  };
  const fromMs = intField("fromMs");
  const toMs = intField("toMs");
  const resolvedTo = toMs ?? Date.now();
  const resolvedFrom = fromMs ?? resolvedTo - PLUGIN_USAGE_DEFAULT_WINDOW_MS;
  if (resolvedTo < resolvedFrom) {
    throw apiError("INVALID_PARAMS", "toMs must be >= fromMs");
  }
  if (resolvedTo - resolvedFrom > PLUGIN_USAGE_MAX_WINDOW_MS) {
    throw apiError("INVALID_PARAMS", "usage window must span at most 365 days");
  }
  if (value.sessionId !== undefined && value.sessionId !== null) {
    if (typeof value.sessionId !== "string" || !value.sessionId.trim()) {
      throw apiError("INVALID_PARAMS", "sessionId must be a non-empty string");
    }
    normalized.sessionId = value.sessionId;
  }
  const projectId = pluginUsageProjectId(value);
  if (projectId !== undefined) normalized.projectId = projectId;
  if (value.cursor !== undefined && value.cursor !== null) {
    if (typeof value.cursor !== "string") {
      throw apiError("INVALID_PARAMS", "cursor must be a string");
    }
    if (value.cursor) normalized.cursor = value.cursor;
  }
  if (value.limit !== undefined && value.limit !== null) {
    const limit = value.limit;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw apiError("INVALID_PARAMS", "limit must be an integer between 1 and 500");
    }
    normalized.limit = limit;
  }
  return normalized;
}

export function parseSpeechAdapterReply(value: unknown): {
  kind: "text" | "audio" | "http";
  text?: string;
  mimeType?: string;
  data?: string;
  call?: Record<string, unknown>;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw apiError("INVALID_ARGUMENT", "speech adapter reply is invalid");
  }
  const record = value as Record<string, unknown>;
  if (record.kind === "text") {
    const text = typeof record.text === "string" ? record.text.trim() : "";
    if (!text) throw apiError("PROVIDER_ERROR", "speech adapter returned empty text");
    return { kind: "text", text };
  }
  if (record.kind === "audio") {
    const data = typeof record.data === "string" ? record.data.trim() : "";
    const mimeType =
      typeof record.mimeType === "string" && record.mimeType.trim()
        ? record.mimeType.trim()
        : "application/octet-stream";
    if (!data) throw apiError("PROVIDER_ERROR", "speech adapter returned empty audio");
    return { kind: "audio", mimeType, data };
  }
  if (record.kind === "http") {
    const call = record.call;
    if (!call || typeof call !== "object" || Array.isArray(call)) {
      throw apiError("INVALID_ARGUMENT", "speech adapter http call is invalid");
    }
    const spec = call as Record<string, unknown>;
    if (typeof spec.url !== "string" || !spec.url.trim()) {
      throw apiError("INVALID_ARGUMENT", "speech adapter http call is invalid");
    }
    if (typeof spec.parse !== "string" || !SPEECH_HTTP_PARSE.has(spec.parse)) {
      throw apiError("INVALID_ARGUMENT", "speech adapter http parse is invalid");
    }
    return { kind: "http", call: spec };
  }
  throw apiError("INVALID_ARGUMENT", "speech adapter reply kind is invalid");
}
