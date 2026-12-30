import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { expandTilde, resolvePathStrictFalse } from "./migrations.js";
import {
  canonicalDataDir,
  isRealDirectory,
  isRegularNonSymlinkDir,
  isStrictlyWithinDir,
  lstatOrNull,
} from "./path-safety.js";
import { readNullableString, readString, type DbRow, type NodeHostStore } from "./store.js";
import { disposeWorktreeShellWorkers } from "./shell-worker-pool.js";
import {
  copyWorktreeIncludes,
  probeWorktreeRepo,
  runGit,
  runGitRequired,
  sanitizedGitEnv,
  WORKTREE_BRANCH_NAMESPACE,
  WorktreeError,
} from "./worktree-git.js";

export const WORKTREE_SETUP_LOG_LIMIT = 16 * 1024;
const WORKTREE_SETUP_BUFFER_LIMIT = 64 * 1024;
const WORKTREE_SETUP_TIMEOUT_MS = 30 * 60 * 1000;
const INITIAL_PORT_BASE_OFFSET = 40_990;
const PORT_BLOCK_STRIDE = 10;

export type PendingWorktreeSetup = {
  rowId: string;
  root: string;
  projectRoot: string;
  command: string;
  portBase: number;
};

const activeWorktreeSetups = new WeakMap<NodeHostStore, Map<string, () => void>>();
const registeredCloseHooks = new WeakSet<NodeHostStore>();

function repoKey(toplevel: string): string {
  const name = basename(toplevel) || "repo";
  const safe = Array.from(name)
    .map((ch) => (/^[A-Za-z0-9_-]$/.test(ch) ? ch : "-"))
    .join("")
    .slice(0, 24);
  const digest = createHash("sha256").update(toplevel, "utf8").digest("hex").slice(0, 8);
  return `${safe || "repo"}-${digest}`;
}

/**
 * Create an isolated git worktree, persist its `worktrees` row with `port_base`,
 * copy `.worktreeinclude` entries, and return any pending setup command to launch post-commit.
 */
export function createWorktreeForSession(
  store: NodeHostStore,
  sessionId: string,
  projectRoot: string,
): PendingWorktreeSetup | null {
  const info = probeWorktreeRepo(projectRoot);
  const canonicalProject = realpathSync(expandTilde(projectRoot));
  const name = Array.from(sessionId)
    .filter((ch) => /^[A-Za-z0-9]$/.test(ch))
    .join("")
    .slice(0, 12);
  const root = join(canonicalDataDir(store), "worktrees", repoKey(info.toplevel), name);
  const branch = `${WORKTREE_BRANCH_NAMESPACE}/${name}`;

  if (lstatOrNull(root) !== null || existsSync(root)) {
    throw new WorktreeError("WORKTREE_PATH_EXISTS", `${root} already exists`);
  }
  if (runGit(canonicalProject, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0) {
    throw new WorktreeError("WORKTREE_PATH_EXISTS", `branch \`${branch}\` already exists`);
  }
  mkdirSync(dirname(root), { recursive: true, mode: 0o700 });

  const portRow = store.queryOne(
    "SELECT COALESCE(MAX(port_base), ?) + ? AS next_port FROM worktrees",
    INITIAL_PORT_BASE_OFFSET,
    PORT_BLOCK_STRIDE,
  );
  const port = Number(portRow?.next_port ?? 41_000);
  const now = store.nowMs();
  const rowId = store.generateId("worktree");
  store.db
    .prepare(
      `INSERT INTO worktrees(
         id, session_id, delegation_id, path, common_dir, prefix, branch,
         owner_branch, status, setup_status, port_base, created_at, updated_at
       ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'creating', 'none', ?, ?, ?)`,
    )
    .run(rowId, sessionId, root, info.commonDir, info.prefix, branch, info.branch, port, now, now);

  try {
    runGitRequired(canonicalProject, ["worktree", "add", "-q", "-b", branch, root, info.branch]);
    runGitRequired(root, ["worktree", "lock", "--reason", `loom session ${sessionId}`, root]);
    copyWorktreeIncludes(info.toplevel, root);
    const setupRow = store.queryOne(
      "SELECT command FROM worktree_setup_commands WHERE project_path = ?",
      canonicalProject,
    );
    const command = setupRow ? readString(setupRow, "command") : "";
    store.db
      .prepare("UPDATE worktrees SET status = 'active', setup_status = ?, updated_at = ? WHERE id = ?")
      .run(command ? "running" : "none", store.nowMs(), rowId);
    return command
      ? { rowId, root, projectRoot: canonicalProject, command, portBase: port }
      : null;
  } catch (error) {
    try {
      runGit(canonicalProject, ["worktree", "unlock", root]);
      runGit(canonicalProject, ["worktree", "remove", "--force", root]);
    } finally {
      if (isRegularNonSymlinkDir(root)) {
        rmSync(root, { recursive: true, force: true });
      }
      if (runGit(canonicalProject, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0) {
        runGit(canonicalProject, ["branch", "-D", branch]);
      }
      store.db.prepare("DELETE FROM worktrees WHERE id = ?").run(rowId);
    }
    throw error;
  }
}

function appendBoundedTail(current: string, chunk: string, limit: number): string {
  const combined = current + chunk;
  return combined.length > limit ? combined.slice(-limit) : combined;
}

function terminateSetupProcess(child: ChildProcess): void {
  child.stdout?.destroy();
  child.stderr?.destroy();
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  const signalProcess = (sig: NodeJS.Signals) => {
    if (typeof pid === "number" && pid > 0) {
      try {
        process.kill(-pid, sig);
        return;
      } catch {
        // Fall back to signaling the direct child when process-group signaling fails.
      }
    }
    try {
      child.kill(sig);
    } catch {
      // Process may have exited concurrently.
    }
  };
  signalProcess("SIGTERM");
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      signalProcess("SIGKILL");
    }
  }, 250);
  killTimer.unref();
}

