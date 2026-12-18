import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { InvalidArgumentError } from "./errors.js";
import { expandTilde } from "./migrations.js";
import type { NodeHostStore } from "./store.js";

/** Compute a lowercase SHA-256 hex digest of UTF-8 text or binary bytes. */
export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Resolve the canonical directory containing the SQLite database file. */
export function canonicalDataDir(store: NodeHostStore): string {
  const dir = dirname(store.dbPath);
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/** Return `lstatSync(path)` or `null` when missing or inaccessible. */
export function lstatOrNull(targetPath: string): Stats | null {
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

/** Return whether `dirPath` exists as a non-symlink directory (or resolves to an existing directory when `allowSymlink` is false). */
export function isRegularNonSymlinkDir(dirPath: string): boolean {
  const info = lstatOrNull(dirPath);
  return Boolean(info && !info.isSymbolicLink() && info.isDirectory());
}

/** Return whether `targetPath` resolves (following final path links if any) to an existing directory. */
export function isRealDirectory(targetPath: string): boolean {
  try {
    return statSync(realpathSync(expandTilde(targetPath))).isDirectory();
  } catch {
    return false;
  }
}

/** Return whether `targetPath` equals `rootDir` or lies strictly within `rootDir`. */
export function isWithinDir(rootDir: string, targetPath: string): boolean {
  const rel = relative(rootDir, targetPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Return whether `targetPath` lies strictly inside `rootDir` (never equal to `rootDir`). */
export function isStrictlyWithinDir(rootDir: string, targetPath: string): boolean {
  const rel = relative(rootDir, targetPath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Verify every existing component between `canonicalRoot` and `targetPath` is non-symlinked,
 * and optionally create missing intermediate directories safely inside `canonicalRoot`.
 */
export function ensureParentDirsWithinRoot(
  canonicalRoot: string,
  targetPath: string,
  createMissing: boolean,
): boolean {
  const rel = relative(canonicalRoot, targetPath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  const parts = rel.split(/[/\\]/).filter((part) => part.length > 0);
  if (parts.length === 0) return false;

  let cursor = canonicalRoot;
  for (let index = 0; index < parts.length - 1; index += 1) {
    cursor = resolve(cursor, parts[index]);
    const info = lstatOrNull(cursor);
    if (!info) {
      if (!createMissing) continue;
      mkdirSync(cursor, { mode: 0o700 });
    } else if (info.isSymbolicLink() || !info.isDirectory()) {
      return false;
    }
  }
  const leafInfo = lstatOrNull(targetPath);
  if (leafInfo?.isSymbolicLink()) return false;
  return !createMissing || isWithinDir(canonicalRoot, realpathSync(dirname(targetPath)));
}

/**
 * Read a bounded regular non-symlink file via `O_NOFOLLOW` + `fstatSync` to prevent symlink TOCTOU.
 * Returns `null` if the path does not exist, is not a regular file, or exceeds `maxBytes`.
 */
export function readRegularFileNoFollow(filePath: string, maxBytes: number): Buffer | null {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const data = readFileSync(fd);
    return data.length <= maxBytes ? data : null;
  } finally {
    closeSync(fd);
  }
}

/** Atomically write `content` to `targetPath` via a strict `O_CREAT | O_EXCL | O_NOFOLLOW` temp file. */
export function writeFileAtomicNoFollow(targetPath: string, content: string | Buffer, mode?: number): void {
  const tempPath = join(dirname(targetPath), `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  let fd: number | null = null;
  try {
    fd = openSync(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new InvalidArgumentError("temporary output path must be a regular file");
    }
    writeFileSync(fd, content);
    if (mode !== undefined) fchmodSync(fd, mode);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tempPath, targetPath);
    const directoryFd = openSync(dirname(targetPath), constants.O_RDONLY | constants.O_DIRECTORY);
    try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
  } catch (error) {
    if (fd !== null) closeSync(fd);
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore cleanup error if temp file was never created or already renamed.
    }
    throw error;
  }
}

/** Overwrite `targetPath` safely without following symlinks (`O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW`). */
export function writeRegularFileNoFollow(targetPath: string, content: Buffer | string): void {
  const fd = openSync(
    targetPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    0o644,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new InvalidArgumentError("target path must be a regular file");
    }
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
}
