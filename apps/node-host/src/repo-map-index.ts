import { dirname, isAbsolute, normalize, relative, resolve, sep } from "node:path";
import { FailedPreconditionError } from "./errors.js";
import { readRegularFileNoFollow } from "./path-safety.js";
import {
  detectLanguage,
  extractFileSymbols,
  type ExtractedSymbol,
  type SupportedLanguage,
} from "./symbol-extractor.js";
import {
  getIndexedWorkspaceEntries,
  isDefaultIgnoredRelPath,
  isSensitivePath,
} from "./workspace-search-index.js";

const MAX_SOURCE_BYTES = 512 * 1024;
const DEFAULT_MAX_CHARS = 6_000;
const MIN_MAX_CHARS = 400;
const MAX_MAX_CHARS = 32_000;
const DEFAULT_SYMBOL_LIMIT = 40;
const MAX_SYMBOL_LIMIT = 200;
const TS_JS_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

const KIND_PRIORITY: Record<ExtractedSymbol["kind"], number> = {
  class: 10,
  interface: 9,
  struct: 9,
  trait: 9,
  type: 8,
  enum: 8,
  function: 7,
  namespace: 6,
  method: 5,
  const: 4,
  impl: 3,
};

export type CachedFileSymbols = {
  rel: string;
  full: string;
  mtimeMs: number;
  size: number;
  language: SupportedLanguage;
  symbols: ExtractedSymbol[];
  imports: string[];
};

export type RepoMapIndex = {
  canonicalRoot: string;
  files: Map<string, CachedFileSymbols>;
  inboundRefs: Map<string, number>;
  ranks: Map<string, number>;
  stats: {
    fileCount: number;
    symbolCount: number;
    parsedFiles: number;
    reusedFiles: number;
    edgeCount: number;
  };
};

export type RepoMapQueryOptions = {
  canonicalRoot: string;
  canonicalStart: string;
  maxChars?: number;
  maxTokens?: number;
  focusFiles?: string[];
  query?: string;
};

export type RepoMapResult = {
  text: string;
  filesIncluded: number;
  symbolsIncluded: number;
  totalIndexedFiles: number;
  totalIndexedSymbols: number;
  truncated: boolean;
};

export type SymbolSearchOptions = {
  canonicalRoot: string;
  canonicalStart: string;
  query: string;
  kind?: string;
  limit?: number;
};

export type SymbolSearchMatch = {
  path: string;
  line: number;
  name: string;
  kind: ExtractedSymbol["kind"];
  exported: boolean;
  signature: string;
  container?: string;
  score: number;
};

export type SymbolSearchResult = {
  matches: SymbolSearchMatch[];
  text: string;
  totalMatches: number;
  truncated: boolean;
};

const repoIndexCache = new Map<string, Map<string, CachedFileSymbols>>();

export function invalidateRepoMapIndex(root?: string): void {
  if (root === undefined) {
    repoIndexCache.clear();
    return;
  }
  repoIndexCache.delete(root);
}

export function disposeRepoMapIndex(): void {
  repoIndexCache.clear();
}

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

