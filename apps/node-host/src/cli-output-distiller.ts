/**
 * Pure in-memory, deterministic CLI output distiller for high-noise command families.
 * Post-processes command output ONLY after execution completes; never rewrites commands
 * or interferes with permission classification (ADR 0342 / ADR 0343).
 */
import {
  distillBuildLint,
  distillDirectoryListing,
  distillGitDiff,
  distillGitLog,
  distillGitStatus,
  distillTestRunner,
} from "./cli-output-distiller-rules.js";

export type DistillerFamily =
  | "git-status"
  | "git-diff"
  | "git-log"
  | "test-runner"
  | "build-lint"
  | "directory-listing";

export type DistillerOptions = {
  /** Minimum output byte length before attempting distillation. Default: 2048. */
  minBytes?: number;
  /** Minimum byte savings ratio (0..1) required to apply distillation. Default: 0.25. */
  minSavingsRatio?: number;
  /** Explicit opt-out for raw passthrough. */
  rawOutput?: boolean;
};

export type DistillResult = {
  applied: boolean;
  family: DistillerFamily | null;
  text: string;
  originalBytes: number;
  originalLines: number;
  distilledBytes: number;
  distilledLines: number;
  savedBytes: number;
  savedPct: number;
};

export type DistillContentItem = { kind: string; text: string; json: string };

export type DistillArtifactRef = {
  id: string;
  size: number;
  sha256: string;
  mediaType?: string;
};

export type DistillShellContentResult = {
  applied: boolean;
  family: DistillerFamily | null;
  content: DistillContentItem[];
  originalBytes: number;
  originalLines: number;
  distilledBytes: number;
  distilledLines: number;
  savedBytes: number;
  savedPct: number;
};

export const DEFAULT_DISTILL_MIN_BYTES = 2_048;
export const DEFAULT_DISTILL_MIN_SAVINGS_RATIO = 0.25;
export const DISTILLER_DISABLE_ENV = "LOOM_DISABLE_OUTPUT_DISTILLER";

export function isDistillerDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[DISTILLER_DISABLE_ENV];
  return value === "1" || value === "true";
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return text.endsWith("\n") ? count - 1 : count;
}

function tokenizeSimple(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === " " || ch === "\t") {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function splitTopLevel(input: string, mode: "command" | "pipe"): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: string | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote && input[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (mode === "command") {
      if (ch === ";" || ch === "\n") {
        parts.push(input.slice(start, i));
        start = i + 1;
      } else if ((ch === "&" && input[i + 1] === "&") || (ch === "|" && input[i + 1] === "|")) {
        parts.push(input.slice(start, i));
        i += 1;
        start = i + 1;
      }
    } else if (ch === "|" && input[i + 1] !== "|" && input[i - 1] !== "|") {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean);
}

function unwrapCommandTokens(rawTokens: string[]): string[] {
  let idx = 0;
  while (idx < rawTokens.length) {
    const tok = rawTokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) || tok === "env" || tok === "npx" || tok === "bunx" || tok === "command") {
      idx += 1;
    } else if (tok === "timeout" && idx + 1 < rawTokens.length) {
      idx += 2;
    } else if ((tok === "pnpm" || tok === "npm" || tok === "yarn") && rawTokens[idx + 1] === "exec") {
      idx += 2;
    } else {
      break;
    }
  }
  return rawTokens.slice(idx);
}

function basenameToken(token: string): string {
  const slash = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
  return slash >= 0 ? token.slice(slash + 1) : token;
}

export function detectCommandFamily(command: string): DistillerFamily | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  const segments = splitTopLevel(trimmed, "command");
  const lastSegment = segments[segments.length - 1];
  if (!lastSegment) return null;
  const pipeStages = splitTopLevel(lastSegment, "pipe");
  const activeStage = pipeStages[pipeStages.length - 1];
  if (!activeStage) return null;

  const tokens = unwrapCommandTokens(tokenizeSimple(activeStage));
  if (tokens.length === 0) return null;
  const head = basenameToken(tokens[0]!);

  if (head === "git") {
    let i = 1;
    while (i < tokens.length && tokens[i]!.startsWith("-")) {
      const flag = tokens[i]!;
      i += flag === "-C" || flag === "-c" || flag === "--git-dir" || flag === "--work-tree" ? 2 : 1;
    }
    const sub = tokens[i];
    if (sub === "status") return "git-status";
    if (sub === "diff") return "git-diff";
    if (sub === "log") return "git-log";
    return null;
  }
  if (head === "vitest" || head === "jest" || head === "pytest" || head === "mocha") return "test-runner";
  if ((head === "node" || head === "bun") && tokens.includes("--test")) return "test-runner";
  if (head === "cargo") {
    const sub = tokens[1];
    if (sub === "test") return "test-runner";
    if (sub === "build" || sub === "check" || sub === "clippy") return "build-lint";
    return null;
  }
  if (head === "tsc" || head === "biome" || head === "eslint" || head === "vite" || head === "tsup" || head === "esbuild") {
    return "build-lint";
  }
  if (head === "pnpm" || head === "npm" || head === "yarn" || head === "bun") {
    const sub = tokens[1] === "run" ? tokens[2] : tokens[1];
    if (!sub) return null;
    if (sub === "test" || sub === "vitest" || sub === "jest" || sub === "pytest" || sub.startsWith("test:")) return "test-runner";
    if (sub === "build" || sub === "typecheck" || sub === "lint" || sub === "tsc" || sub === "biome" || sub === "eslint" || sub.startsWith("lint:") || sub.startsWith("build:")) {
      return "build-lint";
    }
    return null;
  }
  if (head === "ls" || head === "find") return "directory-listing";
  return null;
}