function ensureStoreSetupMap(store: NodeHostStore): Map<string, () => void> {
  let map = activeWorktreeSetups.get(store);
  if (!map) {
    map = new Map();
    activeWorktreeSetups.set(store, map);
  }
  if (!registeredCloseHooks.has(store)) {
    registeredCloseHooks.add(store);
    store.registerCloseHook(() => closeWorktreeSetups(store));
  }
  return map;
}

/** Terminate all active background worktree setup processes associated with `store`. */
export function closeWorktreeSetups(store: NodeHostStore): void {
  const map = activeWorktreeSetups.get(store);
  if (!map) return;
  for (const cancel of [...map.values()]) {
    cancel();
  }
  map.clear();
}

function stopWorktreeSetup(store: NodeHostStore, rowId: string): void {
  const map = activeWorktreeSetups.get(store);
  const cancel = map?.get(rowId);
  if (cancel) {
    cancel();
    map?.delete(rowId);
  }
}

/** Launch a committed worktree's background setup command with bounded logs and shutdown cleanup. */
export function startWorktreeSetup(store: NodeHostStore, pending: PendingWorktreeSetup): void {
  if (store.isClosed()) return;
  const setups = ensureStoreSetupMap(store);
  let stdoutTail = "";
  let stderrTail = "";
  let timedOut = false;
  let settled = false;

  const persistOutcome = (status: "ok" | "failed", log: string) => {
    if (store.isClosed()) return;
    try {
      store.withImmediateTransaction(() => {
        if (store.isClosed()) return;
        store.db
          .prepare("UPDATE worktrees SET setup_status = ?, setup_log = ?, updated_at = ? WHERE id = ?")
          .run(status, log, store.nowMs(), pending.rowId);
      });
    } catch (error) {
      if (!store.isClosed()) {
        console.warn("worktree setup outcome persistence failed:", error);
      }
    }
  };

  const setupEnv = sanitizedGitEnv();
  setupEnv.PI_PROJECT_ROOT = pending.projectRoot;
  setupEnv.PI_WORKTREE_ROOT = pending.root;
  setupEnv.PI_PORT = String(pending.portBase);

  let child: ChildProcess;
  try {
    child = spawn("/bin/sh", ["-lc", pending.command], {
      cwd: pending.root,
      detached: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: setupEnv,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    persistOutcome("failed", msg.slice(-WORKTREE_SETUP_LOG_LIMIT));
    return;
  }

  const timer = setTimeout(() => {
    timedOut = true;
    terminateSetupProcess(child);
  }, WORKTREE_SETUP_TIMEOUT_MS);

  const cleanup = () => {
    clearTimeout(timer);
    setups.delete(pending.rowId);
  };

  setups.set(pending.rowId, () => {
    settled = true;
    cleanup();
    terminateSetupProcess(child);
  });

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdoutTail = appendBoundedTail(stdoutTail, chunk, WORKTREE_SETUP_BUFFER_LIMIT);
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderrTail = appendBoundedTail(stderrTail, chunk, WORKTREE_SETUP_BUFFER_LIMIT);
  });

  child.once("error", (error) => {
    if (settled) return;
    settled = true;
    cleanup();
    persistOutcome("failed", error.message.slice(-WORKTREE_SETUP_LOG_LIMIT));
  });

  child.once("close", (code) => {
    if (settled) return;
    settled = true;
    cleanup();
    const combined = `${stdoutTail}${stderrTail ? "\n" : ""}${stderrTail}`;
    const log = (timedOut ? combined || "worktree setup timed out" : combined).slice(
      -WORKTREE_SETUP_LOG_LIMIT,
    );
    persistOutcome(!timedOut && code === 0 ? "ok" : "failed", log);
  });
}

