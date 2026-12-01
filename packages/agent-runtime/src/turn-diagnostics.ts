import type { Api, AssistantMessage, Message, Model } from "@earendil-works/pi-ai";
import type {
  CacheMissDiagnostic,
  ContextCompactionRecord,
  MessageUsage,
  ReasoningDropDiagnostic,
  UiMessage,
} from "@pi-desktop/shared";

/** Per-turn misses at or below this are cache breakpoint granularity noise. */
export const CACHE_MISS_NOISE_FLOOR_TOKENS = 1_024;
/** Only surface inline UI warnings when missed tokens or extra spend are material. */
export const CACHE_MISS_NOTICE_MIN_TOKENS = 20_000;
export const CACHE_MISS_NOTICE_MIN_COST = 0.1;

type PreviousCacheRequest = {
  promptTokens: number;
  modelKey: string;
  timestamp: number;
  reportedCache: boolean;
};

function positiveInt(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

export function promptTokensFromUsage(usage: MessageUsage | undefined): number {
  if (!usage) return 0;
  return (
    positiveInt(usage.inputTokens) +
    positiveInt(usage.cacheReadTokens) +
    positiveInt(usage.cacheWriteTokens)
  );
}

/**
 * Tracks prompt cache baseline across turns and cache-warming refreshes so
 * significant cache misses can be flagged with idle duration and model-switch
 * context.
 */
export class SessionCacheTracker {
  private prev?: PreviousCacheRequest;

  reset(): void {
    this.prev = undefined;
  }

  recordWarm(input: { modelKey: string; promptTokens: number; timestamp: number }): void {
    if (input.promptTokens <= 0) return;
    this.prev = {
      promptTokens: input.promptTokens,
      modelKey: input.modelKey,
      timestamp: input.timestamp,
      reportedCache: true,
    };
  }

  hydrateFromHistory(
    messages: readonly UiMessage[],
    compaction?: ContextCompactionRecord,
  ): void {
    this.reset();
    let tail = messages;
    if (compaction?.throughMessageId) {
      const idx = messages.findIndex((msg) => msg.id === compaction.throughMessageId);
      if (idx < 0) return;
      tail = messages.slice(idx + 1);
    }
    for (const msg of tail) {
      if (msg.role !== "assistant" || msg.status === "error" || msg.status === "aborted") {
        continue;
      }
      const usage = msg.usage;
      const promptTokens = promptTokensFromUsage(usage);
      if (promptTokens <= 0) continue;
      const cacheRead = positiveInt(usage?.cacheReadTokens);
      const cacheWrite = positiveInt(usage?.cacheWriteTokens);
      const timestamp = Date.parse(msg.createdAt);
      this.prev = {
        promptTokens,
        modelKey: `${msg.providerId ?? ""}/${msg.modelId ?? ""}`,
        timestamp: Number.isFinite(timestamp) ? timestamp : 0,
        reportedCache: (this.prev?.reportedCache ?? false) || cacheRead + cacheWrite > 0,
      };
    }
  }

  observeAssistantMessage(input: {
    modelKey: string;
    usage?: MessageUsage;
    timestamp: number;
    ttlMs?: number;
    modelCacheReadRatePerMillion?: number;
  }): CacheMissDiagnostic | undefined {
    const usage = input.usage;
    const inputTokens = positiveInt(usage?.inputTokens);
    const cacheReadTokens = positiveInt(usage?.cacheReadTokens);
    const cacheWriteTokens = positiveInt(usage?.cacheWriteTokens);
    const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
    if (promptTokens <= 0) {
      return undefined;
    }

    const previous = this.prev;
    const reportedCacheNow = cacheReadTokens + cacheWriteTokens > 0;
    this.prev = {
      promptTokens,
      modelKey: input.modelKey,
      timestamp: input.timestamp,
      reportedCache: (previous?.reportedCache ?? false) || reportedCacheNow,
    };

    if (!previous || (!reportedCacheNow && !previous.reportedCache)) {
      return undefined;
    }

    const missedTokens = Math.min(previous.promptTokens, promptTokens) - cacheReadTokens;
    if (missedTokens <= CACHE_MISS_NOISE_FLOOR_TOKENS) {
      return undefined;
    }

    const paidTokens = inputTokens + cacheWriteTokens;
    const costInput = usage?.cost?.input ?? 0;
    const costWrite = usage?.cost?.cacheWrite ?? 0;
    const costRead = usage?.cost?.cacheRead ?? 0;
    const paidPerToken = paidTokens > 0 ? (costInput + costWrite) / paidTokens : 0;
    const readPerToken =
      cacheReadTokens > 0
        ? costRead / cacheReadTokens
        : (input.modelCacheReadRatePerMillion ?? 0) / 1_000_000;
    const missedCost = missedTokens * Math.max(0, paidPerToken - readPerToken);

    if (
      missedTokens < CACHE_MISS_NOTICE_MIN_TOKENS &&
      missedCost < CACHE_MISS_NOTICE_MIN_COST
    ) {
      return undefined;
    }

    return {
      kind: "cache_miss",
      missedTokens,
      missedCost,
      idleMs: Math.max(0, input.timestamp - previous.timestamp),
      ...(typeof input.ttlMs === "number" && input.ttlMs > 0 ? { ttlMs: input.ttlMs } : {}),
      modelChanged: input.modelKey !== previous.modelKey,
    };
  }
}

const PROVIDER_REASONING_DROP_SPECS: ReadonlyArray<{
  diagnosticType: string;
  provider: string;
  droppedType: string;
}> = [
  {
    diagnosticType: "anthropic_input_transformations",
    provider: "Anthropic",
    droppedType: "thinking_dropped",
  },
  {
    diagnosticType: "openai_input_transformations",
    provider: "OpenAI",
    droppedType: "reasoning",
  },
];

const MAX_REASONS = 6;

/** Extract reasoning-drop diagnostics reported by upstream providers on `AssistantMessage`. */
export function extractProviderReasoningDrops(
  message: Pick<AssistantMessage, "diagnostics"> | undefined,
): ReasoningDropDiagnostic[] {
  const diagnostics = message?.diagnostics;
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return [];
  const results: ReasoningDropDiagnostic[] = [];
  for (const spec of PROVIDER_REASONING_DROP_SPECS) {
    for (const diagnostic of diagnostics) {
      if (!diagnostic || diagnostic.type !== spec.diagnosticType) continue;
      const transformations = diagnostic.details?.transformations;
      if (!Array.isArray(transformations)) continue;
      const dropped = transformations.filter(
        (entry): entry is { type?: unknown; reason?: unknown } =>
          entry !== null &&
          typeof entry === "object" &&
          (entry as { type?: unknown }).type === spec.droppedType,
      );
      if (dropped.length === 0) continue;
      const reasons = new Set<string>();
      for (const entry of dropped) {
        if (typeof entry.reason === "string" && entry.reason.trim()) {
          reasons.add(entry.reason.trim());
          if (reasons.size >= MAX_REASONS) break;
        }
      }
      results.push({
        kind: "reasoning_drop",
        source: "provider",
        provider: spec.provider,
        count: dropped.length,
        ...(reasons.size > 0 ? { reasons: [...reasons] } : {}),
      });
    }
  }
  return results;
}

/**
 * Inspect outbound wire context right before dispatch to detect thinking blocks
 * that the adapter/transform layer will strip (cross-model switches or missing
 * signatures on OpenAI Responses APIs).
 */
export function detectTransformReasoningDrops(
  messages: readonly Message[],
  targetModel: Pick<Model<Api>, "api" | "provider" | "id">,
): ReasoningDropDiagnostic | undefined {
  let count = 0;
  const reasons = new Set<string>();
  const isResponsesApi =
    targetModel.api === "openai-responses" ||
    targetModel.api === "openai-codex-responses";

  for (const message of messages) {
    if (!message || message.role !== "assistant" || !Array.isArray(message.content)) {
      continue;
    }
    const isSameModel =
      message.provider === targetModel.provider &&
      message.api === targetModel.api &&
      message.model === targetModel.id;

    for (const block of message.content) {
      if (!block || typeof block !== "object" || block.type !== "thinking") continue;
      const hasSignature =
        typeof block.thinkingSignature === "string" &&
        block.thinkingSignature.trim().length > 0;
      const hasText =
        typeof block.thinking === "string" && block.thinking.trim().length > 0;
      const nonTrivial = Boolean(block.redacted) || hasSignature || hasText;
      if (!nonTrivial) continue;

      if (!isSameModel) {
        count += 1;
        reasons.add("model_changed");
      } else if (isResponsesApi && !block.redacted && !hasSignature) {
        count += 1;
        reasons.add("missing_signature");
      }
    }
  }

  if (count === 0) return undefined;
  return {
    kind: "reasoning_drop",
    source: "transform",
    count,
    reasons: [...reasons],
  };
}

function dropKey(diagnostic: ReasoningDropDiagnostic): string {
  return `${diagnostic.source}:${diagnostic.provider ?? ""}`;
}

/**
 * Suppresses repeated identical reasoning-drop warnings across consecutive turns
 * (e.g. a single earlier model switch that stays in context), while still
 * surfacing newly introduced drops or increases in dropped count.
 */
export class SessionReasoningDropTracker {
  private readonly lastCounts = new Map<string, number>();

  reset(): void {
    this.lastCounts.clear();
  }

  hydrateFromHistory(
    messages: readonly UiMessage[],
    compaction?: ContextCompactionRecord,
  ): void {
    this.reset();
    let tail = messages;
    if (compaction?.throughMessageId) {
      const idx = messages.findIndex((msg) => msg.id === compaction.throughMessageId);
      if (idx < 0) return;
      tail = messages.slice(idx + 1);
    }
    for (let index = tail.length - 1; index >= 0; index -= 1) {
      const msg = tail[index];
      if (msg.role !== "assistant") continue;
      for (const diagnostic of msg.diagnostics ?? []) {
        if (diagnostic.kind !== "reasoning_drop") continue;
        this.lastCounts.set(dropKey(diagnostic), diagnostic.count);
      }
      break;
    }
  }

  filterNew(candidates: readonly ReasoningDropDiagnostic[]): ReasoningDropDiagnostic[] {
    const activeKeys = new Set<string>();
    const emitted: ReasoningDropDiagnostic[] = [];

    for (const candidate of candidates) {
      if (candidate.count <= 0) continue;
      const key = dropKey(candidate);
      activeKeys.add(key);
      const previousCount = this.lastCounts.get(key) ?? 0;
      this.lastCounts.set(key, candidate.count);
      if (candidate.count > previousCount) {
        emitted.push(candidate);
      }
    }

    for (const existingKey of [...this.lastCounts.keys()]) {
      if (!activeKeys.has(existingKey)) {
        this.lastCounts.delete(existingKey);
      }
    }

    return emitted;
  }
}
