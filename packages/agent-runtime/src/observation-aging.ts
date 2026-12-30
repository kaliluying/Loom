import { createHash } from "node:crypto";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { JsonObject } from "@earendil-works/pi-ai";
import { Type } from "typebox";

/**
 * Tiered observation aging for long coding sessions (ADR 0352).
 *
 * Large tool outputs older than `ageAfterTurns` user turns are folded into
 * compact resumable handles containing the tool/path identity, SHA-256 content
 * hash, bounded structural summary, and a CAS/Artifact reread reference. The
 * full original payload stays retrievable without loss when requested.
 */

export const OBSERVATION_AGING_DEFAULT_TURN_THRESHOLD = 4;
export const OBSERVATION_AGING_DEFAULT_MIN_CHARS = 2_000;
export const OBSERVATION_AGING_DEFAULT_SUMMARY_CHARS = 240;
export const READ_AGED_OBSERVATION_TOOL_NAME = "ReadAgedObservation";

const CAS_REF_PATTERN = /^cas:sha256:[a-f0-9]{64}$/;

/** Validate that an observation reread handle uses the strict CAS reference format. */
export function isValidAgedObservationRef(artifactRef: string): boolean {
  return CAS_REF_PATTERN.test(artifactRef);
}

export interface AgedObservationHandle {
  /** Content-addressed reference (CAS hash or Host-managed artifact ID). */
  artifactRef: string;
  /** Tool that produced the original output. */
  toolName: string;
  /** Original tool call identifier. */
  toolCallId: string;
  /** Optional file/directory path extracted from tool details. */
  path?: string;
  /** Full SHA-256 hex digest of the original UTF-8 text payload. */
  contentHash: string;
  /** Original payload character length. */
  originalChars: number;
  /** Bounded structural summary preserved inline for quick orientation. */
  summary: string;
  /** User turn index when this tool output was recorded. */
  turnIndex: number;
}

export interface ObservationAgingStore {
  /** Persist full output and return a durable reread reference (artifact ID or CAS ref). */
  store(
    contentHash: string,
    fullText: string,
    meta: Pick<AgedObservationHandle, "toolName" | "toolCallId" | "path">,
  ): Promise<string>;
  /** Losslessly retrieve previously stored full output by reference. */
  retrieve(artifactRef: string): Promise<string | undefined>;
}

export interface ObservationAgingOptions {
  /** Fold tool outputs at least this many user turns old. Defaults to 4. */
  ageAfterTurns?: number;
  /** Only fold tool outputs whose combined text length meets this floor. Defaults to 2000. */
  minChars?: number;
  /** Maximum characters kept in the inline summary preview. Defaults to 240. */
  summaryChars?: number;
  /** Optional CAS/Artifact store for lossless on-demand retrieval. */
  store?: ObservationAgingStore;
}

export interface ObservationAgingResult {
  messages: AgentMessage[];
  agedCount: number;
  savedChars: number;
  handles: AgedObservationHandle[];
}

const AGED_DETAIL_KEY = "agedObservation";

/** Create an in-memory CAS-keyed observation store (default fallback & test seam). */
export function createMemoryObservationStore(): ObservationAgingStore {
  const byRef = new Map<string, string>();
  return {
    async store(contentHash: string, fullText: string): Promise<string> {
      const ref = `cas:sha256:${contentHash}`;
      if (!byRef.has(ref)) {
        byRef.set(ref, fullText);
      }
      return ref;
    },
    async retrieve(artifactRef: string): Promise<string | undefined> {
      return byRef.get(artifactRef);
    },
  };
}

/** Retrieve the full original payload for an aged observation handle. */
export async function retrieveAgedObservation(
  artifactRef: string,
  store: ObservationAgingStore,
): Promise<string | undefined> {
  return store.retrieve(artifactRef);
}

/** Return true if the message has already been folded into an aged observation handle. */
export function isAgedObservationMessage(message: AgentMessage): boolean {
  return extractAgedObservationHandle(message) !== undefined;
}

