export const CACHE_WARMING_MODES = ["off", "streaming", "idle"] as const;

export type CacheWarmingMode = (typeof CACHE_WARMING_MODES)[number];

export const DEFAULT_CACHE_WARMING_MODE: CacheWarmingMode = "idle";

/** Prompt-cache TTL used to attribute misses to idle expiry (5 minutes). */
export const CACHE_IDLE_TTL_MS = 5 * 60 * 1000;

export function isCacheWarmingMode(value: unknown): value is CacheWarmingMode {
  return value === "off" || value === "streaming" || value === "idle";
}

export function normalizeCacheWarmingMode(value: unknown): CacheWarmingMode {
  return isCacheWarmingMode(value) ? value : DEFAULT_CACHE_WARMING_MODE;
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
  reason?: string;
};
