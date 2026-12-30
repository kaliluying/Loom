import { spawn } from "node:child_process";
import { watch, type FSWatcher } from "node:fs";
import { access, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/**
 * Shared async workspace file index engine used by both `@loom/host-runtime`
 * (composer `@` menu) and `@loom/node-host` (`Glob` / `Grep` tools).
 *
 * Centralizes:
 * - `git ls-files -co --exclude-standard -z` streaming with timeout & abort
 * - bounded async BFS directory walk (symlinks skipped)
 * - single shared `fs.watch` registry per watch root across all consumers
 * - generation-guarded TTL cache with single-flight build deduplication
 * - caller constraint racing so one aborted/timed-out caller never cancels others
 */

export const DEFAULT_GIT_TIMEOUT_MS = 4_000;
export const DEFAULT_MAX_GIT_BUFFER_BYTES = 32 * 1024 * 1024;
export const DEFAULT_INDEX_TTL_MS = 15_000;

export type GitListFilesOptions = {
  timeoutMs?: number;
  maxBufferBytes?: number;
  deadline?: number;
  signal?: AbortSignal;
};

export type WalkWorkspaceEntriesOptions = {
  root: string;
  startDir?: string;
  budget: number;
  deadline?: number;
  signal?: AbortSignal;
  onDirectory?: (dirName: string, absPath: string, relPath: string) => boolean;
  onFile?: (fileName: string, absPath: string, relPath: string) => boolean;
  onAbort?: () => Error;
  onTimeout?: () => Error;
};

export type WalkWorkspaceEntriesResult = {
  files: string[];
  dirs: string[];
  exhausted: boolean;
};

type WatcherSubscriber = {
  invalidateRoot: (watchRoot: string) => void;
};

const sharedWatchers = new Map<string, FSWatcher>();
const sharedWatcherSubscribers = new Map<string, Set<WatcherSubscriber>>();

/** Exposed for tests/diagnostics: number of active recursive fs.watch handles. */
export function getActiveWorkspaceWatcherCount(): number {
  return sharedWatchers.size;
}

function closeSharedWatcher(watchRoot: string): void {
  const watcher = sharedWatchers.get(watchRoot);
  if (watcher) {
    sharedWatchers.delete(watchRoot);
    try {
      watcher.close();
    } catch {
      // Ignore close errors during teardown.
    }
  }
  sharedWatcherSubscribers.delete(watchRoot);
}

function notifyAndCloseWatcher(watchRoot: string): void {
  const subscribers = sharedWatcherSubscribers.get(watchRoot);
  closeSharedWatcher(watchRoot);
  if (!subscribers) return;
  for (const subscriber of [...subscribers]) {
    subscriber.invalidateRoot(watchRoot);
  }
}

function subscribeWatcher(watchRoot: string, subscriber: WatcherSubscriber): void {
  let subscribers = sharedWatcherSubscribers.get(watchRoot);
  if (!subscribers) {
    subscribers = new Set();
    sharedWatcherSubscribers.set(watchRoot, subscribers);
  }
  subscribers.add(subscriber);
  if (sharedWatchers.has(watchRoot)) return;
  try {
    const watcher = watch(watchRoot, { recursive: true }, () => {
      notifyAndCloseWatcher(watchRoot);
    });
    watcher.on("error", () => {
      notifyAndCloseWatcher(watchRoot);
    });
    watcher.unref?.();
    sharedWatchers.set(watchRoot, watcher);
  } catch {
    // Platforms without recursive fs.watch rely on TTL expiry and explicit invalidation.
  }
}

function unsubscribeWatcher(watchRoot: string, subscriber: WatcherSubscriber): void {
  const subscribers = sharedWatcherSubscribers.get(watchRoot);
  if (!subscribers) return;
  subscribers.delete(subscriber);
  if (subscribers.size === 0) {
    closeSharedWatcher(watchRoot);
  }
}

/** Check whether `scanRoot` or any ancestor directory contains a `.git` entry. */
export async function isInsideGitRepo(scanRoot: string): Promise<boolean> {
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

/** Run `git ls-files -co --exclude-standard -z`, returning null if git fails or times out. */
export function gitListFiles(
  root: string,
  options: GitListFilesOptions = {},
): Promise<string[] | null> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_GIT_BUFFER_BYTES;
  const deadline = options.deadline ?? Number.POSITIVE_INFINITY;
  const signal = options.signal;

  if (Date.now() > deadline || signal?.aborted) return Promise.resolve(null);

  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
        cwd: root,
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

    const remainingMs = Number.isFinite(deadline)
      ? Math.max(1, Math.min(timeoutMs, deadline - Date.now()))
      : timeoutMs;
    const timer = setTimeout(killAndFail, remainingMs);
    timer.unref?.();

    const onAbort = () => killAndFail();
    if (signal?.aborted) {
      killAndFail();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    // A filename's UTF-8 bytes can straddle stdout chunks.
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      out += chunk;
      if (out.length > maxBufferBytes) killAndFail();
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

/** Bounded shallow-first async BFS walk skipping symlinks. */
export async function walkWorkspaceEntriesAsync(
  options: WalkWorkspaceEntriesOptions,
): Promise<WalkWorkspaceEntriesResult> {
  const {
    root,
    startDir = "",
    budget,
    deadline = Number.POSITIVE_INFINITY,
    signal,
    onDirectory,
    onFile,
    onAbort,
    onTimeout,
  } = options;

  const files: string[] = [];
  const dirs: string[] = [];
  let exhausted = false;
  const queue: string[] = [startDir];

  for (let next = 0; next < queue.length; next += 1) {
    if (signal?.aborted) {
      if (onAbort) throw onAbort();
      exhausted = true;
      break;
    }
    if (Date.now() > deadline) {
      if (onTimeout) throw onTimeout();
      exhausted = true;
      break;
    }
    const rel = queue[next]!;
    const absDir = rel ? join(root, rel) : root;
    let dirents;
    try {
      dirents = await readdir(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of dirents) {
      // Symlinks are skipped: the index must never cycle or leave root.
      if (dirent.isSymbolicLink()) continue;
      const childRel = rel ? `${rel}/${dirent.name}` : dirent.name;
      const childAbs = join(absDir, dirent.name);
      if (dirent.isDirectory()) {
        if (onDirectory && !onDirectory(dirent.name, childAbs, childRel)) continue;
        dirs.push(childRel);
        queue.push(childRel);
      } else if (dirent.isFile()) {
        if (onFile && !onFile(dirent.name, childAbs, childRel)) continue;
        files.push(childRel);
      }
      if (files.length + dirs.length >= budget) {
        exhausted = true;
        queue.length = 0;
        break;
      }
    }
  }
  return { files, dirs, exhausted };
}

/** Race a shared in-flight promise against an individual caller's deadline and abort signal. */
export function raceCallerConstraints<T>(
  promise: Promise<T>,
  options: {
    deadline: number;
    signal?: AbortSignal;
    onAbort: () => Error;
    onTimeout: () => Error;
  },
): Promise<T> {
  if (options.signal?.aborted) return Promise.reject(options.onAbort());
  const hasFiniteDeadline = Number.isFinite(options.deadline);
  const remainingMs = hasFiniteDeadline ? options.deadline - Date.now() : Number.POSITIVE_INFINITY;
  if (hasFiniteDeadline && remainingMs <= 0) return Promise.reject(options.onTimeout());

  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(options.onAbort());
    };
    if (hasFiniteDeadline) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(options.onTimeout());
      }, remainingMs);
      timer.unref?.();
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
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

export type WorkspaceFileIndexCacheOptions = {
  ttlMs?: number;
  /** Optional predicate matching a cache key against an invalidated root. */
  matchesRoot?: (key: string, root: string) => boolean;
};

export type WorkspaceFileIndexCache<T> = {
  getOrBuild(
    key: string,
    watchRoot: string,
    build: () => Promise<T>,
    caller?: {
      deadline?: number;
      signal?: AbortSignal;
      onAbort?: () => Error;
      onTimeout?: () => Error;
    },
  ): Promise<T>;
  peek(key: string): T | undefined;
  invalidate(root?: string): void;
  dispose(): void;
  getGeneration(key: string): number;
};

type CacheEntry<T> = {
  at: number;
  value: T;
  watchRoot: string;
  timer: ReturnType<typeof setTimeout>;
};

const activeCaches = new Set<WorkspaceFileIndexCache<unknown>>();

/** Dispose every active workspace file index cache and close all shared watchers. */
export function disposeAllWorkspaceFileIndexes(): void {
  for (const cache of activeCaches) {
    cache.dispose();
  }
  for (const watchRoot of [...sharedWatchers.keys()]) {
    closeSharedWatcher(watchRoot);
  }
}

/**
 * Create a generation-guarded, single-flight TTL cache backed by the shared
 * recursive `fs.watch` registry.
 */
export function createWorkspaceFileIndexCache<T>(
  options: WorkspaceFileIndexCacheOptions = {},
): WorkspaceFileIndexCache<T> {
  const ttlMs = options.ttlMs ?? DEFAULT_INDEX_TTL_MS;
  const matchesRoot = options.matchesRoot ?? ((key: string, root: string) => key === root);

  const entries = new Map<string, CacheEntry<T>>();
  const pending = new Map<string, Promise<T>>();
  const generations = new Map<string, number>();
  const watchedRootsByKey = new Map<string, string>();
  let globalGeneration = 0;

  const getGeneration = (key: string): number => globalGeneration + (generations.get(key) ?? 0);
  const bumpGeneration = (key: string): void => {
    generations.set(key, (generations.get(key) ?? 0) + 1);
  };

  const subscriber: WatcherSubscriber = {
    invalidateRoot: (watchRoot: string) => {
      for (const [key, root] of [...watchedRootsByKey.entries()]) {
        if (root === watchRoot) {
          evictKey(key, false);
        }
      }
      for (const key of [...entries.keys(), ...pending.keys()]) {
        if (matchesRoot(key, watchRoot)) {
          evictKey(key, false);
        }
      }
    },
  };

  const maybeDetachWatchRoot = (watchRoot: string | undefined): void => {
    if (!watchRoot) return;
    for (const root of watchedRootsByKey.values()) {
      if (root === watchRoot) return;
    }
    unsubscribeWatcher(watchRoot, subscriber);
  };

  const evictKey = (key: string, detachWatcher: boolean): void => {
    bumpGeneration(key);
    const existing = entries.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      entries.delete(key);
    }
    pending.delete(key);
    const watchRoot = watchedRootsByKey.get(key);
    watchedRootsByKey.delete(key);
    if (detachWatcher) {
      maybeDetachWatchRoot(watchRoot);
    }
  };

  const invalidate = (root?: string): void => {
    if (root === undefined) {
      globalGeneration += 1;
      for (const entry of entries.values()) {
        clearTimeout(entry.timer);
      }
      entries.clear();
      pending.clear();
      generations.clear();
      const roots = new Set(watchedRootsByKey.values());
      watchedRootsByKey.clear();
      for (const watchRoot of roots) {
        unsubscribeWatcher(watchRoot, subscriber);
      }
      return;
    }
    const keysToEvict = new Set<string>();
    for (const key of entries.keys()) {
      if (matchesRoot(key, root)) keysToEvict.add(key);
    }
    for (const key of pending.keys()) {
      if (matchesRoot(key, root)) keysToEvict.add(key);
    }
    for (const [key, watchRoot] of watchedRootsByKey.entries()) {
      if (watchRoot === root || matchesRoot(key, root)) keysToEvict.add(key);
    }
    for (const key of keysToEvict) {
      evictKey(key, true);
    }
    unsubscribeWatcher(root, subscriber);
  };

  const getOrBuild: WorkspaceFileIndexCache<T>["getOrBuild"] = async (
    key,
    watchRoot,
    build,
    caller,
  ) => {
    if (caller?.signal?.aborted) {
      throw caller.onAbort?.() ?? new Error("INDEX_CANCELLED");
    }
    if (caller?.deadline !== undefined && Date.now() > caller.deadline) {
      throw caller.onTimeout?.() ?? new Error("INDEX_TIMEOUT");
    }

    const cached = entries.get(key);
    if (cached && Date.now() - cached.at < ttlMs) {
      return cached.value;
    }

    let inFlight = pending.get(key);
    if (!inFlight) {
      const startGeneration = getGeneration(key);
      const promise = build()
        .then((value) => {
          if (getGeneration(key) === startGeneration) {
            const timer = setTimeout(() => {
              const current = entries.get(key);
              if (current?.value === value) {
                entries.delete(key);
                const prevRoot = watchedRootsByKey.get(key);
                watchedRootsByKey.delete(key);
                maybeDetachWatchRoot(prevRoot);
              }
            }, ttlMs);
            timer.unref?.();
            const previous = entries.get(key);
            if (previous) clearTimeout(previous.timer);
            entries.set(key, { at: Date.now(), value, watchRoot, timer });
            watchedRootsByKey.set(key, watchRoot);
            subscribeWatcher(watchRoot, subscriber);
          }
          return value;
        })
        .finally(() => {
          if (pending.get(key) === promise) {
            pending.delete(key);
          }
        });
      pending.set(key, promise);
      inFlight = promise;
    }

    if (caller?.deadline !== undefined || caller?.signal !== undefined) {
      return raceCallerConstraints(inFlight, {
        deadline: caller.deadline ?? Number.POSITIVE_INFINITY,
        signal: caller.signal,
        onAbort: caller.onAbort ?? (() => new Error("INDEX_CANCELLED")),
        onTimeout: caller.onTimeout ?? (() => new Error("INDEX_TIMEOUT")),
      });
    }
    return inFlight;
  };

  const peek = (key: string): T | undefined => {
    const cached = entries.get(key);
    if (cached && Date.now() - cached.at < ttlMs) {
      return cached.value;
    }
    return undefined;
  };

  const cache: WorkspaceFileIndexCache<T> = {
    getOrBuild,
    peek,
    invalidate,
    dispose: invalidate,
    getGeneration,
  };
  activeCaches.add(cache as WorkspaceFileIndexCache<unknown>);
  return cache;
}