function applyFamily(family: DistillerFamily, text: string): string {
  switch (family) {
    case "git-status": return distillGitStatus(text);
    case "git-diff": return distillGitDiff(text);
    case "git-log": return distillGitLog(text);
    case "test-runner": return distillTestRunner(text);
    case "build-lint": return distillBuildLint(text);
    case "directory-listing": return distillDirectoryListing(text);
  }
}

export function distillCliOutput(
  command: string,
  text: string,
  options: DistillerOptions = {},
): DistillResult {
  const originalBytes = byteLength(text);
  const originalLines = countLines(text);
  const minBytes = options.minBytes ?? DEFAULT_DISTILL_MIN_BYTES;
  const minSavingsRatio = options.minSavingsRatio ?? DEFAULT_DISTILL_MIN_SAVINGS_RATIO;
  const passthrough = (family: DistillerFamily | null): DistillResult => ({
    applied: false, family, text, originalBytes, originalLines,
    distilledBytes: originalBytes, distilledLines: originalLines, savedBytes: 0, savedPct: 0,
  });
  if (options.rawOutput === true || isDistillerDisabledByEnv()) return passthrough(null);
  const family = detectCommandFamily(command);
  if (!family || originalBytes < minBytes) return passthrough(family);
  const distilled = applyFamily(family, text);
  const distilledBytes = byteLength(distilled);
  const savedBytes = originalBytes - distilledBytes;
  if (savedBytes <= 0 || savedBytes / originalBytes < minSavingsRatio) return passthrough(family);
  return {
    applied: true, family, text: distilled, originalBytes, originalLines,
    distilledBytes, distilledLines: countLines(distilled), savedBytes,
    savedPct: Math.round((savedBytes / originalBytes) * 1000) / 10,
  };
}

export function distillShellContent(
  command: string,
  content: DistillContentItem[],
  options: DistillerOptions = {},
): DistillShellContentResult {
  const originalBytes = content.reduce((sum, item) => sum + byteLength(item.text), 0);
  const originalLines = content.reduce((sum, item) => sum + countLines(item.text), 0);
  const minBytes = options.minBytes ?? DEFAULT_DISTILL_MIN_BYTES;
  const minSavingsRatio = options.minSavingsRatio ?? DEFAULT_DISTILL_MIN_SAVINGS_RATIO;
  const passthrough = (family: DistillerFamily | null): DistillShellContentResult => ({
    applied: false, family, content, originalBytes, originalLines,
    distilledBytes: originalBytes, distilledLines: originalLines, savedBytes: 0, savedPct: 0,
  });
  if (options.rawOutput === true || isDistillerDisabledByEnv()) return passthrough(null);
  const family = detectCommandFamily(command);
  if (!family || originalBytes < minBytes) return passthrough(family);
  const nextContent = content.map((item) =>
    (item.kind !== "stdout" && item.kind !== "stderr") || item.text.length === 0
      ? item
      : { ...item, text: applyFamily(family, item.text) },
  );
  const distilledBytes = nextContent.reduce((sum, item) => sum + byteLength(item.text), 0);
  const savedBytes = originalBytes - distilledBytes;
  if (savedBytes <= 0 || savedBytes / originalBytes < minSavingsRatio) return passthrough(family);
  return {
    applied: true, family, content: nextContent, originalBytes, originalLines,
    distilledBytes, distilledLines: nextContent.reduce((sum, item) => sum + countLines(item.text), 0),
    savedBytes, savedPct: Math.round((savedBytes / originalBytes) * 1000) / 10,
  };
}

export function formatDistillerFooter(
  result: Pick<DistillResult, "family" | "originalBytes" | "originalLines" | "distilledBytes" | "distilledLines" | "savedPct">,
  artifact?: DistillArtifactRef,
): string {
  const stats = `${result.originalBytes}B (${result.originalLines}L) -> ${result.distilledBytes}B (${result.distilledLines}L), saved ${result.savedPct}%`;
  if (!artifact) return `[distilled: ${result.family ?? "cli"} | ${stats}]`;
  return `[distilled: ${result.family ?? "cli"} | ${stats} | raw artifact: ${artifact.id} (sha256: ${artifact.sha256.slice(0, 12)}, ${artifact.size}B) — use ReadArtifact to fetch lossless raw output]`;
}

export function appendDistillerArtifactFooter(
  content: DistillContentItem[],
  result: Pick<DistillResult, "family" | "originalBytes" | "originalLines" | "distilledBytes" | "distilledLines" | "savedPct">,
  artifact?: DistillArtifactRef,
): DistillContentItem[] {
  return [...content, { kind: "stdout", text: `\n${formatDistillerFooter(result, artifact)}`, json: "" }];
}
