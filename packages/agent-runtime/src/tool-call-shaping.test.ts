import { describe, expect, it } from "vitest";
import {
  appendToolProgress,
  commandTimeoutMs,
  formatScratchDirForShell,
  normalizeToolParams,
  requireAliasedParams,
} from "./tool-call-shaping.js";
import type { CommandShellOption } from "@pi-desktop/shared";

const posix: CommandShellOption = {
  id: "bash",
  label: "Bash",
  dialect: "posix",
  available: true,
  isDefault: true,
};

describe("tool call shaping", () => {
  it("folds path aliases and keeps the canonical spelling", () => {
    expect(normalizeToolParams("Read", { file_path: "a.ts", limit: 1 })).toEqual({
      path: "a.ts",
      limit: 1,
    });
    expect(normalizeToolParams("Read", { path: "a.ts", filepath: "b.ts" })).toEqual({
      path: "a.ts",
    });
    expect(normalizeToolParams("Grep", { query: "token" })).toEqual({ pattern: "token" });
  });

  it("reads an over-ceiling Bash timeout as milliseconds", () => {
    expect(normalizeToolParams("Bash", { command: "true", timeout: 90_000 })).toEqual({
      command: "true",
      timeout: 90,
    });
    expect(normalizeToolParams("Bash", { command: "true", timeout: 600 })).toEqual({
      command: "true",
      timeout: 600,
    });
  });

  it("requires one spelling and converts seconds to milliseconds", () => {
    expect(() => requireAliasedParams("Read", {})).toThrow(/`path` is required/);
    expect(commandTimeoutMs({})).toBe(60_000);
    expect(commandTimeoutMs({ timeout: 1.25 })).toBe(1_250);
    expect(() => commandTimeoutMs({ timeout: 21_601 })).toThrow(/maximum is 21600/);
  });

  it("formats scratch paths for the shell and caps progress on code points", () => {
    expect(formatScratchDirForShell(posix, "C:\\tmp\\scratch")).toBe("C:/tmp/scratch");
    const progress = appendToolProgress("a".repeat(40_000), "\u{1F600}".repeat(20_000));
    expect(progress).toContain("[tool output progress truncated]");
    expect(progress.length).toBeLessThanOrEqual(64 * 1024);
  });
});
