import { nonNegativeNumber } from "./non-negative.ts";
import {
  effectiveContextWindow,
  modelWireIdsEqual,
  type CacheWarmingStatusSummary,
  type ContextUsageDisplay,
  type MessageUsage,
  type ModelBinding,
  type ModelInfo,
  type ProviderPublic,
  type ToolTokenUsage,
  type UiMessage,
  type UsageOperation,
} from "@loom/shared";

export const DEFAULT_CONTEXT_WINDOW = 128_000;

function positiveTokenCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

export function usageTokenTotal(usage: MessageUsage): number {
  const reportedTotal = positiveTokenCount(usage.totalTokens);
  if (reportedTotal > 0) return reportedTotal;
  return positiveTokenCount(usage.inputTokens) + positiveTokenCount(usage.outputTokens);
}

/**
 * Occupancy of one model request: `input + output + cache.read + cache.write`
 * on that request. `output` already carries the reasoning tokens — Chat
 * Completions reports `completion_tokens` including `reasoning_tokens`,
 * Responses reports `output_tokens` including `reasoning_tokens`, and Google
 * reports `candidatesTokenCount + thoughtsTokenCount` — so `reasoningTokens`
 * is a subset and must not be added again. Cache reads from earlier tool-loop
 * calls are not occupancy.
 */
export function contextOccupancyTokens(usage: MessageUsage): number {
  const occupancy =
    positiveTokenCount(usage.inputTokens) +
    positiveTokenCount(usage.outputTokens) +
    positiveTokenCount(usage.cacheReadTokens) +
    positiveTokenCount(usage.cacheWriteTokens);
  return occupancy > 0 ? occupancy : usageTokenTotal(usage);
}

export type TurnUsageBreakdown = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
};

/**
 * Token composition of one visual turn, built from the `usage` that
 * `getAssistantTurnSummary` already aggregated across the turn's assistant
 * messages.
 *
 * `totalTokens` is deliberately the sum of the four buckets and never the
 * provider-reported `usage.totalTokens`, which can be rounded or omit cache
 * buckets. Reasoning tokens are already part of `outputTokens`, so they are
 * never added again. Subagent spend stays out: only the parent messages'
 * usage is aggregated here, consistent with ADR 0171.
 *
 * This is a turn aggregate, unlike the composer context inspector, which
 * describes only the newest model request (D355 / ADR 0193).
 */
export function turnUsageBreakdown(usage?: MessageUsage): TurnUsageBreakdown {
  const inputTokens = positiveTokenCount(usage?.inputTokens);
  const outputTokens = positiveTokenCount(usage?.outputTokens);
  const cacheReadTokens = positiveTokenCount(usage?.cacheReadTokens);
  const cacheWriteTokens = positiveTokenCount(usage?.cacheWriteTokens);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens:
      inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
  };
}

export function latestMessageUsage(messages: UiMessage[]): MessageUsage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].usage) return messages[index].usage;
  }
  return undefined;
}

function modelContextWindow(model: ModelInfo | undefined): number | undefined {
  const value = positiveTokenCount(model?.contextWindow);
  return value > 0 ? value : undefined;
}

function providerContextWindow(provider: ProviderPublic | undefined): number | undefined {
  const value = positiveTokenCount(provider?.contextWindow);
  return value > 0 ? value : undefined;
}

/**
 * The saved binding for a model, reduced to the fields the window resolver
 * needs. The provenance travels with the value, so a catalog snapshot follows
 * models.dev while a hand-edited number stays the user's.
 */
function bindingContextWindow(
  provider: ProviderPublic | undefined,
  modelId: string | undefined,
): Pick<ModelBinding, "contextWindow" | "contextWindowSource"> | undefined {
  if (!provider || !modelId) return undefined;
  const binding = provider.models?.find((candidate) =>
    candidate.id.trim().toLowerCase() === modelId.trim().toLowerCase(),
  );
  if (!binding) return undefined;
  const value = positiveTokenCount(binding.contextWindow);
  return value > 0
    ? {
        contextWindow: value,
        contextWindowSource: binding.contextWindowSource,
      }
    : undefined;
}

