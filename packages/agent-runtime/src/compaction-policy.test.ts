import { describe, expect, it } from "vitest";
import {
  COMPACTION_FALLBACK_MARKER,
  COMPACTION_FALLBACK_NO_SUMMARY,
  compactionEnabled,
  contextBudgetReminder,
  contextFallbackReminder,
  resolveCompactionStrategy,
  stripCompactionFallbackNotice,
} from "./compaction-policy.js";

describe("compaction policy", () => {
  it("keeps a carried summary and drops a notice-only fallback", () => {
    expect(
      stripCompactionFallbackNotice(`kept summary\n\n${COMPACTION_FALLBACK_MARKER}\nnotice`),
    ).toBe("kept summary");
    expect(
      stripCompactionFallbackNotice(
        `${COMPACTION_FALLBACK_NO_SUMMARY}\n\n${COMPACTION_FALLBACK_MARKER}`,
      ),
    ).toBeUndefined();
    expect(stripCompactionFallbackNotice("plain summary")).toBe("plain summary");
  });

  it("enables compaction unless a caller turns it off", () => {
    expect(compactionEnabled(undefined)).toBe(true);
    expect(compactionEnabled({ enabled: false })).toBe(false);
  });

  it("names the remaining budget and the hard boundary", () => {
    expect(contextBudgetReminder(12_000)).toContain("12,000");
    expect(contextBudgetReminder(12_000)).toContain("new_context");
    expect(contextFallbackReminder()).toContain("at its limit");
  });

  it("defaults to a summary unless the process asks for a fresh window", () => {
    const previous = process.env.PI_DESKTOP_COMPACTION_STRATEGY;
    delete process.env.PI_DESKTOP_COMPACTION_STRATEGY;
    expect(resolveCompactionStrategy()).toBe("summary");
    expect(resolveCompactionStrategy("fresh_window")).toBe("fresh_window");
    process.env.PI_DESKTOP_COMPACTION_STRATEGY = "fresh_window";
    expect(resolveCompactionStrategy()).toBe("fresh_window");
    if (previous === undefined) delete process.env.PI_DESKTOP_COMPACTION_STRATEGY;
    else process.env.PI_DESKTOP_COMPACTION_STRATEGY = previous;
  });
});