/** Extract the structured aged observation handle metadata, if present. */
export function extractAgedObservationHandle(
  message: AgentMessage,
): AgedObservationHandle | undefined {
  if (message.role !== "toolResult") return undefined;
  const details = message.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return undefined;
  }
  const candidate = (details as Record<string, unknown>)[AGED_DETAIL_KEY];
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return undefined;
  }
  const record = candidate as Record<string, unknown>;
  if (
    typeof record.artifactRef !== "string" ||
    typeof record.toolName !== "string" ||
    typeof record.toolCallId !== "string" ||
    typeof record.contentHash !== "string" ||
    typeof record.originalChars !== "number" ||
    typeof record.summary !== "string" ||
    typeof record.turnIndex !== "number"
  ) {
    return undefined;
  }
  return {
    artifactRef: record.artifactRef,
    toolName: record.toolName,
    toolCallId: record.toolCallId,
    ...(typeof record.path === "string" ? { path: record.path } : {}),
    contentHash: record.contentHash,
    originalChars: record.originalChars,
    summary: record.summary,
    turnIndex: record.turnIndex,
  };
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractPathFromDetails(details: unknown): string | undefined {
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return undefined;
  }
  const record = details as Record<string, unknown>;
  for (const key of ["path", "filePath", "file"]) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function summarizeText(text: string, maxChars: number): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) return "(empty output)";
  const lines = normalized.split("\n");
  const header = lines[0] ?? "";
  const preview =
    lines.length > 1
      ? `${header} ... (${lines.length} lines)`
      : header;
  if (preview.length <= maxChars) return preview;
  return `${preview.slice(0, Math.max(1, maxChars - 3))}...`;
}

function formatHandleText(handle: AgedObservationHandle): string {
  const target = handle.path
    ? `${handle.toolName} (${handle.path})`
    : handle.toolName;
  const shortHash = handle.contentHash.slice(0, 12);
  return [
    `[Aged tool output: ${target}]`,
    `sha256: ${shortHash} | original: ${handle.originalChars} chars | turn: ${handle.turnIndex}`,
    `summary: ${handle.summary}`,
    `reread: ${handle.artifactRef}`,
  ].join("\n");
}

/**
 * Fold stale large tool outputs into compact resumable handles without mutating
 * the input array. Preserves recent outputs, small outputs, non-toolResult
 * messages, and already-aged messages verbatim.
 */
export async function ageStaleToolOutputs(
  messages: readonly AgentMessage[],
  options: ObservationAgingOptions = {},
): Promise<ObservationAgingResult> {
  const ageAfterTurns = Math.max(
    1,
    Math.floor(options.ageAfterTurns ?? OBSERVATION_AGING_DEFAULT_TURN_THRESHOLD),
  );
  const minChars = Math.max(
    1,
    Math.floor(options.minChars ?? OBSERVATION_AGING_DEFAULT_MIN_CHARS),
  );
  const summaryChars = Math.max(
    32,
    Math.floor(options.summaryChars ?? OBSERVATION_AGING_DEFAULT_SUMMARY_CHARS),
  );
  const store = options.store ?? createMemoryObservationStore();

  // Compute user-turn index at each position in one linear pass.
  const turnAt: number[] = new Array<number>(messages.length);
  let currentTurn = 0;
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === "user") {
      currentTurn += 1;
    }
    turnAt[i] = currentTurn;
  }
  const latestTurn = currentTurn;

  const result: AgentMessage[] = [...messages];
  const handles: AgedObservationHandle[] = [];
  let agedCount = 0;
  let savedChars = 0;

  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message || message.role !== "toolResult") continue;
    if (isAgedObservationMessage(message)) continue;

    const messageTurn = turnAt[i] ?? 0;
    const turnAge = latestTurn - messageTurn;
    if (turnAge < ageAfterTurns) continue;

    const textBlocks = message.content.filter(
      (block): block is Extract<typeof block, { type: "text" }> =>
        block.type === "text",
    );
    if (textBlocks.length === 0) continue;

    const fullText = textBlocks.map((block) => block.text).join("\n");
    if (fullText.length < minChars) continue;

    const contentHash = createHash("sha256").update(fullText).digest("hex");
    const path = extractPathFromDetails(message.details);
    const artifactRef = await store.store(contentHash, fullText, {
      toolName: message.toolName,
      toolCallId: message.toolCallId,
      ...(path ? { path } : {}),
    });

    const handle: AgedObservationHandle = {
      artifactRef,
      toolName: message.toolName,
      toolCallId: message.toolCallId,
      ...(path ? { path } : {}),
      contentHash,
      originalChars: fullText.length,
      summary: summarizeText(fullText, summaryChars),
      turnIndex: messageTurn,
    };
    const handleText = formatHandleText(handle);
    const nonTextBlocks = message.content.filter((block) => block.type !== "text");
    const rawDetails = message.details;
    const existingDetails: JsonObject = isJsonObject(rawDetails)
      ? rawDetails
      : {};
    const handleJson: JsonObject = {
      artifactRef: handle.artifactRef,
      toolName: handle.toolName,
      toolCallId: handle.toolCallId,
      ...(handle.path ? { path: handle.path } : {}),
      contentHash: handle.contentHash,
      originalChars: handle.originalChars,
      summary: handle.summary,
      turnIndex: handle.turnIndex,
    };

    result[i] = {
      ...message,
      content: [{ type: "text", text: handleText }, ...nonTextBlocks],
      details: {
        ...existingDetails,
        [AGED_DETAIL_KEY]: handleJson,
      },
    };
    agedCount += 1;
    savedChars += Math.max(0, fullText.length - handleText.length);
    handles.push(handle);
  }

  return {
    messages: result,
    agedCount,
    savedChars,
    handles,
  };
}