export function resolveContextWindow(
  providerId: string | undefined,
  modelId: string | undefined,
  providerModels: Record<string, ModelInfo[]>,
  providers: ProviderPublic[],
): number {
  const provider = providers.find((candidate) => candidate.id === providerId);
  const catalogModel = modelId
    ? providerId
      ? providerModels[providerId]?.find((model) => modelWireIdsEqual(model.modelId, modelId))
      : Object.values(providerModels)
          .flat()
          .find((model) => modelWireIdsEqual(model.modelId, modelId))
    : undefined;
  const catalogWindow = modelContextWindow(catalogModel);
  const configured = bindingContextWindow(provider, modelId);
  const configuredWindow = effectiveContextWindow(
    catalogWindow,
    configured?.contextWindow,
    configured?.contextWindowSource,
  );
  if (configuredWindow) return configuredWindow;

  // An enriched provider window may describe a different configured model.
  const providerWindow = !modelId || !provider?.models?.length
    ? providerContextWindow(provider)
    : undefined;
  return providerWindow ?? DEFAULT_CONTEXT_WINDOW;
}

export type ContextUsage = {
  usedTokens: number;
  remainingTokens: number;
  usedRatio: number;
  remainingRatio: number;
  usedPercent: number;
  remainingPercent: number;
};

export function calculateContextUsage(
  usage: MessageUsage,
  contextWindow: number,
): ContextUsage {
  const safeWindow = positiveTokenCount(contextWindow) || DEFAULT_CONTEXT_WINDOW;
  const usedTokens = contextOccupancyTokens(usage);
  const usedRatio = Math.min(1, usedTokens / safeWindow);
  const remainingRatio = 1 - usedRatio;
  const usedPercent = Math.round(usedRatio * 100);

  return {
    usedTokens,
    remainingTokens: Math.max(0, safeWindow - usedTokens),
    usedRatio,
    remainingRatio,
    usedPercent,
    remainingPercent: 100 - usedPercent,
  };
}

/**
 * Which figure the composer ring and its summary lead with (D398). Absent or
 * unrecognised values keep the remaining-capacity default, so a persisted
 * typo never blanks the trigger.
 */
export function resolveContextUsageDisplay(value: unknown): ContextUsageDisplay {
  return value === "used" ? "used" : "remaining";
}

export type ContextUsageView = {
  display: ContextUsageDisplay;
  /** Percentage the trigger, heading, and popover lead with. */
  percent: number;
  /** Token count matching `percent`. */
  tokens: number;
  /** Ring arc fill, 0–1, matching `percent`. */
  ratio: number;
};

/**
 * Pick the leading percentage/token pair for the configured display mode.
 * Capacity colors stay on `ContextUsage.remainingPercent` in both modes, so
 * "used 78%" still warns when only 22% is left.
 */
export function contextUsageView(
  usage: ContextUsage,
  display: ContextUsageDisplay,
): ContextUsageView {
  return display === "used"
    ? {
        display,
        percent: usage.usedPercent,
        tokens: usage.usedTokens,
        ratio: usage.usedRatio,
      }
    : {
        display,
        percent: usage.remainingPercent,
        tokens: usage.remainingTokens,
        ratio: usage.remainingRatio,
      };
}

function serializedLength(value: unknown): number {
  if (typeof value === "string") return value.length;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return String(value).length;
  }
}

/**
 * Estimate the context footprint of a historical tool row when it predates
 * runtime-provided usage metadata. The runtime uses the same four characters
 * per token heuristic for its durable estimate.
 */
export function estimateToolTokenUsage(
  message: Pick<UiMessage, "toolName" | "toolArgs" | "toolResult" | "content">,
): ToolTokenUsage {
  const argumentChars = serializedLength({
    tool: message.toolName ?? "",
    arguments: message.toolArgs ?? null,
  });
  const resultChars = serializedLength(
    message.toolResult ?? message.content ?? "",
  );
  const argumentTokens = Math.ceil(argumentChars / 4);
  const resultTokens = Math.ceil(resultChars / 4);

  return {
    argumentTokens,
    resultTokens,
    totalTokens: argumentTokens + resultTokens,
    estimated: true,
  };
}