function resolveImportTarget(
  fromRel: string,
  spec: string,
  language: SupportedLanguage,
  knownFiles: Set<string>,
): string | null {
  if (!spec) return null;
  const fromDir = dirname(fromRel);

  if (language === "typescript" || language === "javascript") {
    if (!spec.startsWith(".")) return null;
    const raw = toPosix(normalize(fromDir === "." ? spec : `${fromDir}/${spec}`));
    if (knownFiles.has(raw)) return raw;
    const stripped = raw.replace(/\.(js|jsx|mjs|cjs)$/i, "");
    for (const ext of TS_JS_EXTS) {
      if (knownFiles.has(`${stripped}${ext}`)) return `${stripped}${ext}`;
      if (knownFiles.has(`${raw}${ext}`)) return `${raw}${ext}`;
    }
    for (const ext of TS_JS_EXTS) {
      if (knownFiles.has(`${raw}/index${ext}`)) return `${raw}/index${ext}`;
    }
    return null;
  }

  if (language === "python") {
    const clean = spec.replace(/^\.+/, "").replaceAll(".", "/");
    if (!clean) return null;
    const relCandidate = toPosix(normalize(fromDir === "." ? `${clean}.py` : `${fromDir}/${clean}.py`));
    if (knownFiles.has(relCandidate)) return relCandidate;
    if (knownFiles.has(`${clean}.py`)) return `${clean}.py`;
    if (knownFiles.has(`${clean}/__init__.py`)) return `${clean}/__init__.py`;
    return null;
  }

  if (language === "rust") {
    const rsFile = toPosix(normalize(fromDir === "." ? `${spec}.rs` : `${fromDir}/${spec}.rs`));
    if (knownFiles.has(rsFile)) return rsFile;
    const rsMod = toPosix(normalize(fromDir === "." ? `${spec}/mod.rs` : `${fromDir}/${spec}/mod.rs`));
    if (knownFiles.has(rsMod)) return rsMod;
    return null;
  }

  if (language === "c" || language === "cpp") {
    const inc = toPosix(normalize(fromDir === "." ? spec : `${fromDir}/${spec}`));
    if (knownFiles.has(inc)) return inc;
    return null;
  }

  return null;
}

function computePageRankLite(
  files: Map<string, CachedFileSymbols>,
): { inboundRefs: Map<string, number>; ranks: Map<string, number>; edgeCount: number } {
  const knownFiles = new Set(files.keys());
  const inboundRefs = new Map<string, number>();
  const inboundFrom = new Map<string, string[]>();
  const outDegree = new Map<string, number>();
  let edgeCount = 0;

  for (const rel of knownFiles) {
    inboundRefs.set(rel, 0);
    inboundFrom.set(rel, []);
    outDegree.set(rel, 0);
  }

  for (const [rel, entry] of files) {
    const targets = new Set<string>();
    for (const spec of entry.imports) {
      const target = resolveImportTarget(rel, spec, entry.language, knownFiles);
      if (target && target !== rel) {
        targets.add(target);
      }
    }
    outDegree.set(rel, targets.size);
    for (const target of targets) {
      inboundRefs.set(target, (inboundRefs.get(target) ?? 0) + 1);
      inboundFrom.get(target)!.push(rel);
      edgeCount += 1;
    }
  }

  const count = Math.max(1, files.size);
  const damping = 0.85;
  const base = (1 - damping) / count;
  let ranks = new Map<string, number>();
  for (const rel of knownFiles) ranks.set(rel, 1 / count);

  for (let iter = 0; iter < 4; iter += 1) {
    const next = new Map<string, number>();
    for (const rel of knownFiles) {
      let sum = 0;
      for (const src of inboundFrom.get(rel)!) {
        const deg = outDegree.get(src) ?? 1;
        sum += (ranks.get(src) ?? 0) / Math.max(1, deg);
      }
      next.set(rel, base + damping * sum);
    }
    ranks = next;
  }

  return { inboundRefs, ranks, edgeCount };
}

