import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { InvalidArgumentError, NotFoundError } from "./errors.js";
import {
  isRegularNonSymlinkDir,
  isStrictlyWithinDir,
  lstatOrNull,
  readRegularFileNoFollow,
  sha256Hex,
} from "./path-safety.js";
import { readOwnField, readStringField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { readSessionRow } from "./sessions.js";
import { readNullableString, readString, type DbRow, type NodeHostStore } from "./store.js";
import {
  assertSafeWorktreeDir,
  probeWorktree,
  readWorktreeGitStatus,
  readWorktreeRow,
  resolveWorktreeLocationPath,
  runGit,
  runGitRequired,
  setWorktreeStatus,
  toWorktreeFailedPrecondition,
  WorktreeError,
} from "./worktree-git.js";
import { recoverOrphanedWorktrees } from "./worktrees.js";

const MAX_UNTRACKED_FINGERPRINT_BYTES = 64 * 1024 * 1024;

export type WorktreePreviewCommit = { sha: string; subject: string };
export type WorktreePreviewFile = { status: string; path: string; uncommitted: boolean };
export type WorktreePreview = {
  branch: string;
  ownerBranch: string;
  commits: WorktreePreviewCommit[];
  files: WorktreePreviewFile[];
  conflict: boolean;
  previewToken: string;
};
export type WorktreePreviewResult = { preview: WorktreePreview };
export type WorktreePendingWork = { unmergedCommits: number; uncommittedChanges: boolean };
export type WorktreeSetupLogResult = { setupStatus: string; log: string | null };
export type WorktreeBehindResult = { commits: number };
export type WorktreeBehindAllResult = { counts: Record<string, number>; statusesChanged: boolean };
export type WorktreeSyncResult = { outcome: { result: "synced" } };
export type WorktreeMergeResult = {
  outcome: { result: "merged"; commits: number; files: number } | { result: "nothingToMerge" };
};

function requireSessionId(sessionId: string): string {
  if (!sessionId) {
    throw new InvalidArgumentError("sessionId is required");
  }
  return sessionId;
}

function requireSessionWorktree(
  store: NodeHostStore,
  sessionId: string,
): { row: DbRow; projectRoot: string; rootPath: string } {
  const validId = requireSessionId(sessionId);
  const row = readWorktreeRow(store, validId);
  if (!row) {
    throw new WorktreeError("WORKTREE_NOT_ISOLATED", "the session has no isolated worktree");
  }
  const sessionRow = readSessionRow(store, validId);
  return {
    row,
    projectRoot: readString(sessionRow, "project_root"),
    rootPath: readString(row, "path"),
  };
}

function parseBehindCount(raw: string): number {
  const parsed = Number.parseInt(raw || "0", 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Implement `worktree.location`: return the active worktree directory path for a session. */
export function getWorktreeLocation(store: NodeHostStore, sessionId: string): { path: string } {
  const { row } = requireSessionWorktree(store, sessionId);
  return { path: resolveWorktreeLocationPath(row) };
}

/** Implement `worktree.setupCommand.get`: fetch the persisted per-project setup command. */
export function getWorktreeSetupCommand(
  store: NodeHostStore,
  projectPath: string,
): { command: string | null } {
  const canonical = store.canonicalProjectRoot(projectPath);
  const row = store.queryOne(
    "SELECT command FROM worktree_setup_commands WHERE project_path = ?",
    canonical,
  );
  return { command: row ? readString(row, "command") : null };
}

/** Implement `worktree.setupCommand.set`: store or delete the per-project setup command. */
export function setWorktreeSetupCommand(
  store: NodeHostStore,
  projectPath: string,
  command: unknown,
): { ok: true } {
  const canonical = store.canonicalProjectRoot(projectPath);
  if (command !== undefined && command !== null && typeof command !== "string") {
    throw new InvalidArgumentError("command must be a string");
  }
  if (typeof command === "string" && command.includes("\0")) {
    throw new InvalidArgumentError("command contains invalid NUL byte");
  }
  const trimmed = typeof command === "string" ? command.trim() : "";
  store.withImmediateTransaction(() => {
    if (!trimmed) {
      store.db.prepare("DELETE FROM worktree_setup_commands WHERE project_path = ?").run(canonical);
    } else {
      store.db
        .prepare(
          "INSERT OR REPLACE INTO worktree_setup_commands(project_path, command, updated_at_ms) VALUES (?, ?, ?)",
        )
        .run(canonical, trimmed, store.nowMs());
    }
  });
  return { ok: true };
}

/** Implement `worktree.setupLog`: return persisted `setupStatus` and bounded `log`. */
export function getWorktreeSetupLog(
  store: NodeHostStore,
  sessionId: string,
): WorktreeSetupLogResult {
  const { row } = requireSessionWorktree(store, sessionId);
  return {
    setupStatus: readNullableString(row, "setup_status") || "none",
    log: readNullableString(row, "setup_log"),
  };
}

/** Implement `worktree.pendingWork`: report unmerged commits and dirty working state. */
export function getWorktreePendingWork(
  store: NodeHostStore,
  sessionId: string,
): WorktreePendingWork {
  const { row, projectRoot, rootPath } = requireSessionWorktree(store, sessionId);
  const branch = readString(row, "branch");
  const ownerBranch = readString(row, "owner_branch");
  const commits = parseBehindCount(
    runGitRequired(projectRoot, ["rev-list", "--count", `${ownerBranch}..${branch}`]),
  );
  const dirty = isRegularNonSymlinkDir(rootPath)
    ? readWorktreeGitStatus(row).trim().length > 0
    : false;
  return { unmergedCommits: commits, uncommittedChanges: dirty };
}

/** Implement `worktree.behind`: count project commits absent from the session worktree branch. */
export function getWorktreeBehind(
  store: NodeHostStore,
  sessionId: string,
): WorktreeBehindResult {
  const { row, projectRoot } = requireSessionWorktree(store, sessionId);
  const branch = readString(row, "branch");
  const ownerBranch = readString(row, "owner_branch");
  const commits = parseBehindCount(
    runGitRequired(projectRoot, ["rev-list", "--count", `${branch}..${ownerBranch}`]),
  );
  return { commits };
}

/** Implement `worktree.behindAll`: count behind commits across all active isolated sessions. */
export function getWorktreeBehindAll(store: NodeHostStore): WorktreeBehindAllResult {
  const counts: Record<string, number> = {};
  const rows = store.queryAll(
    "SELECT * FROM worktrees WHERE session_id IS NOT NULL AND delegation_id IS NULL",
  );
  for (const row of rows) {
    const sessionId = readString(row, "session_id");
    if (!sessionId) continue;
    try {
      const sessionRow = readSessionRow(store, sessionId);
      const projectRoot = readString(sessionRow, "project_root");
      const branch = readString(row, "branch");
      const ownerBranch = readString(row, "owner_branch");
      const raw = runGitRequired(projectRoot, ["rev-list", "--count", `${branch}..${ownerBranch}`]);
      counts[sessionId] = parseBehindCount(raw);
    } catch (error) {
      if (error instanceof NotFoundError || error instanceof WorktreeError) {
        continue;
      }
      throw error;
    }
  }
  return { counts, statusesChanged: false };
}

function parseCommitsOutput(commitsRaw: string): WorktreePreviewCommit[] {
  const commits: WorktreePreviewCommit[] = [];
  for (const item of commitsRaw.split("\0")) {
    if (!item.includes("\x1f")) continue;
    const trimmed = item.trim();
    const sep = trimmed.indexOf("\x1f");
    if (sep >= 0) {
      commits.push({ sha: trimmed.slice(0, sep), subject: trimmed.slice(sep + 1) });
    }
  }
  return commits;
}

function parsePreviewFiles(
  diffRaw: string,
  statusOutput: string,
): WorktreePreviewFile[] {
  let files: WorktreePreviewFile[] = [];
  for (const line of diffRaw.split(/\r?\n/)) {
    const tab = line.indexOf("\t");
    if (tab >= 0) {
      files.push({
        status: line.slice(0, tab).slice(0, 1),
        path: line.slice(tab + 1),
        uncommitted: false,
      });
    }
  }
  for (const line of statusOutput.split(/\r?\n/)) {
    if (line.length >= 4) {
      const path = line.slice(3);
      files = files.filter((item) => item.path !== path);
      files.push({
        status: line.slice(0, 2).trim() || "?",
        path,
        uncommitted: true,
      });
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

function collectUntrackedFingerprints(
  rootPath: string,
  canonicalRoot: string,
  fingerprint: string[],
): void {
  const untracked = runGitRequired(rootPath, ["ls-files", "--others", "--exclude-standard", "-z"]);
  for (const rel of untracked.split("\0")) {
    if (!rel) continue;
    if (
      rel.includes("\0") ||
      isAbsolute(rel) ||
      rel.startsWith("\\") ||
      rel.split(/[/\\]/).includes("..")
    ) {
      continue;
    }
    const candidate = join(rootPath, rel);
    const info = lstatOrNull(candidate);
    if (!info || info.isSymbolicLink() || !info.isFile()) continue;
    let resolvedCandidate: string;
    try {
      resolvedCandidate = realpathSync(candidate);
    } catch {
      continue;
    }
    if (!isStrictlyWithinDir(canonicalRoot, resolvedCandidate)) continue;
    const bytes = readRegularFileNoFollow(resolvedCandidate, MAX_UNTRACKED_FINGERPRINT_BYTES);
    if (bytes === null) {
      throw new WorktreeError("WORKTREE_GIT_FAILED", `untracked file exceeds preview size limit or is invalid: ${rel}`);
    }
    fingerprint.push(rel, bytes.toString("hex"));
  }
}

/** Implement `worktree.preview`: build commits, changed files, conflict flag, and preview token. */
export function previewWorktree(store: NodeHostStore, sessionId: string): WorktreePreviewResult {
  const { row, projectRoot, rootPath } = requireSessionWorktree(store, sessionId);
  const status = readWorktreeGitStatus(row);
  const canonicalRoot = realpathSync(rootPath);
  const branch = readString(row, "branch");
  const ownerBranch = readString(row, "owner_branch");

  const commits = parseCommitsOutput(
    runGitRequired(rootPath, ["log", "-z", "--format=%H%x1f%s", `${ownerBranch}..${branch}`]),
  );
  const files = parsePreviewFiles(
    runGitRequired(rootPath, ["diff", "--no-renames", "--name-status", `${ownerBranch}...${branch}`]),
    status,
  );
    const gitSubdir = join(rootPath, ".git");
  const conflict = isRegularNonSymlinkDir(gitSubdir) && existsSync(join(gitSubdir, "MERGE_HEAD"));
  const head = runGitRequired(rootPath, ["rev-parse", "HEAD"]);
  const ownerTip = runGitRequired(projectRoot, ["rev-parse", ownerBranch]);
  const fingerprint = [
    head,
    ownerTip,
    conflict ? "True" : "False",
    status,
    runGitRequired(rootPath, ["diff", "--binary"]),
  ];
  collectUntrackedFingerprints(rootPath, canonicalRoot, fingerprint);
  const previewToken = sha256Hex(fingerprint.join("\n")).slice(0, 16);

  return {
    preview: { branch, ownerBranch, commits, files, conflict, previewToken },
  };
}

/** Implement `worktree.sync`: merge `ownerBranch` into the session worktree, recording conflicts. */
export function syncWorktree(store: NodeHostStore, sessionId: string): WorktreeSyncResult {
  const { row, rootPath } = requireSessionWorktree(store, sessionId);
  assertSafeWorktreeDir(rootPath);
  const rowId = readString(row, "id");
  const ownerBranch = readString(row, "owner_branch");
  const result = runGit(rootPath, ["merge", "--no-edit", ownerBranch]);
  if (result.status !== 0) {
    setWorktreeStatus(store, rowId, "conflict");
    const detail = (result.stderr || result.stdout).trim();
    throw new WorktreeError("WORKTREE_CONFLICT", detail || "merge conflict");
  }
  setWorktreeStatus(store, rowId, "active");
  return { outcome: { result: "synced" } };
}

/** Implement `worktree.merge`: validate preview token, merge owner branch, and fast-forward project. */
export function mergeWorktree(
  store: NodeHostStore,
  sessionId: string,
  previewToken: string,
): WorktreeMergeResult {
  const { row, projectRoot, rootPath } = requireSessionWorktree(store, sessionId);
  const preview = previewWorktree(store, sessionId).preview;
  if (preview.previewToken !== previewToken) {
    throw new WorktreeError(
      "WORKTREE_CHANGED_SINCE_PREVIEW",
      "the session or project changed after the preview",
    );
  }
  if (preview.commits.length === 0 && preview.files.length === 0 && !preview.conflict) {
    return { outcome: { result: "nothingToMerge" } };
  }
  const branch = readString(row, "branch");
  const ownerBranch = readString(row, "owner_branch");
  const rowId = readString(row, "id");

  const currentBranch = runGitRequired(rootPath, ["branch", "--show-current"]);
  if (currentBranch !== branch) {
    throw new WorktreeError(
      "WORKTREE_SESSION_BRANCH_CHANGED",
      "the worktree is no longer on its own branch",
    );
  }
  if (readWorktreeGitStatus(row).trim().length > 0) {
    runGitRequired(rootPath, ["add", "-A"]);
    const sessionRow = readSessionRow(store, sessionId);
    const title = readString(sessionRow, "title") || "session";
    runGitRequired(rootPath, ["commit", "-q", "-m", `${title} (loom session)`]);
  }
  const merged = runGit(rootPath, ["merge", "--no-edit", ownerBranch]);
  if (merged.status !== 0) {
    setWorktreeStatus(store, rowId, "conflict");
    const detail = (merged.stderr || merged.stdout).trim();
    throw new WorktreeError("WORKTREE_CONFLICT", detail || "merge conflict");
  }
  if (runGitRequired(projectRoot, ["status", "--porcelain"]).length > 0) {
    throw new WorktreeError(
      "WORKTREE_PROJECT_DIRTY",
      "uncommitted changes in the project would be overwritten",
    );
  }
  const landing = runGitRequired(rootPath, ["rev-parse", branch]);
  runGitRequired(projectRoot, ["merge", "--ff-only", "--no-edit", landing]);
  setWorktreeStatus(store, rowId, "merged");
  return {
    outcome: { result: "merged", commits: preview.commits.length, files: preview.files.length },
  };
}

function wrapWorktreeRpc<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    toWorktreeFailedPrecondition(error);
  }
}

/** Register all 11 `worktree.*` `ExecuteDesktopRpc` compatibility methods on `HostControlRegistry`. */
export const registerWorktreesModule: HostControlModule = (registry, context) => {
  const { store } = context;
  recoverOrphanedWorktrees(store);

  registry.registerDesktopMethod("worktree.probe", (params) =>
    probeWorktree(readStringField(params, "projectPath")),
  );
  registry.registerDesktopMethod("worktree.location", (params) =>
    wrapWorktreeRpc(() => getWorktreeLocation(store, readStringField(params, "sessionId"))),
  );
  registry.registerDesktopMethod("worktree.setupCommand.get", (params) =>
    wrapWorktreeRpc(() => getWorktreeSetupCommand(store, readStringField(params, "projectPath"))),
  );
  registry.registerDesktopMethod("worktree.setupCommand.set", (params) =>
    wrapWorktreeRpc(() =>
      setWorktreeSetupCommand(
        store,
        readStringField(params, "projectPath"),
        readOwnField(params, "command"),
      ),
    ),
  );
  registry.registerDesktopMethod("worktree.setupLog", (params) =>
    wrapWorktreeRpc(() => getWorktreeSetupLog(store, readStringField(params, "sessionId"))),
  );
  registry.registerDesktopMethod("worktree.pendingWork", (params) =>
    wrapWorktreeRpc(() => getWorktreePendingWork(store, readStringField(params, "sessionId"))),
  );
  registry.registerDesktopMethod("worktree.preview", (params) =>
    wrapWorktreeRpc(() => previewWorktree(store, readStringField(params, "sessionId"))),
  );
  registry.registerDesktopMethod("worktree.behind", (params) =>
    wrapWorktreeRpc(() => getWorktreeBehind(store, readStringField(params, "sessionId"))),
  );
  registry.registerDesktopMethod("worktree.behindAll", () =>
    wrapWorktreeRpc(() => getWorktreeBehindAll(store)),
  );
  registry.registerDesktopMethod("worktree.sync", (params) =>
    wrapWorktreeRpc(() => syncWorktree(store, readStringField(params, "sessionId"))),
  );
  registry.registerDesktopMethod("worktree.merge", (params) =>
    wrapWorktreeRpc(() =>
      mergeWorktree(
        store,
        readStringField(params, "sessionId"),
        readStringField(params, "previewToken"),
      ),
    ),
  );
};
