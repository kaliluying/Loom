import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hasNativePiSessionCandidates } from "./native-pi-candidates.js";

describe("hasNativePiSessionCandidates", () => {
  it("returns false when no default or project Pi paths exist", () => {
    const root = mkdtempSync(join(tmpdir(), "loom-native-pi-empty-"));
    try {
      const project = join(root, "workspace");
      mkdirSync(project, { recursive: true });
      expect(hasNativePiSessionCandidates([project], root)).toBe(false);
      expect(hasNativePiSessionCandidates([], root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects default sessions dir, global settings, and project settings", () => {
    const root = mkdtempSync(join(tmpdir(), "loom-native-pi-present-"));
    try {
      const project = join(root, "workspace");
      mkdirSync(join(project, ".pi"), { recursive: true });
      writeFileSync(join(project, ".pi", "settings.json"), "{}\n", "utf8");
      expect(hasNativePiSessionCandidates([project], root)).toBe(true);
      expect(hasNativePiSessionCandidates([], root)).toBe(false);

      mkdirSync(join(root, ".pi", "agent", "sessions"), { recursive: true });
      expect(hasNativePiSessionCandidates([], root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
