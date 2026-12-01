export const CACHE_WARMING_MODES = ["off", "streaming", "idle"] as const;

export type CacheWarmingMode = (typeof CACHE_WARMING_MODES)[number];

export const DEFAULT_CACHE_WARMING_MODE: CacheWarmingMode = "idle";

export const PROMPT_CACHE_RETENTIONS = ["short", "long"] as const;

export type PromptCacheRetention = (typeof PROMPT_CACHE_RETENTIONS)[number];

export const DEFAULT_PROMPT_CACHE_RETENTION: PromptCacheRetention = "short";

export const PROMPT_CACHE_TTL_OVERRIDES = ["auto", "5m", "1h"] as const;

export type PromptCacheTtlOverride = (typeof PROMPT_CACHE_TTL_OVERRIDES)[number];

/** Prompt-cache TTL used to attribute misses to idle expiry (5 minutes). */
export const CACHE_IDLE_TTL_MS = 5 * 60 * 1000;

export function isCacheWarmingMode(value: unknown): value is CacheWarmingMode {
  return value === "off" || value === "streaming" || value === "idle";
}

export function normalizeCacheWarmingMode(value: unknown): CacheWarmingMode {
  return isCacheWarmingMode(value) ? value : DEFAULT_CACHE_WARMING_MODE;
}

export function isPromptCacheRetention(value: unknown): value is PromptCacheRetention {
  return value === "short" || value === "long";
}

export function normalizePromptCacheRetention(value: unknown): PromptCacheRetention {
  return isPromptCacheRetention(value) ? value : DEFAULT_PROMPT_CACHE_RETENTION;
}

export function isPromptCacheTtlOverride(value: unknown): value is PromptCacheTtlOverride {
  return value === "auto" || value === "5m" || value === "1h";
}

export function normalizePromptCacheTtlOverride(
  value: unknown,
): PromptCacheTtlOverride | undefined {
  return value === "5m" || value === "1h" ? value : undefined;
}

export function resolveShowCacheDiagnostics(
  settings?: { showCacheDiagnostics?: unknown } | null,
): boolean {
  return settings?.showCacheDiagnostics !== false;
}

export type CacheMissDiagnostic = {
  kind: "cache_miss";
  missedTokens: number;
  missedCost: number;
  idleMs: number;
  ttlMs?: number;
  modelChanged: boolean;
};

export type ReasoningDropSource = "provider" | "transform";

export type ReasoningDropDiagnostic = {
  kind: "reasoning_drop";
  source: ReasoningDropSource;
  provider?: string;
  count: number;
  reasons?: string[];
};

export type MessageDiagnostic = CacheMissDiagnostic | ReasoningDropDiagnostic;

export type CacheWarmingStatusSummary = {
  mode: CacheWarmingMode;
  state: "inactive" | "scheduled" | "refreshing";
  nextWarmAt?: number;
  warmCount: number;
  lastWarmedAt?: number;
  lastWarmCost?: number;
  totalWarmCost?: number;
  reason?: string;
};