/**
 * Fast synchronous check so hot turns with no stale large tool outputs avoid
 * paying an extra microtask await before compaction or provider dispatch.
 */
export function hasAgeableToolOutputs(
  messages: readonly AgentMessage[],
  ageAfterTurns = OBSERVATION_AGING_DEFAULT_TURN_THRESHOLD,
  minChars = OBSERVATION_AGING_DEFAULT_MIN_CHARS,
): boolean {
  const minTurnAge = Math.max(1, Math.floor(ageAfterTurns));
  const minLen = Math.max(1, Math.floor(minChars));
  let latestTurn = 0;
  for (const message of messages) {
    if (message?.role === "user") latestTurn += 1;
  }
  if (latestTurn < minTurnAge) return false;
  let currentTurn = 0;
  for (const message of messages) {
    if (message?.role === "user") {
      currentTurn += 1;
      continue;
    }
    if (latestTurn - currentTurn < minTurnAge) break;
    if (!message || message.role !== "toolResult") continue;
    if (isAgedObservationMessage(message)) continue;
    let totalLen = 0;
    let textCount = 0;
    for (const block of message.content) {
      if (block.type === "text") {
        totalLen += block.text.length + (textCount > 0 ? 1 : 0);
        textCount += 1;
        if (totalLen >= minLen) return true;
      }
    }
  }
  return false;
}

const hostObservationStores = new WeakMap<
  object,
  { store: ObservationAgingStore; hasAged: boolean }
>();

function observationEntryForHost(host: object): {
  store: ObservationAgingStore;
  hasAged: boolean;
} {
  let entry = hostObservationStores.get(host);
  if (!entry) {
    entry = { store: createMemoryObservationStore(), hasAged: false };
    hostObservationStores.set(host, entry);
  }
  return entry;
}

/** Return the per-host observation store backing aged tool output handles. */
export function observationStoreFor(host: object): ObservationAgingStore {
  return observationEntryForHost(host).store;
}

/** True once at least one tool output has been folded for `host`. */
export function hostHasAgedObservations(host: object): boolean {
  return hostObservationStores.get(host)?.hasAged === true;
}

/** Release the per-host observation store on runtime shutdown. */
export function disposeHostObservationStore(host: object): void {
  hostObservationStores.delete(host);
}

/** Fold stale large tool outputs into compact handles backed by `host`'s store. */
export async function applyObservationAging(
  host: object,
  messages: readonly AgentMessage[],
  options: Omit<ObservationAgingOptions, "store"> = {},
): Promise<ObservationAgingResult> {
  const entry = observationEntryForHost(host);
  const result = await ageStaleToolOutputs(messages, {
    ...options,
    store: entry.store,
  });
  if (result.agedCount > 0) {
    entry.hasAged = true;
  }
  return result;
}

/** Losslessly retrieve a previously aged tool output by strict CAS reference. */
export async function readAgedObservation(
  host: object,
  artifactRef: string,
): Promise<string | undefined> {
  if (!isValidAgedObservationRef(artifactRef)) {
    return undefined;
  }
  return retrieveAgedObservation(artifactRef, observationEntryForHost(host).store);
}

/** Build the model-callable tool that retrieves full payloads for aged observation handles. */
export function buildReadAgedObservationTool(host: object): AgentTool {
  return {
    name: READ_AGED_OBSERVATION_TOOL_NAME,
    label: "Read Aged Observation",
    description:
      "Retrieve the full original content of a folded/aged tool output handle using its `reread` reference (cas:sha256:<hex>).",
    parameters: Type.Object({
      artifactRef: Type.String({
        description: "The exact cas:sha256:<hex> reference printed in an aged tool output handle.",
      }),
    }),
    execute: async (_toolCallId, params) => {
      const ref =
        params && typeof params === "object" && "artifactRef" in params && typeof params.artifactRef === "string"
          ? params.artifactRef.trim()
          : "";
      if (!isValidAgedObservationRef(ref)) {
        return {
          content: [{ type: "text", text: "Invalid aged observation reference. Expected cas:sha256:<64-hex>." }],
          details: { error: "invalid_ref" },
        };
      }
      const content = await readAgedObservation(host, ref);
      if (content === undefined) {
        return {
          content: [{ type: "text", text: `Aged observation not found for reference: ${ref}` }],
          details: { error: "not_found", artifactRef: ref },
        };
      }
      return {
        content: [{ type: "text", text: content }],
        details: { artifactRef: ref, restoredChars: content.length },
      };
    },
  };
}