export function toolTokenUsage(message: UiMessage): ToolTokenUsage {
  return message.toolUsage ?? estimateToolTokenUsage(message);
}

export type ToolTokenUsageSummary = {
  toolName?: string;
  callCount: number;
  argumentTokens: number;
  resultTokens: number;
  totalTokens: number;
  durationMs?: number;
  estimated: true;
};

/** Group repeated tool calls while preserving first-seen execution order. */
export function aggregateToolTokenUsage(
  messages: UiMessage[],
): ToolTokenUsageSummary[] {
  const groups = new Map<string, ToolTokenUsageSummary>();

  for (const message of messages) {
    const toolName = message.toolName?.trim() || undefined;
    const key = toolName ?? "__unknown_tool__";
    const usage = toolTokenUsage(message);
    const durationMs = nonNegativeNumber(message.toolDurationMs);
    const existing = groups.get(key);

    if (existing) {
      existing.callCount += 1;
      existing.argumentTokens += usage.argumentTokens;
      existing.resultTokens += usage.resultTokens;
      existing.totalTokens += usage.totalTokens;
      if (durationMs !== undefined) {
        existing.durationMs = (existing.durationMs ?? 0) + durationMs;
      }
      continue;
    }

    groups.set(key, {
      toolName,
      callCount: 1,
      argumentTokens: usage.argumentTokens,
      resultTokens: usage.resultTokens,
      totalTokens: usage.totalTokens,
      durationMs,
      estimated: true,
    });
  }

  return [...groups.values()];
}

export function calculateTokenRate(
  outputTokens: number,
  responseDurationMs: number | undefined,
): number | undefined {
  if (
    !Number.isFinite(outputTokens) ||
    outputTokens <= 0 ||
    !Number.isFinite(responseDurationMs) ||
    responseDurationMs === undefined ||
    responseDurationMs <= 0
  ) {
    return undefined;
  }
  return Math.round(outputTokens / (responseDurationMs / 1000));
}

/**
 * Estimate visible assistant output when an interrupted provider response does
 * not include final usage. This mirrors the runtime's durable fallback.
 */
export function estimateResponseOutputTokens(
  message: Pick<UiMessage, "content" | "thinking">,
): number | undefined {
  const visible = `${message.thinking ?? ""}${message.content ?? ""}`.trim();
  return visible ? Math.max(1, Math.ceil(Array.from(visible).length / 4)) : undefined;
}

/** Add the timing metadata needed to show throughput immediately after stop. */
export function settleStoppedAssistantMetrics(
  message: UiMessage,
  stoppedAtMs = Date.now(),
): UiMessage {
  const createdAtMs = Date.parse(message.createdAt);
  const responseDurationMs =
    message.responseDurationMs ??
    (Number.isFinite(createdAtMs) ? Math.max(1, stoppedAtMs - createdAtMs) : undefined);
  const responseOutputTokens =
    positiveTokenCount(message.usage?.outputTokens) > 0
      ? message.responseOutputTokens
      : message.responseOutputTokens ?? estimateResponseOutputTokens(message);

  return {
    ...message,
    responseDurationMs,
    responseOutputTokens,
  };
}

/**
 * Calculate the provider-reported prompt cache hit rate.
 * `inputTokens` is the uncached prompt portion and `cacheReadTokens` is the
 * portion served from cache, so cache writes do not affect this denominator.
 */
export function calculateCacheRate(
  inputTokens: number,
  cacheReadTokens: number | undefined,
): number | undefined {
  if (
    !Number.isFinite(inputTokens) ||
    inputTokens < 0 ||
    cacheReadTokens === undefined ||
    !Number.isFinite(cacheReadTokens) ||
    cacheReadTokens < 0
  ) {
    return undefined;
  }

  const promptTokens = inputTokens + cacheReadTokens;
  if (promptTokens <= 0) return undefined;
  return Math.round((cacheReadTokens / promptTokens) * 100);
}

export function formatUsdCompact(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount < 0.001) return "<$0.001";
  if (amount < 0.01) return `$${amount.toFixed(3)}`;
  return `$${amount.toFixed(2)}`;
}

