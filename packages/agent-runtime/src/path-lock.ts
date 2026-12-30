/**
 * Serialize conflicting tool calls across identical, symlink-aliased, and
 * parent-child overlapping paths while keeping disjoint paths concurrent.
 *
 * The parent agent and its subagents run in one sidecar process but issue
 * `tools.execute` calls independently. The Node Host admits one mutation per
 * session at a time, so the writes themselves cannot tear; what it does not
 * give is a defined order for conflicting operations, and the sidecar's own
 * per-path bookkeeping needs one. The edit-recovery contract allows three
 * counted failures per path before terminating the prompt, which only means
 * "read fresh content and try again" if the attempts were ordered.
 *
 * Upgraded for Ticket 11 (amended parallel-read-batches ADR):
 * - Shared-read / exclusive-write semantics across identical paths,
 *   canonicalized symlink targets, and ancestor-descendant path pairs.
 * - Different paths never wait on each other, preserving full DAG fan-out.
 */

import { realpathSync } from "node:fs";
import { dirname, basename, join } from "node:path";

/**
 * Compare-equal lock key. Slashes are forward. `.` and empty segments drop,
 * and `..` pops the previous segment when there is one to pop — otherwise the
 * `..` stays, so a relative path that climbs past its root (`../x.ts`) is not
 * eaten. A leading `/` and a Windows drive prefix stay. The result is
 * lowercased.
 *
 * Delegate keys are `${worktreeKey}\0${path}` (`pathLockKey`). Only the path
 * half is collapsed, so `..` cannot pop the worktree id out of the key.
 * For symlink-aware keys use {@link resolveCanonicalLockPath}; this helper
 * performs lexical normalization only so callers can also key non-existent paths.
 */
export function normalizeLockPath(path: unknown): string {
  const raw = String(path ?? "").replaceAll("\\", "/");
  const separator = raw.indexOf("\0");
  if (separator >= 0) {
    const namespace = raw.slice(0, separator);
    const filePath = collapseLockPath(raw.slice(separator + 1));
    return `${namespace}\0${filePath}`.toLowerCase();
  }
  return collapseLockPath(raw).toLowerCase();
}

function realpathBestEffort(filePath: string): string {
  const missing: string[] = [];
  let candidate = filePath;
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const resolved = realpathSync(candidate);
      return missing.length > 0 ? join(resolved, ...missing.reverse()) : resolved;
    } catch {
      const parent = dirname(candidate);
      if (parent === candidate) return filePath;
      missing.push(basename(candidate));
      candidate = parent;
    }
  }
  return filePath;
}

/**
 * Canonicalize a lock key by resolving symlinks via `realpathSync` (falling
 * back to the nearest existing ancestor when the target does not yet exist),
 * then normalizing with {@link normalizeLockPath}. Namespace prefixes
 * (`${worktreeKey}\0${path}`) are preserved untouched.
 */
export function resolveCanonicalLockPath(path: unknown): string {
  const raw = String(path ?? "");
  if (!raw) return "";
  const separator = raw.indexOf("\0");
  if (separator >= 0) {
    const namespace = raw.slice(0, separator);
    const filePath = raw.slice(separator + 1);
    if (!filePath) return "";
    return normalizeLockPath(`${namespace}\0${realpathBestEffort(filePath)}`);
  }
  return normalizeLockPath(realpathBestEffort(raw));
}

function splitNamespace(key: string): { namespace: string; path: string } {
  const separator = key.indexOf("\0");
  if (separator >= 0) {
    return { namespace: key.slice(0, separator), path: key.slice(separator + 1) };
  }
  return { namespace: "", path: key };
}

/**
 * True when two normalized lock keys refer to the same path or when one is an
 * ancestor directory of the other within the same namespace.
 * Uses segment-boundary checks so `"src"` never overlaps `"src2"`.
 */
export function lockPathsOverlap(leftKey: string, rightKey: string): boolean {
  if (leftKey === rightKey) return true;
  const left = splitNamespace(leftKey);
  const right = splitNamespace(rightKey);
  if (left.namespace !== right.namespace) return false;
  if (!left.path || !right.path) return false;
  if (left.path === "/" || right.path === "/") return true;
  const shorter = left.path.length <= right.path.length ? left.path : right.path;
  const longer = left.path.length <= right.path.length ? right.path : left.path;
  return longer.startsWith(shorter) && longer[shorter.length] === "/";
}

function collapseLockPath(path: string): string {
  const drive = /^[A-Za-z]:/.exec(path)?.[0] ?? "";
  const body = drive ? path.slice(drive.length) : path;
  const absolute = body.startsWith("/");
  const stack: string[] = [];
  for (const segment of body.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!absolute) {
        stack.push("..");
      }
      continue;
    }
    stack.push(segment);
  }
  const joined = stack.join("/");
  return absolute ? `${drive}/${joined}` : `${drive}${joined}`;
}

type ActiveLock = {
  id: number;
  key: string;
  mode: "read" | "write";
  done: Promise<void>;
};

export type PathMutexOptions = {
  /** Resolve symlinks via `realpathSync` when computing lock keys. */
  canonicalize?: boolean;
};

export class PathMutex {
  private readonly canonicalize: boolean;
  private readonly active: ActiveLock[] = [];
  private nextId = 1;

  constructor(options?: PathMutexOptions) {
    this.canonicalize = options?.canonicalize === true;
  }

  private resolveKey(key: string): string {
    return this.canonicalize ? resolveCanonicalLockPath(key) : normalizeLockPath(key);
  }

  private acquire<T>(
    key: string,
    mode: "read" | "write",
    task: () => Promise<T>,
  ): Promise<T> {
    const path = this.resolveKey(key);
    if (!path) return task();

    // Collect every earlier conflicting lock (strict FIFO arrival order):
    // - A write conflicts with any earlier read or write on an overlapping path.
    // - A read conflicts with any earlier write on an overlapping path.
    const blockers = this.active
      .filter(
        (entry) =>
          lockPathsOverlap(entry.key, path) &&
          (mode === "write" || entry.mode === "write"),
      )
      .map((entry) => entry.done);

    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const done = blockers.length
      ? Promise.all(blockers).then(
          () => held,
          () => held,
        )
      : held;

    const lock: ActiveLock = {
      id: this.nextId++,
      key: path,
      mode,
      done,
    };
    this.active.push(lock);

    const runTask = async (): Promise<T> => {
      if (blockers.length > 0) {
        await Promise.allSettled(blockers);
      }
      try {
        return await task();
      } finally {
        release();
        const index = this.active.indexOf(lock);
        if (index >= 0) this.active.splice(index, 1);
      }
    };
    return runTask();
  }

  /** Run `task` exclusively once every earlier overlapping read or write has settled. */
  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    return this.acquire(key, "write", task);
  }

  /**
   * Run a read `task` once every earlier overlapping write (`run`) has settled.
   * Concurrent reads on identical or overlapping paths proceed in parallel;
   * a subsequent write waits for all earlier overlapping reads to finish.
   */
  read<T>(key: string, task: () => Promise<T>): Promise<T> {
    return this.acquire(key, "read", task);
  }

  /** True while any path still has a queued or running holder. */
  get busy(): boolean {
    return this.active.length > 0;
  }
}