export async function getOrBuildRepoMapIndex(params: {
  canonicalRoot: string;
  ignoreDefaults: boolean;
  deadline: number;
  signal?: AbortSignal;
}): Promise<RepoMapIndex> {
  const entries = await getIndexedWorkspaceEntries({
    canonicalRoot: params.canonicalRoot,
    scanRoot: params.canonicalRoot,
    ignoreDefaults: params.ignoreDefaults,
    deadline: params.deadline,
    signal: params.signal,
  });

  let cached = repoIndexCache.get(params.canonicalRoot);
  if (!cached) {
    cached = new Map();
    repoIndexCache.set(params.canonicalRoot, cached);
  }

  const nextFiles = new Map<string, CachedFileSymbols>();
  let parsedFiles = 0;
  let reusedFiles = 0;
  let symbolCount = 0;

  for (const entry of entries) {
    if (params.signal?.aborted) throw new FailedPreconditionError("SEARCH_CANCELLED");
    if (Date.now() > params.deadline) throw new FailedPreconditionError("SEARCH_TIMEOUT");
    if (params.ignoreDefaults && isDefaultIgnoredRelPath(entry.rel)) continue;
    if (isSensitivePath(entry.full)) continue;
    const language = detectLanguage(entry.rel);
    if (!language) continue;

    const prev = cached.get(entry.rel);
    if (prev && prev.mtimeMs === entry.mtimeMs && prev.size === entry.size) {
      nextFiles.set(entry.rel, prev);
      reusedFiles += 1;
      symbolCount += prev.symbols.length;
      continue;
    }

    const bytes = readRegularFileNoFollow(entry.full, MAX_SOURCE_BYTES);
    if (!bytes || bytes.includes(0)) continue;
    const extraction = extractFileSymbols(entry.rel, bytes.toString("utf8"));
    const record: CachedFileSymbols = {
      rel: entry.rel,
      full: entry.full,
      mtimeMs: entry.mtimeMs,
      size: entry.size,
      language: extraction.language,
      symbols: extraction.symbols,
      imports: extraction.imports,
    };
    nextFiles.set(entry.rel, record);
    parsedFiles += 1;
    symbolCount += record.symbols.length;
  }

  repoIndexCache.set(params.canonicalRoot, nextFiles);
  const { inboundRefs, ranks, edgeCount } = computePageRankLite(nextFiles);

  return {
    canonicalRoot: params.canonicalRoot,
    files: nextFiles,
    inboundRefs,
    ranks,
    stats: {
      fileCount: nextFiles.size,
      symbolCount,
      parsedFiles,
      reusedFiles,
      edgeCount,
    },
  };
}

function isWithinScope(canonicalRoot: string, canonicalStart: string, rel: string): boolean {
  if (canonicalStart === canonicalRoot) return true;
  const full = resolve(canonicalRoot, rel);
  const relToStart = relative(canonicalStart, full);
  return (
    relToStart === "" ||
    (!isAbsolute(relToStart) && relToStart !== ".." && !relToStart.startsWith(".." + sep))
  );
}

function resolveBudgetChars(maxChars?: number, maxTokens?: number): number {
  let budget = DEFAULT_MAX_CHARS;
  if (typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0) {
    budget = maxChars;
  } else if (typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0) {
    budget = maxTokens * 4;
  }
  return Math.max(MIN_MAX_CHARS, Math.min(MAX_MAX_CHARS, Math.floor(budget)));
}