export function formatUsageCost(
  amount: number,
  costStatus?: MessageUsage["costStatus"],
): string {
  const formatted = formatUsdCompact(amount);
  return costStatus === "estimated" ? `~${formatted}` : formatted;
}

export type TurnCostBreakdown = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  estimated: boolean;
  formattedTotal: string;
};

/**
 * Extract displayable USD cost breakdown for one turn.
 * Returns null when cost metadata is absent, zero, or marked `unknown`.
 */
export function turnCostBreakdown(usage?: MessageUsage): TurnCostBreakdown | null {
  if (!usage || usage.costStatus === "unknown" || !usage.cost) return null;
  const total = positiveCost(usage.cost.total);
  if (total <= 0) return null;
  const input = positiveCost(usage.cost.input);
  const output = positiveCost(usage.cost.output);
  const cacheRead = positiveCost(usage.cost.cacheRead);
  const cacheWrite = positiveCost(usage.cost.cacheWrite);
  const estimated = usage.costStatus === "estimated";
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total,
    estimated,
    formattedTotal: formatUsageCost(total, usage.costStatus),
  };
}

export type SessionModelCostRow = {
  modelId: string;
  turns: number;
  cost: number;
  cacheRate?: number;
};

export type SessionCacheCostSummary = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  sessionCacheRate: number | undefined;
  messageCost: number;
  warmCost: number;
  totalCost: number;
  costStatus?: MessageUsage["costStatus"];
  cacheMissCount: number;
  cacheMissTokens: number;
  cacheMissCost: number;
  byModel: SessionModelCostRow[];
  hasData: boolean;
};

