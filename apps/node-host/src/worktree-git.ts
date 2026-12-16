import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { FailedPreconditionError, InvalidArgumentError } from "./errors.js";
import { expandTilde, resolvePathStrictFalse } from "./migrations.js";
import {
  ensureParentDirsWithinRoot,
  isRealDirectory as isResolvedDirectory,
  isRegularNonSymlinkDir,
  isStrictlyWithinDir,
  isWithinDir,
  lstatOrNull,
  readRegularFileNoFollow,
  writeRegularFileNoFollow,
} from "./path-safety.js";
import { readString, type DbRow, type NodeHostStore } from "./store.js";

export const WORKTREE_BRANCH_NAMESPACE = "loom";
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

export type WorktreeProbeInfo = {
  toplevel: string;
  prefix: string;
  commonDir: string;
  branch: string;
};

export type WorktreeProbeResult =
  | { available: true; uncommittedChanges: boolean; branch: string }
  | { available: false; errorCode: string; message: string };

export type GitResult = {
  status: number;
  stdout: string;
  stderr: string;
};

/** Domain error raised for git and isolated-worktree lifecycle preconditions. */
export class WorktreeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "WorktreeError";
    this.code = code;
  }
}

/** Convert a `WorktreeError` to gRPC `FAILED_PRECONDITION` matching Python Host `ExecuteDesktopRpc`. */
export function toWorktreeFailedPrecondition(error: unknown): never {
  if (error instanceof WorktreeError) {
    throw new FailedPreconditionError(`${error.code}: ${error.message}`);
  }
  throw error;
}

/** Return a clean Git subprocess environment with repository-override variables stripped. */
export function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete env.GIT_COMMON_DIR;
  return env;
}

function outputText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return "";
}

