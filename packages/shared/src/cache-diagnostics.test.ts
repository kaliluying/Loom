import { describe, expect, it } from "vitest";
import {
  CACHE_WARMING_MODES,
  DEFAULT_CACHE_WARMING_MODE,
  isCacheWarmingMode,
  normalizeCacheWarmingMode,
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

  it("defaults showCacheDiagnostics to true unless explicitly false", () => {
    expect(resolveShowCacheDiagnostics(undefined)).toBe(true);
    expect(resolveShowCacheDiagnostics(null)).toBe(true);
    expect(resolveShowCacheDiagnostics({})).toBe(true);
    expect(resolveShowCacheDiagnostics({ showCacheDiagnostics: true })).toBe(true);
    expect(resolveShowCacheDiagnostics({ showCacheDiagnostics: "false" })).toBe(true);
    expect(resolveShowCacheDiagnostics({ showCacheDiagnostics: false })).toBe(false);
  });
});