function positiveCost(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function hasKnownUsageCost(usage: Pick<MessageUsage, "cost" | "costStatus">): boolean {
  return usage.costStatus !== "unknown" && positiveCost(usage.cost?.total) > 0;
}

function shouldReplaceOperation(
  previous: UsageOperation | undefined,
  candidate: UsageOperation,
): boolean {
  if (!previous) return true;
  if (candidate.totalTokens > previous.totalTokens) return true;
  if (candidate.totalTokens < previous.totalTokens) return false;
  if (!hasKnownUsageCost(previous) && hasKnownUsageCost(candidate)) return true;
  return hasKnownUsageCost(candidate) && candidate.costStatus === "reported";
}

/**
 * Aggregate cumulative cache hit rate, session spend (including cache-warming
 * refreshes), and wasted cache-miss spend across parent-session assistant rows.
 * Subagent messages are excluded so inspector totals match ADR 0171.
 *
 * Uses `turnUsage ?? usage`, deduplicates physical `operationId` records across
 * multi-step turns so terminal rollups never double-count earlier steps, and
 * ignores costs whose `costStatus` is `"unknown"`.
 */
export function summarizeSessionCacheAndCost(
  messages: readonly UiMessage[],
  cacheWarming?: CacheWarmingStatusSummary,
): SessionCacheCostSummary {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let messageCost = 0;
  let cacheMissCount = 0;
  let cacheMissTokens = 0;
  let cacheMissCost = 0;
  let hasReportedCost = false;
  let hasEstimatedCost = false;
  let hasUnknownCost = false;
  let hasUnmarkedCost = false;

  const modelBuckets = new Map<
    string,
    { turns: number; cost: number; input: number; cacheRead: number }
  >();
  const seenOperations = new Map<
    string,
    { record: UsageOperation; fallbackModelId?: string }
  >();
  const legacyRecords: Array<{ usage: MessageUsage; fallbackModelId?: string }> = [];

  for (const message of messages) {
    if (message.role !== "assistant" || message.parentToolCallId) continue;

    if (message.diagnostics) {
      for (const diagnostic of message.diagnostics) {
        if (diagnostic.kind !== "cache_miss") continue;
        cacheMissCount += 1;
        cacheMissTokens += positiveTokenCount(diagnostic.missedTokens);
        cacheMissCost += positiveCost(diagnostic.missedCost);
      }
    }

    const usage = message.turnUsage ?? message.usage;
    if (!usage) continue;
    const fallbackModelId = message.modelId?.trim() || undefined;

    if (usage.operations?.length) {
      for (const operation of usage.operations) {
        const existing = seenOperations.get(operation.operationId);
        if (shouldReplaceOperation(existing?.record, operation)) {
          seenOperations.set(operation.operationId, {
            record: operation,
            fallbackModelId: operation.modelId?.trim() || fallbackModelId || existing?.fallbackModelId,
          });
        }
      }
      continue;
    }

    if (usage.operationId) {
      const { operations: _operations, aggregation: _aggregation, ...operationRecord } = usage;
      const operation: UsageOperation = { ...operationRecord, operationId: usage.operationId };
      const existing = seenOperations.get(operation.operationId);
      if (shouldReplaceOperation(existing?.record, operation)) {
        seenOperations.set(operation.operationId, {
          record: operation,
          fallbackModelId: operation.modelId?.trim() || fallbackModelId || existing?.fallbackModelId,
        });
      }
      continue;
    }

    legacyRecords.push({ usage, fallbackModelId });
  }

  const allRecords: Array<{ usage: MessageUsage; fallbackModelId?: string }> = [
    ...legacyRecords,
    ...[...seenOperations.values()].map(({ record, fallbackModelId }) => ({
      usage: record,
      fallbackModelId,
    })),
  ];

  for (const { usage, fallbackModelId } of allRecords) {
    const msgInput = positiveTokenCount(usage.inputTokens);
    const msgOutput = positiveTokenCount(usage.outputTokens);
    const msgCacheRead = positiveTokenCount(usage.cacheReadTokens);
    const msgCacheWrite = positiveTokenCount(usage.cacheWriteTokens);
    const isUnknown = usage.costStatus === "unknown";
    const msgCost = isUnknown ? 0 : positiveCost(usage.cost?.total);

    if (isUnknown) {
      hasUnknownCost = true;
    } else if (msgCost > 0) {
      if (usage.costStatus === "reported") hasReportedCost = true;
      else if (usage.costStatus === "estimated") hasEstimatedCost = true;
      else hasUnmarkedCost = true;
    }

    inputTokens += msgInput;
    outputTokens += msgOutput;
    cacheReadTokens += msgCacheRead;
    cacheWriteTokens += msgCacheWrite;
    messageCost += msgCost;

    const modelId = usage.modelId?.trim() || fallbackModelId;
    if (modelId && (msgInput > 0 || msgOutput > 0 || msgCacheRead > 0 || msgCacheWrite > 0 || msgCost > 0)) {
      const existing = modelBuckets.get(modelId) ?? {
        turns: 0,
        cost: 0,
        input: 0,
        cacheRead: 0,
      };
      existing.turns += 1;
      existing.cost += msgCost;
      existing.input += msgInput;
      existing.cacheRead += msgCacheRead;
      modelBuckets.set(modelId, existing);
    }
  }

  const warmCost = positiveCost(cacheWarming?.totalWarmCost);
  const totalCost = messageCost + warmCost;
  const costStatus: MessageUsage["costStatus"] =
    totalCost <= 0
      ? hasUnknownCost
        ? "unknown"
        : undefined
      : hasEstimatedCost || hasUnknownCost
        ? "estimated"
        : hasReportedCost && !hasUnmarkedCost && warmCost <= 0
          ? "reported"
          : undefined;
  const sessionCacheRate = calculateCacheRate(inputTokens, cacheReadTokens);

  const byModel: SessionModelCostRow[] = [...modelBuckets.entries()]
    .map(([modelId, bucket]) => ({
      modelId,
      turns: bucket.turns,
      cost: bucket.cost,
      cacheRate: calculateCacheRate(bucket.input, bucket.cacheRead),
    }))
    .filter((row) => row.cost > 0 || row.cacheRate !== undefined)
    .sort((left, right) => right.cost - left.cost || right.turns - left.turns);

  const hasData =
    totalCost > 0 ||
    sessionCacheRate !== undefined ||
    cacheMissCount > 0 ||
    (cacheWarming?.warmCount ?? 0) > 0;

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    sessionCacheRate,
    messageCost,
    warmCost,
    totalCost,
    ...(costStatus ? { costStatus } : {}),
    cacheMissCount,
    cacheMissTokens,
    cacheMissCost,
    byModel,
    hasData,
  };
}
