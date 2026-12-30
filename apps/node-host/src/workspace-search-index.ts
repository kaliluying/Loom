import { spawn } from "node:child_process";
import { watch, type FSWatcher } from "node:fs";
import { access, lstat, readdir } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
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

const INDEX_CACHE_TTL_MS = 15_000;
const INDEX_MAX_FILES = 20_000;
const GIT_TIMEOUT_MS = 4_000;
const GIT_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const LSTAT_CONCURRENCY = 64;

export type IndexedWorkspaceFile = {
  /** Workspace-relative POSIX path from `canonicalRoot`. */
  rel: string;
  /** Absolute path inside `canonicalRoot`. */
  full: string;
  /** Precomputed modification time in milliseconds (Schwartzian sort key). */
  mtimeMs: number;
  /** Precomputed file size in bytes (reused by incremental repo-map cache). */
  size: number;
};

type IndexSlot = {
  at: number;
  entries: IndexedWorkspaceFile[];
};

const indexCache = new Map<string, IndexSlot>();
const pendingBuilds = new Map<string, Promise<IndexSlot>>();
const watchers = new Map<string, FSWatcher>();
const watchedRootsByKey = new Map<string, string>();
const rootGenerations = new Map<string, number>();
let globalGeneration = 0;

const SHARED_BUILD_TIMEOUT_MS = 10_000;

function currentGeneration(key: string): number {
  return globalGeneration + (rootGenerations.get(key) ?? 0);
}

function bumpGeneration(key: string): void {
  rootGenerations.set(key, (rootGenerations.get(key) ?? 0) + 1);
}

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

function closeWatcher(watchKey: string): void {
  const watcher = watchers.get(watchKey);
  if (!watcher) return;
  watchers.delete(watchKey);
  try {
    watcher.close();
  } catch {
    // Ignore close errors during teardown.
  }
}

function invalidateEntriesForRoot(watchRoot: string): void {
  for (const [key, root] of watchedRootsByKey.entries()) {
    if (root === watchRoot) {
      bumpGeneration(key);
      indexCache.delete(key);
      pendingBuilds.delete(key);
      watchedRootsByKey.delete(key);
    }
  }
  closeWatcher(watchRoot);
}

function attachWatcher(watchRoot: string, key: string): void {
  watchedRootsByKey.set(key, watchRoot);
  if (watchers.has(watchRoot)) return;
  try {
    const watcher = watch(watchRoot, { recursive: true }, () => {
      invalidateEntriesForRoot(watchRoot);
    });
    watcher.on("error", () => {
      invalidateEntriesForRoot(watchRoot);
    });
    watcher.unref?.();
    watchers.set(watchRoot, watcher);
  } catch {
    // Platforms without recursive fs.watch rely on TTL expiry and explicit invalidation.
  }
}

/** Invalidate cached workspace search entries (and watchers) for a root, or all roots when omitted. */
export function invalidateWorkspaceSearchIndex(root?: string): void {
  if (root === undefined) {
    globalGeneration += 1;
    indexCache.clear();
    pendingBuilds.clear();
    watchedRootsByKey.clear();
    rootGenerations.clear();
    for (const key of [...watchers.keys()]) closeWatcher(key);
    return;
  }
  for (const key of [...indexCache.keys(), ...pendingBuilds.keys()]) {
    const [canonicalRoot, scanRoot] = key.split("\0");
    if (canonicalRoot === root || scanRoot === root) {
      bumpGeneration(key);
      indexCache.delete(key);
      pendingBuilds.delete(key);
      watchedRootsByKey.delete(key);
    }
  }
  closeWatcher(root);
}

/** Dispose all active index caches and filesystem watchers. */
export function disposeWorkspaceSearchIndex(): void {
  invalidateWorkspaceSearchIndex();
}

function gitListFiles(scanRoot: string, deadline: number, signal?: AbortSignal): Promise<string[] | null> {
  if (Date.now() > deadline) return Promise.resolve(null);
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
        cwd: scanRoot,
        env: process.env,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      resolvePromise(null);
      return;
    }

    let out = "";
    let failed = false;
    let settled = false;
    const finish = (result: string[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise(result);
    };
    const killAndFail = () => {
      failed = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(null);
    };
    const remainingMs = Math.max(1, Math.min(GIT_TIMEOUT_MS, deadline - Date.now()));
    const timer = setTimeout(killAndFail, remainingMs);
    timer.unref?.();
    const onAbort = () => killAndFail();
    if (signal?.aborted) {
      killAndFail();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      out += chunk;
      if (out.length > GIT_MAX_BUFFER_BYTES) killAndFail();
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (failed || code !== 0) {
        finish(null);
        return;
      }
      finish(out.split("\0").filter((entry) => entry.length > 0));
    });
  });
}