export function buildRepoMap(index: RepoMapIndex, options: RepoMapQueryOptions): RepoMapResult {
  const budget = resolveBudgetChars(options.maxChars, options.maxTokens);
  const focusSet = new Set(
    (options.focusFiles ?? []).map((f) => toPosix(f).replace(/^\.\//, "")),
  );
  const queryTokens = (options.query ?? "")
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 2);

  const candidates: Array<{ entry: CachedFileSymbols; score: number; refs: number }> = [];
  let scopedSymbols = 0;

  for (const entry of index.files.values()) {
    if (!isWithinScope(options.canonicalRoot, options.canonicalStart, entry.rel)) continue;
    scopedSymbols += entry.symbols.length;
    if (entry.symbols.length === 0 && !focusSet.has(entry.rel)) continue;

    const refs = index.inboundRefs.get(entry.rel) ?? 0;
    const rank = index.ranks.get(entry.rel) ?? 0;
    let score = rank * 100 + Math.min(refs, 25) * 0.5;
    if (focusSet.has(entry.rel)) score += 1000;

    if (queryTokens.length > 0) {
      const lowerRel = entry.rel.toLowerCase();
      for (const token of queryTokens) {
        if (lowerRel.includes(token)) score += 15;
      }
      for (const sym of entry.symbols) {
        const lowerSym = sym.name.toLowerCase();
        for (const token of queryTokens) {
          if (lowerSym === token) score += 25;
          else if (lowerSym.includes(token)) score += 8;
        }
      }
    }

    const exportedCount = entry.symbols.filter((s) => s.exported).length;
    score += Math.min(exportedCount, 12) * 0.25;
    candidates.push({ entry, score, refs });
  }

  candidates.sort((a, b) => b.score - a.score || b.refs - a.refs || a.entry.rel.localeCompare(b.entry.rel));

  const lines: string[] = [];
  let usedChars = 0;
  let filesIncluded = 0;
  let symbolsIncluded = 0;
  let truncated = false;

  for (const { entry, refs } of candidates) {
    const header = refs > 0 ? `${entry.rel} (refs: ${refs})` : entry.rel;
    const exported = entry.symbols.filter((s) => s.exported);
    const chosen = (exported.length > 0 ? exported : entry.symbols)
      .slice()
      .sort((a, b) => {
        if (queryTokens.length > 0) {
          const aHit = queryTokens.some((t) => a.name.toLowerCase().includes(t)) ? 1 : 0;
          const bHit = queryTokens.some((t) => b.name.toLowerCase().includes(t)) ? 1 : 0;
          if (aHit !== bHit) return bHit - aHit;
        }
        return (KIND_PRIORITY[b.kind] ?? 0) - (KIND_PRIORITY[a.kind] ?? 0) || a.line - b.line;
      })
      .slice(0, focusSet.has(entry.rel) ? 20 : 8);

    const symLines = chosen.map((sym) => {
      const prefix = sym.container ? `  ${sym.container}.${sym.name}` : `  ${sym.signature}`;
      return `${prefix}  L${sym.line}`;
    });
    const block = [header, ...symLines].join("\n");
    const addedLen = block.length + (lines.length > 0 ? 1 : 0);

    if (usedChars + addedLen > budget) {
      if (filesIncluded === 0) {
        lines.push(block.slice(0, budget));
        usedChars = budget;
        filesIncluded += 1;
        symbolsIncluded += chosen.length;
      }
      truncated = true;
      break;
    }

    lines.push(block);
    usedChars += addedLen;
    filesIncluded += 1;
    symbolsIncluded += chosen.length;
  }

  return {
    text: lines.join("\n"),
    filesIncluded,
    symbolsIncluded,
    totalIndexedFiles: candidates.length,
    totalIndexedSymbols: scopedSymbols,
    truncated,
  };
}

export function searchSymbols(index: RepoMapIndex, options: SymbolSearchOptions): SymbolSearchResult {
  const query = options.query.trim();
  const lowerQuery = query.toLowerCase();
  const kindFilter = options.kind?.trim().toLowerCase() || "";
  const limit = Math.max(
    1,
    Math.min(
      MAX_SYMBOL_LIMIT,
      Number.isInteger(options.limit) && Number(options.limit) > 0 ? Number(options.limit) : DEFAULT_SYMBOL_LIMIT,
    ),
  );

  const matches: SymbolSearchMatch[] = [];

  for (const entry of index.files.values()) {
    if (!isWithinScope(options.canonicalRoot, options.canonicalStart, entry.rel)) continue;
    const rank = index.ranks.get(entry.rel) ?? 0;

    for (const sym of entry.symbols) {
      if (kindFilter && sym.kind !== kindFilter) continue;
      const lowerName = sym.name.toLowerCase();
      let score = 0;
      if (sym.name === query) score = 1000;
      else if (lowerName === lowerQuery) score = 900;
      else if (sym.name.startsWith(query)) score = 650;
      else if (lowerName.startsWith(lowerQuery)) score = 600;
      else if (lowerName.includes(lowerQuery)) score = 300;
      else continue;

      if (sym.exported) score += 40;
      score += KIND_PRIORITY[sym.kind] ?? 0;
      score += Math.min(rank * 50, 25);

      matches.push({
        path: entry.rel,
        line: sym.line,
        name: sym.name,
        kind: sym.kind,
        exported: sym.exported,
        signature: sym.signature,
        ...(sym.container ? { container: sym.container } : {}),
        score,
      });
    }
  }

  matches.sort(
    (a, b) =>
      b.score - a.score ||
      a.path.localeCompare(b.path) ||
      a.line - b.line,
  );

  const totalMatches = matches.length;
  const sliced = matches.slice(0, limit);
  const text = sliced
    .map(
      (m) =>
        `${m.path}:${m.line} [${m.exported ? "export " : ""}${m.kind}] ${m.signature}`,
    )
    .join("\n");

  return {
    matches: sliced,
    text,
    totalMatches,
    truncated: totalMatches > sliced.length,
  };
}
