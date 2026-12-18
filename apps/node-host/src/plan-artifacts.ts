import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { FailedPreconditionError, InvalidArgumentError } from "./errors.js";
import { isRegularNonSymlinkDir, sha256Hex } from "./path-safety.js";

export const PLAN_MAX_MARKDOWN_BYTES = 512 * 1024;
export type PlanArtifact = { relativePath: string; sha256: string; sizeBytes: number };

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function artifactDirectory(workspace: string, kind: string, create: boolean): string {
  let root: string;
  try {
    root = realpathSync(workspace);
    if (!statSync(root).isDirectory()) throw new FailedPreconditionError("PLAN_WORKSPACE_REQUIRED");
  } catch (error) {
    if (error instanceof FailedPreconditionError) throw error;
    throw new FailedPreconditionError(create ? "PLAN_WORKSPACE_REQUIRED" : "PLAN_ARTIFACT_NOT_READY");
  }
  let path = root;
  for (const part of [".pi", kind]) {
    path = join(path, part);
    if (create) {
      try {
        mkdirSync(path, { mode: 0o700 });
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw new FailedPreconditionError("PLAN_ARTIFACT_WRITE_FAILED");
      }
    }
    try {
      if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) {
        throw new InvalidArgumentError("PLAN_ARTIFACT_PATH_UNSAFE");
      }
    } catch (error) {
      if (error instanceof InvalidArgumentError) throw error;
      throw new FailedPreconditionError(create ? "PLAN_ARTIFACT_WRITE_FAILED" : "PLAN_ARTIFACT_NOT_READY");
    }
  }
  return path;
}

function artifactStem(kind: string, title: string): string {
  const slug: string[] = [];
  for (const char of title) {
    if (/^[\p{L}\p{N}]$/u.test(char)) slug.push(char.length === 1 && char.charCodeAt(0) < 128 ? char.toLowerCase() : char);
    else if (slug.length && slug.at(-1) !== "-") slug.push("-");
    if (slug.length === 64) break;
  }
  if (slug.at(-1) === "-") slug.pop();
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = String(now.getFullYear()) + pad(now.getMonth() + 1) + pad(now.getDate()) + "-" + pad(now.getHours()) + pad(now.getMinutes());
  return (slug.join("") || kind) + "-" + stamp;
}

export function publishPlanArtifact(workspace: string, kind: string, title: string, bytes: Buffer) {
  const directory = artifactDirectory(workspace, kind, true);
  const stem = artifactStem(kind, title);
  for (let suffix = 1; suffix <= 10_000; suffix += 1) {
    const filename = suffix === 1 ? stem + ".md" : stem + "-" + suffix + ".md";
    const path = join(directory, filename);
    let fd: number;
    try {
      fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    } catch (error) {
      if (hasCode(error, "EEXIST")) continue;
      throw new FailedPreconditionError("PLAN_ARTIFACT_WRITE_FAILED");
    }
    const { dev, ino } = fstatSync(fd);
    const discard = () => {
      if (!isRegularNonSymlinkDir(directory) || realpathSync(dirname(path)) !== directory) return;
      try {
        const info = lstatSync(path);
        if (info.dev === dev && info.ino === ino) unlinkSync(path);
      } catch (error) {
        if (!hasCode(error, "ENOENT")) throw error;
      }
    };
    try {
      try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch {
      discard();
      throw new FailedPreconditionError("PLAN_ARTIFACT_WRITE_FAILED");
    }
    return {
      artifact: { relativePath: ".pi/" + kind + "/" + filename, sha256: sha256Hex(bytes), sizeBytes: bytes.length },
      discard,
    };
  }
  throw new InvalidArgumentError("PLAN_ARTIFACT_COLLISION_LIMIT");
}

export function verifyPlanArtifact(workspace: string, kind: string, artifact: PlanArtifact): void {
  const [pi, directoryKind, filename, ...extra] = artifact.relativePath.split("/");
  if (pi !== ".pi" || directoryKind !== kind || !filename?.endsWith(".md") ||
      filename.includes("..") || filename.includes("\\") || extra.length) {
    throw new InvalidArgumentError("PLAN_ARTIFACT_PATH_UNSAFE");
  }
  const directory = artifactDirectory(workspace, kind, false);
  let fd: number;
  try {
    fd = openSync(join(directory, filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new FailedPreconditionError("PLAN_ARTIFACT_NOT_READY");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new FailedPreconditionError("PLAN_ARTIFACT_NOT_READY");
    if (stat.size !== artifact.sizeBytes || stat.size > PLAN_MAX_MARKDOWN_BYTES) {
      throw new FailedPreconditionError("PLAN_ARTIFACT_HASH_MISMATCH");
    }
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length !== stat.size || sha256Hex(bytes.subarray(0, length)) !== artifact.sha256) {
      throw new FailedPreconditionError("PLAN_ARTIFACT_HASH_MISMATCH");
    }
  } catch (error) {
    if (error instanceof FailedPreconditionError) throw error;
    throw new FailedPreconditionError("PLAN_ARTIFACT_NOT_READY");
  } finally {
    closeSync(fd);
  }
}