/** Execute `git` directly via `execFileSync` with array arguments, hook suppression, and bounded buffers. */
export function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = GIT_TIMEOUT_MS,
): GitResult {
  const fullArgs =
    args[0] === "--version"
      ? [...args]
      : [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.fsmonitor=false",
          "-c",
          "safe.bareRepository=explicit",
          ...args,
        ];
  try {
    const stdout = execFileSync("git", fullArgs, {
      cwd,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      env: sanitizedGitEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    if (error && typeof error === "object") {
      const errCode = Reflect.get(error, "code");
      if (errCode === "ENOENT") {
        if (!isResolvedDirectory(cwd)) {
          throw new WorktreeError("WORKTREE_MISSING", `directory does not exist: ${cwd}`);
        }
        throw new WorktreeError("WORKTREE_GIT_MISSING", "git was not found");
      }
      const killed = Reflect.get(error, "killed");
      const signal = Reflect.get(error, "signal");
      if (errCode === "ETIMEDOUT" || (killed === true && signal === "SIGTERM")) {
        throw new WorktreeError("WORKTREE_GIT_TIMEOUT", "git operation timed out");
      }
      const status = Reflect.get(error, "status");
      if (typeof status === "number") {
        return {
          status,
          stdout: outputText(Reflect.get(error, "stdout")),
          stderr: outputText(Reflect.get(error, "stderr")),
        };
      }
    }
    throw new WorktreeError(
      "WORKTREE_GIT_FAILED",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** Execute `git` and throw `WORKTREE_GIT_FAILED` on a non-zero exit code, returning trimmed stdout. */
export function runGitRequired(
  cwd: string,
  args: readonly string[],
  timeoutMs = GIT_TIMEOUT_MS,
): string {
  const result = runGit(cwd, args, timeoutMs);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new WorktreeError("WORKTREE_GIT_FAILED", detail || "git operation failed");
  }
  return result.stdout.trim();
}

/** Validate that a worktree folder exists on disk as a real non-symlink directory and return its canonical path. */
export function assertSafeWorktreeDir(rootPath: string): string {
  if (!isRegularNonSymlinkDir(rootPath)) {
    throw new WorktreeError("WORKTREE_MISSING", "the isolated worktree folder no longer exists");
  }
  try {
    return realpathSync(rootPath);
  } catch {
    throw new WorktreeError("WORKTREE_MISSING", "the isolated worktree folder no longer exists");
  }
}

/** Resolve the worktree folder path exposed to Electron Main, enforcing prefix containment inside `root`. */
export function resolveWorktreeLocationPath(row: DbRow): string {
  const rawRoot = readString(row, "path");
  const canonicalRoot = assertSafeWorktreeDir(rawRoot);
  const prefix = readString(row, "prefix").replace(/^\/+|\/+$/g, "");
  if (!prefix) {
    return rawRoot;
  }
  if (prefix.includes("\0") || isAbsolute(prefix) || prefix.startsWith("\\")) {
    throw new WorktreeError("WORKTREE_PATH_INVALID", "invalid worktree prefix");
  }
  if (prefix.split(/[/\\]/).includes("..")) {
    throw new WorktreeError("WORKTREE_PATH_INVALID", "invalid worktree prefix");
  }
  const joined = join(rawRoot, prefix);
  const resolved = resolvePathStrictFalse(joined);
  if (!isWithinDir(canonicalRoot, resolved)) {
    throw new WorktreeError("WORKTREE_PATH_INVALID", "invalid worktree prefix");
  }
  if (existsSync(joined) && !isWithinDir(canonicalRoot, realpathSync(joined))) {
    throw new WorktreeError("WORKTREE_PATH_INVALID", "invalid worktree prefix");
  }
  return joined;
}

/** Read the active non-delegation worktree row for `sessionId`, if any. */
export function readWorktreeRow(store: NodeHostStore, sessionId: string): DbRow | null {
  return store.queryOne(
    "SELECT * FROM worktrees WHERE session_id = ? AND delegation_id IS NULL",
    sessionId,
  );
}

/** Read `git status --porcelain` inside an isolated worktree without stripping leading status columns. */
export function readWorktreeGitStatus(row: DbRow): string {
  const root = readString(row, "path");
  assertSafeWorktreeDir(root);
  const result = runGit(root, ["status", "--porcelain"]);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new WorktreeError("WORKTREE_GIT_FAILED", detail || "git status failed");
  }
  return result.stdout.replace(/\n+$/, "");
}

/** Update `worktrees.status` and `updated_at` inside a transaction. */
export function setWorktreeStatus(store: NodeHostStore, rowId: string, status: string): void {
  store.withImmediateTransaction(() => {
    store.db
      .prepare("UPDATE worktrees SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, store.nowMs(), rowId);
  });
}

/** Probe whether a project directory is a valid Git working tree eligible for worktree isolation. */
export function probeWorktreeRepo(projectRoot: string): WorktreeProbeInfo {
  const expanded = expandTilde(projectRoot);
  let project: string;
  try {
    project = realpathSync(expanded);
  } catch {
    throw new WorktreeError("WORKTREE_NOT_GIT", "the project is not a directory");
  }
  let isDir = false;
  try {
    isDir = statSync(project).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    throw new WorktreeError("WORKTREE_NOT_GIT", "the project is not a directory");
  }
  if (runGit(project, ["--version"]).status !== 0) {
    throw new WorktreeError("WORKTREE_GIT_MISSING", "git was not found");
  }
  const inside = runGit(project, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.status !== 0 || inside.stdout.trim() !== "true") {
    throw new WorktreeError("WORKTREE_NOT_GIT", "the project is not inside a git working tree");
  }
  if (runGit(project, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).status !== 0) {
    throw new WorktreeError("WORKTREE_NO_COMMITS", "the repository has no commits yet");
  }
  const head = runGit(project, ["symbolic-ref", "--quiet", "HEAD"]);
  const refPrefix = "refs/heads/";
  const trimmedHead = head.stdout.trim();
  if (head.status !== 0 || !trimmedHead.startsWith(refPrefix)) {
    throw new WorktreeError("WORKTREE_DETACHED_HEAD", "the project is on a detached HEAD");
  }
  const branch = trimmedHead.slice(refPrefix.length);
  if (
    runGit(project, ["show-ref", "--verify", "--quiet", `refs/heads/${WORKTREE_BRANCH_NAMESPACE}`])
      .status === 0
  ) {
    throw new WorktreeError(
      "WORKTREE_BRANCH_NAMESPACE_TAKEN",
      `a branch named \`${WORKTREE_BRANCH_NAMESPACE}\` already exists`,
    );
  }
  const toplevel = realpathSync(runGitRequired(project, ["rev-parse", "--show-toplevel"]));
  const prefix = runGitRequired(project, ["rev-parse", "--show-prefix"]);
  const rawCommon = runGitRequired(project, ["rev-parse", "--git-common-dir"]);
  const commonDir = realpathSync(isAbsolute(rawCommon) ? rawCommon : resolve(project, rawCommon));
  return { toplevel, prefix, commonDir, branch };
}

/** Implement `worktree.probe`: validate git eligibility and report dirty working tree state. */
export function probeWorktree(projectPath: string): WorktreeProbeResult {
  const trimmed = projectPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new InvalidArgumentError("projectPath is required");
  }
  try {
    const info = probeWorktreeRepo(trimmed);
    const project = realpathSync(expandTilde(trimmed));
    const dirty = runGit(project, ["status", "--porcelain"]).stdout.trim().length > 0;
    return { available: true, uncommittedChanges: dirty, branch: info.branch };
  } catch (error) {
    if (error instanceof WorktreeError) {
      return { available: false, errorCode: error.code, message: error.message };
    }
    throw error;
  }
}

const MAX_INCLUDE_COPY_BYTES = 128 * 1024 * 1024;

function assertTreeHasNoEscapingSymlinks(subtreeRootCanonical: string, dirPath: string): void {
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const child = join(dirPath, entry.name);
    if (entry.isSymbolicLink()) {
      const linkTarget = readlinkSync(child);
      const resolved = resolvePathStrictFalse(child);
      if (isAbsolute(linkTarget) || !isWithinDir(subtreeRootCanonical, resolved)) {
        throw new WorktreeError("WORKTREE_INCLUDE_INVALID", `invalid .worktreeinclude path: ${child}`);
      }
    } else if (entry.isDirectory()) {
      assertTreeHasNoEscapingSymlinks(subtreeRootCanonical, child);
    }
  }
}

function copyContainedIncludeTree(
  canonicalTargetRoot: string,
  srcDir: string,
  dstDir: string,
): void {
  if (!ensureParentDirsWithinRoot(canonicalTargetRoot, join(dstDir, "__dir__"), true)) {
    throw new WorktreeError("WORKTREE_INCLUDE_INVALID", `invalid worktree target path: ${dstDir}`);
  }
  mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const srcChild = join(srcDir, entry.name);
    const dstChild = join(dstDir, entry.name);
    if (!ensureParentDirsWithinRoot(canonicalTargetRoot, dstChild, true)) {
      throw new WorktreeError("WORKTREE_INCLUDE_INVALID", `invalid worktree target path: ${dstChild}`);
    }
    if (entry.isSymbolicLink()) {
      const existingDst = lstatOrNull(dstChild);
      if (existingDst) unlinkSync(dstChild);
      symlinkSync(readlinkSync(srcChild), dstChild);
    } else if (entry.isDirectory()) {
      copyContainedIncludeTree(canonicalTargetRoot, srcChild, dstChild);
    } else if (entry.isFile()) {
      const bytes = readRegularFileNoFollow(srcChild, MAX_INCLUDE_COPY_BYTES);
      if (bytes !== null) writeRegularFileNoFollow(dstChild, bytes);
    }
  }
}

/** Copy `.worktreeinclude` entries safely with source/destination symlink containment checks. */
export function copyWorktreeIncludes(sourceRoot: string, targetRoot: string): void {
  const includePath = join(sourceRoot, ".worktreeinclude");
  const includeStat = lstatOrNull(includePath);
  if (!includeStat) return;
  if (includeStat.isSymbolicLink()) {
    const resolvedInclude = resolvePathStrictFalse(includePath);
    if (!isStrictlyWithinDir(sourceRoot, resolvedInclude)) {
      throw new WorktreeError("WORKTREE_INCLUDE_INVALID", "invalid .worktreeinclude path");
    }
  }
  let rawInclude: string;
  try {
    if (!statSync(includePath).isFile()) return;
    rawInclude = readFileSync(includePath, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && Reflect.get(error, "code") === "ENOENT") {
      return;
    }
    throw error;
  }

  const canonicalTargetRoot = realpathSync(targetRoot);
  for (const rawLine of rawInclude.split(/\r?\n/)) {
    const rel = rawLine.trim();
    if (!rel || rel.startsWith("#")) continue;
    if (
      rel.includes("\0") ||
      isAbsolute(rel) ||
      rel.startsWith("\\") ||
      rel === "." ||
      rel.split(/[/\\]/).includes("..")
    ) {
      throw new WorktreeError("WORKTREE_INCLUDE_INVALID", `invalid .worktreeinclude path: ${rel}`);
    }
    const directSource = join(sourceRoot, rel);
    const resolvedSource = resolvePathStrictFalse(directSource);
    if (!isStrictlyWithinDir(sourceRoot, resolvedSource)) {
      throw new WorktreeError("WORKTREE_INCLUDE_INVALID", `invalid .worktreeinclude path: ${rel}`);
    }
    if (!existsSync(resolvedSource)) continue;
    const directStat = lstatOrNull(directSource);
    if (directStat?.isSymbolicLink()) {
      throw new WorktreeError("WORKTREE_INCLUDE_INVALID", `invalid .worktreeinclude path: ${rel}`);
    }
    const targetPath = join(canonicalTargetRoot, rel);
    if (
      !isStrictlyWithinDir(canonicalTargetRoot, resolvePathStrictFalse(targetPath)) ||
      !ensureParentDirsWithinRoot(canonicalTargetRoot, targetPath, true)
    ) {
      throw new WorktreeError("WORKTREE_INCLUDE_INVALID", `invalid .worktreeinclude path: ${rel}`);
    }
    const sourceStat = statSync(resolvedSource);
    if (sourceStat.isDirectory()) {
      assertTreeHasNoEscapingSymlinks(resolvedSource, resolvedSource);
      copyContainedIncludeTree(canonicalTargetRoot, resolvedSource, targetPath);
    } else if (sourceStat.isFile()) {
      const bytes = readRegularFileNoFollow(resolvedSource, MAX_INCLUDE_COPY_BYTES);
      if (bytes !== null) writeRegularFileNoFollow(targetPath, bytes);
    }
  }
}