function assertManagedWorktreePath(store: NodeHostStore, rawRootPath: string): void {
  const managedRoot = resolvePathStrictFalse(join(canonicalDataDir(store), "worktrees"));
  const info = lstatOrNull(rawRootPath);
  const candidate =
    info?.isSymbolicLink()
      ? join(resolvePathStrictFalse(dirname(rawRootPath)), basename(rawRootPath))
      : resolvePathStrictFalse(rawRootPath);
  if (!isStrictlyWithinDir(managedRoot, candidate)) {
    throw new WorktreeError("WORKTREE_PATH_INVALID", `refusing to remove unmanaged path: ${rawRootPath}`);
  }
}

/**
 * Safely remove an isolated worktree directory, git registration, and branch.
 * Refuses any path outside `<dataDir>/worktrees` and defers DB row deletion when the repo is missing.
 */
export function removeWorktreeRecord(
  store: NodeHostStore,
  row: DbRow,
  projectRootOverride?: string,
): boolean {
  const rowId = readString(row, "id");
  const rawRoot = readString(row, "path");
  const branchName = readString(row, "branch");
  const sessionId = readNullableString(row, "session_id");
  stopWorktreeSetup(store, rowId);
  void disposeWorktreeShellWorkers(store, rawRoot);
  assertManagedWorktreePath(store, rawRoot);

  let project = projectRootOverride ?? "";
  if (!project && sessionId) {
    const sess = store.queryOne("SELECT project_root FROM sessions WHERE id = ?", sessionId);
    project = sess ? readString(sess, "project_root") : "";
  }

  const gitReady =
    isAbsolute(project) &&
    isRealDirectory(project) &&
    runGit(project, ["rev-parse", "--git-dir"]).status === 0;

  let pruned = false;
  const info = lstatOrNull(rawRoot);
  if (!info) {
    pruned = true;
  } else if (info.isSymbolicLink() || !info.isDirectory()) {
    unlinkSync(rawRoot);
    pruned = true;
  } else {
    if (gitReady) {
      runGit(project, ["worktree", "unlock", rawRoot]);
      runGitRequired(project, ["worktree", "remove", "--force", rawRoot]);
    } else {
      rmSync(rawRoot, { recursive: true, force: true });
      pruned = true;
    }
  }

  if (gitReady) {
    if (!isRegularNonSymlinkDir(rawRoot)) {
      runGit(project, ["worktree", "unlock", rawRoot]);
    }
    if (pruned) {
      runGit(project, ["worktree", "prune"]);
    }
    const branchCheck = runGit(project, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branchName}`,
    ]);
    if (branchCheck.status === 0) {
      runGitRequired(project, ["branch", "-D", branchName]);
    } else if (branchCheck.status !== 1) {
      const detail = (branchCheck.stderr || branchCheck.stdout).trim();
      throw new WorktreeError("WORKTREE_GIT_FAILED", detail || "git show-ref failed");
    }
    store.withImmediateTransaction(() => {
      store.db.prepare("DELETE FROM worktrees WHERE id = ?").run(rowId);
    });
    return true;
  }

  store.withImmediateTransaction(() => {
    store.db.prepare("UPDATE worktrees SET port_base = NULL WHERE id = ?").run(rowId);
  });
  return false;
}

/** Best-effort post-commit cleanup of an isolated worktree after session deletion. */
export function cleanupDeletedSessionWorktree(
  store: NodeHostStore,
  sessionId: string,
  worktreeRow: DbRow | null,
  projectRoot: string,
): void {
  if (!worktreeRow) return;
  try {
    const cleaned = removeWorktreeRecord(store, worktreeRow, projectRoot);
    if (!cleaned) {
      process.stderr.write(
        `worktree cleanup deferred for session ${sessionId}: git repository is unavailable\n`,
      );
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`worktree cleanup deferred for session ${sessionId}: ${detail}\n`);
  }
}

function worktreeProjectFromCommonDir(row: DbRow): string {
  const commonDir = readString(row, "common_dir");
  return basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
}

/** Retry deferred worktree cleanup for orphaned rows left behind by deleted sessions. */
export function recoverOrphanedWorktrees(store: NodeHostStore): void {
  const rows = store.queryAll(
    "SELECT * FROM worktrees WHERE session_id IS NULL AND delegation_id IS NULL",
  );
  for (const row of rows) {
    const rawPath = readString(row, "path");
    const rootExisted = lstatOrNull(rawPath) !== null || existsSync(rawPath);
    try {
      const cleaned = removeWorktreeRecord(store, row, worktreeProjectFromCommonDir(row));
      if (!cleaned && rootExisted) {
        process.stderr.write(
          `worktree cleanup deferred for ${readString(row, "id")}: git repository is unavailable\n`,
        );
      }
    } catch (error) {
      if (rootExisted) {
        const detail = error instanceof Error ? error.message : String(error);
        process.stderr.write(`worktree cleanup deferred for ${readString(row, "id")}: ${detail}\n`);
      }
    }
  }
}
