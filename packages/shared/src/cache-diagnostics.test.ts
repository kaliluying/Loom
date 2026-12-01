import { describe, expect, it } from "vitest";
import {
  CACHE_WARMING_MODES,
  DEFAULT_CACHE_WARMING_MODE,
  DEFAULT_PROMPT_CACHE_RETENTION,
  PROMPT_CACHE_RETENTIONS,
  isCacheWarmingMode,
  isPromptCacheRetention,
  isPromptCacheTtlOverride,
  normalizeCacheWarmingMode,
  normalizePromptCacheRetention,
  normalizePromptCacheTtlOverride,
  resolveShowCacheDiagnostics,
} from "./cache-diagnostics.js";

describe("cache-diagnostics shared helpers", () => {
  it("validates cache warming modes", () => {
    for (const mode of CACHE_WARMING_MODES) {
      expect(isCacheWarmingMode(mode)).toBe(true);
    }
    expect(isCacheWarmingMode("auto")).toBe(false);
    expect(isCacheWarmingMode("")).toBe(false);
    expect(isCacheWarmingMode(undefined)).toBe(false);
    expect(isCacheWarmingMode(null)).toBe(false);
  });

  it("normalizes cache warming mode with idle as default", () => {
    expect(DEFAULT_CACHE_WARMING_MODE).toBe("idle");
    expect(normalizeCacheWarmingMode("off")).toBe("off");
    expect(normalizeCacheWarmingMode("streaming")).toBe("streaming");
    expect(normalizeCacheWarmingMode("idle")).toBe("idle");
    expect(normalizeCacheWarmingMode(undefined)).toBe("idle");
    expect(normalizeCacheWarmingMode("invalid")).toBe("idle");
  });

  it("validates and normalizes prompt cache retention with short as default", () => {
    for (const retention of PROMPT_CACHE_RETENTIONS) {
      expect(isPromptCacheRetention(retention)).toBe(true);
    }
    expect(DEFAULT_PROMPT_CACHE_RETENTION).toBe("short");
    expect(isPromptCacheRetention("none")).toBe(false);
    expect(normalizePromptCacheRetention("long")).toBe("long");
    expect(normalizePromptCacheRetention("short")).toBe("short");
    expect(normalizePromptCacheRetention(undefined)).toBe("short");
    expect(normalizePromptCacheRetention("bogus")).toBe("short");
  });

  it("validates and normalizes per-model prompt cache TTL overrides", () => {
    expect(isPromptCacheTtlOverride("auto")).toBe(true);
    expect(isPromptCacheTtlOverride("5m")).toBe(true);
    expect(isPromptCacheTtlOverride("1h")).toBe(true);
    expect(isPromptCacheTtlOverride("2h")).toBe(false);
    expect(normalizePromptCacheTtlOverride("5m")).toBe("5m");
    expect(normalizePromptCacheTtlOverride("1h")).toBe("1h");
    expect(normalizePromptCacheTtlOverride("auto")).toBeUndefined();
    expect(normalizePromptCacheTtlOverride(undefined)).toBeUndefined();
  });

  it("defaults showCacheDiagnostics to true unless explicitly false", () => {
    expect(resolveShowCacheDiagnostics(undefined)).toBe(true);
    expect(resolveShowCacheDiagnostics(null)).toBe(true);
    expect(resolveShowCacheDiagnostics({})).toBe(true);
    expect(resolveShowCacheDiagnostics({ showCacheDiagnostics: true })).toBe(true);
    expect(resolveShowCacheDiagnostics({ showCacheDiagnostics: "false" })).toBe(true);
    expect(resolveShowCacheDiagnostics({ showCacheDiagnostics: false })).toBe(false);
  });
});