async function walkFilesAsync(
  canonicalRoot: string,
  scanRoot: string,
  ignoreDefaults: boolean,
  deadline: number,
  signal?: AbortSignal,
): Promise<string[]> {
  const output: string[] = [];
  const queue: string[] = [scanRoot];

  for (let i = 0; i < queue.length; i += 1) {
    if (signal?.aborted) throw new FailedPreconditionError("SEARCH_CANCELLED");
    if (Date.now() > deadline) throw new FailedPreconditionError("SEARCH_TIMEOUT");
    const directory = queue[i]!;
    let dirents;
    try {
      dirents = await readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of dirents) {
      if (entry.isSymbolicLink()) continue;
      const full = resolve(directory, entry.name);
      if (isSensitivePath(full)) continue;
      if (entry.isDirectory()) {
        if (!ignoreDefaults || !IGNORED_DIRS.has(entry.name)) {
          queue.push(full);
        }
      } else if (entry.isFile()) {
        const lowerName = entry.name.toLowerCase();
        if (ignoreDefaults && (DEFAULT_IGNORED_FILES.has(lowerName) || lowerName.endsWith(".log"))) {
          continue;
        }
        output.push(relative(canonicalRoot, full).split(sep).join("/"));
        if (output.length >= INDEX_MAX_FILES) return output;
      }
    }
  }
  return output;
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

async function isInsideGitRepo(scanRoot: string): Promise<boolean> {
  let cursor = scanRoot;
  for (;;) {
    try {
      await access(resolve(cursor, ".git"));
      return true;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return false;
      cursor = parent;
    }
  }
}

async function buildIndexSlot(
  canonicalRoot: string,
  scanRoot: string,
  ignoreDefaults: boolean,
  deadline: number,
  signal?: AbortSignal,
): Promise<IndexSlot> {
  let relPaths: string[] | null = null;
  if (ignoreDefaults && scanRoot === canonicalRoot && (await isInsideGitRepo(scanRoot))) {
    const gitPaths = await gitListFiles(scanRoot, deadline, signal);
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
    relPaths = await walkFilesAsync(canonicalRoot, scanRoot, ignoreDefaults, deadline, signal);
  }
  const entries = await statAndSortCandidates(canonicalRoot, relPaths, deadline, signal);
  return { at: Date.now(), entries };
}

export type WorkspaceIndexRequest = {
  canonicalRoot: string;
  scanRoot: string;
  ignoreDefaults: boolean;
  deadline: number;
  signal?: AbortSignal;
};

function raceCallerConstraints<T>(
  promise: Promise<T>,
  deadline: number,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(new FailedPreconditionError("SEARCH_CANCELLED"));
  }
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    return Promise.reject(new FailedPreconditionError("SEARCH_TIMEOUT"));
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(new FailedPreconditionError("SEARCH_CANCELLED"));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(new FailedPreconditionError("SEARCH_TIMEOUT"));
    }, remainingMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(error);
      },
    );
  });
}

/** Return the cached or freshly built async workspace file index sorted by mtimeMs desc. */
export async function getIndexedWorkspaceEntries(
  req: WorkspaceIndexRequest,
): Promise<IndexedWorkspaceFile[]> {
  if (req.signal?.aborted) {
    throw new FailedPreconditionError("SEARCH_CANCELLED");
  }
  if (Date.now() > req.deadline) {
    throw new FailedPreconditionError("SEARCH_TIMEOUT");
  }
  const key = cacheKey(req.canonicalRoot, req.scanRoot, req.ignoreDefaults);
  const cached = indexCache.get(key);
  if (cached && Date.now() - cached.at < INDEX_CACHE_TTL_MS) {
    return cached.entries;
  }
  let inFlight = pendingBuilds.get(key);
  if (!inFlight) {
    const startGeneration = currentGeneration(key);
    // Decouple the shared build from any individual caller's signal/deadline so
    // one caller aborting or timing out never fails concurrent callers.
    const buildDeadline = Date.now() + SHARED_BUILD_TIMEOUT_MS;
    const promise = buildIndexSlot(
      req.canonicalRoot,
      req.scanRoot,
      req.ignoreDefaults,
      buildDeadline,
    )
      .then((slot) => {
        if (currentGeneration(key) === startGeneration) {
          indexCache.set(key, slot);
          attachWatcher(req.scanRoot, key);
          const timer = setTimeout(() => {
            if (indexCache.get(key) === slot) {
              indexCache.delete(key);
              watchedRootsByKey.delete(key);
            }
          }, INDEX_CACHE_TTL_MS);
          timer.unref?.();
        }
        return slot;
      })
      .finally(() => {
        if (pendingBuilds.get(key) === promise) {
          pendingBuilds.delete(key);
        }
      });
    pendingBuilds.set(key, promise);
    inFlight = promise;
  }
  return (await raceCallerConstraints(inFlight, req.deadline, req.signal)).entries;
}
