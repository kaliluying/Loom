import { lstat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  DEFAULT_INDEX_TTL_MS,
  createWorkspaceFileIndexCache,
  gitListFiles,
  isInsideGitRepo,
  walkWorkspaceEntriesAsync,
} from "@loom/host-runtime";
import { FailedPreconditionError } from "./errors.js";

export const IGNORED_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".target",
  "target",
  ".git",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  "coverage",
  ".turbo",
  ".next",
  ".cache",
]);

const SENSITIVE_NAMES = new Set([".npmrc", "credentials.json", "id_rsa", "id_ed25519"]);
const ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"]);
export const DEFAULT_IGNORED_FILES = new Set([".ds_store"]);

const INDEX_MAX_FILES = 20_000;
const LSTAT_CONCURRENCY = 64;
const SHARED_BUILD_TIMEOUT_MS = 10_000;

export type IndexedWorkspaceFile = {
  /** Workspace-relative POSIX path from `canonicalRoot`. */
  rel: string;
  /** Absolute path inside `canonicalRoot`. */
  full: string;
  /** Precomputed modification time in milliseconds (Schwartzian sort key). */
  mtimeMs: number;
  /** File byte size captured from the same lstat call (zero extra syscalls; reused by repo-map cache). */
  size: number;
};

/** Return true when `path` matches the workspace sensitive-file exclusion policy. */
export function isSensitivePath(path: string): boolean {
  const parts = path.split(sep).map((part) => part.toLowerCase());
  const name = parts.at(-1) || "";
  return (
    name === ".env" ||
    (name.startsWith(".env.") && !ENV_TEMPLATES.has(name)) ||
    SENSITIVE_NAMES.has(name) ||
    [".pem", ".key", ".p12", ".pfx"].some(
      (suffix) => name.endsWith(suffix) && name.length > suffix.length,
    ) ||
    parts.some((part, index) => part === ".git" && parts[index + 1] === "objects")
  );
}

/** Return true when a workspace-relative path contains an ignored directory or default-ignored file. */
export function isDefaultIgnoredRelPath(relPath: string): boolean {
  const segments = relPath.split("/");
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (IGNORED_DIRS.has(segments[i]!)) return true;
  }
  const name = (segments.at(-1) ?? "").toLowerCase();
  return DEFAULT_IGNORED_FILES.has(name) || name.endsWith(".log");
}

function cacheKey(canonicalRoot: string, scanRoot: string, ignoreDefaults: boolean): string {
  return `${canonicalRoot}\0${scanRoot}\0${ignoreDefaults ? "1" : "0"}`;
}

function isWithinCanonicalRoot(canonicalRoot: string, candidate: string): boolean {
  const rel = relative(canonicalRoot, candidate);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
}

const searchIndexCache = createWorkspaceFileIndexCache<IndexedWorkspaceFile[]>({
  ttlMs: DEFAULT_INDEX_TTL_MS,
  matchesRoot: (key, root) => {
    const [canonicalRoot, scanRoot] = key.split("\0");
    return canonicalRoot === root || scanRoot === root;
  },
});

/** Invalidate cached workspace search entries (and watchers) for a root, or all roots when omitted. */
export function invalidateWorkspaceSearchIndex(root?: string): void {
  searchIndexCache.invalidate(root);
}

/** Dispose all active index caches and filesystem watchers. */
export function disposeWorkspaceSearchIndex(): void {
  searchIndexCache.dispose();
}

/**
 * Schwartzian transform: stat each candidate path at most once (bounded async concurrency),
 * filter out symlinks / non-files / sensitive / out-of-root entries, and sort by precomputed mtimeMs.
 */
async function statAndSortCandidates(
  canonicalRoot: string,
  relPaths: string[],
  deadline: number,
  signal?: AbortSignal,
): Promise<IndexedWorkspaceFile[]> {
  const results: IndexedWorkspaceFile[] = [];
  let cursor = 0;
  const workerCount = Math.min(LSTAT_CONCURRENCY, Math.max(1, relPaths.length));

  const worker = async () => {
    while (cursor < relPaths.length) {
      if (signal?.aborted) throw new FailedPreconditionError("SEARCH_CANCELLED");
      if (Date.now() > deadline) throw new FailedPreconditionError("SEARCH_TIMEOUT");
      const idx = cursor;
      cursor += 1;
      const rel = relPaths[idx]!;
      const full = resolve(canonicalRoot, rel);
      if (!isWithinCanonicalRoot(canonicalRoot, full) || isSensitivePath(full)) continue;
      try {
        const info = await lstat(full);
        if (info.isSymbolicLink() || !info.isFile()) continue;
        results.push({ rel, full, mtimeMs: info.mtimeMs, size: info.size });
      } catch {
        // File removed or unreadable between listing and stat.
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  results.sort((a, b) => b.mtimeMs - a.mtimeMs || a.rel.localeCompare(b.rel));
  return results;
}

async function buildIndexedFiles(
  canonicalRoot: string,
  scanRoot: string,
  ignoreDefaults: boolean,
  deadline: number,
): Promise<IndexedWorkspaceFile[]> {
  let relPaths: string[] | null = null;
  if (ignoreDefaults && scanRoot === canonicalRoot && (await isInsideGitRepo(scanRoot))) {
    const gitPaths = await gitListFiles(scanRoot, { deadline });
    if (gitPaths !== null) {
      const filtered: string[] = [];
      for (const gitRel of gitPaths) {
        const normalized = gitRel.split(sep).join("/");
        if (isDefaultIgnoredRelPath(normalized)) continue;
        const full = resolve(scanRoot, gitRel);
        if (!isWithinCanonicalRoot(canonicalRoot, full) || isSensitivePath(full)) continue;
        filtered.push(relative(canonicalRoot, full).split(sep).join("/"));
        if (filtered.length >= INDEX_MAX_FILES) break;
      }
      relPaths = filtered;
    }
  }
  if (relPaths === null) {
    const files: string[] = [];
    await walkWorkspaceEntriesAsync({
      root: scanRoot,
      budget: INDEX_MAX_FILES,
      deadline,
      onTimeout: () => new FailedPreconditionError("SEARCH_TIMEOUT"),
      onDirectory: (name, absPath) => {
        if (isSensitivePath(absPath)) return false;
        return !ignoreDefaults || !IGNORED_DIRS.has(name);
      },
      onFile: (name, absPath) => {
        if (isSensitivePath(absPath)) return false;
        const lowerName = name.toLowerCase();
        if (ignoreDefaults && (DEFAULT_IGNORED_FILES.has(lowerName) || lowerName.endsWith(".log"))) {
          return false;
        }
        files.push(relative(canonicalRoot, absPath).split(sep).join("/"));
        return true;
      },
    });
    relPaths = files;
  }
  return statAndSortCandidates(canonicalRoot, relPaths, deadline);
}

export type WorkspaceIndexRequest = {
  canonicalRoot: string;
  scanRoot: string;
  ignoreDefaults: boolean;
  deadline: number;
  signal?: AbortSignal;
};

/** Return cached workspace entries if warm and unexpired, without starting a build. */
export function peekIndexedWorkspaceEntries(req: {
  canonicalRoot: string;
  scanRoot: string;
  ignoreDefaults: boolean;
}): IndexedWorkspaceFile[] | undefined {
  return searchIndexCache.peek(cacheKey(req.canonicalRoot, req.scanRoot, req.ignoreDefaults));
}

/** Return the cached or freshly built async workspace file index sorted by mtimeMs desc. */
export function getIndexedWorkspaceEntries(
  req: WorkspaceIndexRequest,
): Promise<IndexedWorkspaceFile[]> {
  const key = cacheKey(req.canonicalRoot, req.scanRoot, req.ignoreDefaults);
  return searchIndexCache.getOrBuild(
    key,
    req.scanRoot,
    () =>
      buildIndexedFiles(
        req.canonicalRoot,
        req.scanRoot,
        req.ignoreDefaults,
        Date.now() + SHARED_BUILD_TIMEOUT_MS,
      ),
    {
      deadline: req.deadline,
      signal: req.signal,
      onAbort: () => new FailedPreconditionError("SEARCH_CANCELLED"),
      onTimeout: () => new FailedPreconditionError("SEARCH_TIMEOUT"),
    },
  );
}
