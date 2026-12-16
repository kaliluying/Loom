import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { InvalidArgumentError, NotFoundError } from "./errors.js";
import { compactJsonStringify, parseStrictJson } from "./json.js";
import { computeMessageSearchText, resolvePathStrictFalse } from "./migrations.js";
import { isPlainRecord, readOwnField, readStringField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { readSessionRow } from "./sessions.js";
import { readNumber, readString, type NodeHostStore } from "./store.js";
import {
  canonicalDataDir,
  isStrictlyWithinDir,
  isWithinDir,
  lstatOrNull,
} from "./worktree-git.js";

const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const MAX_META_BYTES = 1024 * 1024;
const SAFE_COMPONENT_PATTERN = /^[A-Za-z0-9_-]+$/;

export type ReviewRollbackStatus =
  | "rolledBack"
  | "alreadyRolledBack"
  | "conflict"
  | "unavailable";

export type ReviewRollbackResult = {
  status: ReviewRollbackStatus;
  snapshotId: string;
  messageId: string;
  path: string;
};

function sha256Hex(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function sortJsonKeys(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => sortJsonKeys(item));
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const entry = Object.getOwnPropertyDescriptor(value, key)?.value;
    if (entry !== undefined) {
      Object.defineProperty(sorted, key, {
        value: sortJsonKeys(entry),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return sorted;
}

function resolveSnapshotDirectory(dataDir: string, sessionId: string, snapshotId: string): string {
  if (!SAFE_COMPONENT_PATTERN.test(sessionId) || !SAFE_COMPONENT_PATTERN.test(snapshotId)) {
    throw new InvalidArgumentError("invalid review snapshot identity");
  }
  const reviewRoot = join(dataDir, "review-changes");
  const sessionDir = join(reviewRoot, sessionId);
  const snapshotDir = join(sessionDir, snapshotId);

  for (const dirPath of [reviewRoot, sessionDir, snapshotDir]) {
    const info = lstatOrNull(dirPath);
    if (!info) {
      throw new NotFoundError("review snapshot not found");
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new InvalidArgumentError("invalid review snapshot identity");
    }
  }
  return snapshotDir;
}

function readSnapshotMeta(
  snapshotDir: string,
  sessionId: string,
): Record<string, unknown> {
  const metaPath = join(snapshotDir, "meta.json");
  const info = lstatOrNull(metaPath);
  if (!info) {
    throw new NotFoundError("review snapshot not found");
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_META_BYTES) {
    throw new InvalidArgumentError("invalid review snapshot metadata");
  }
  const parsed = parseStrictJson(readFileSync(metaPath, "utf8"));
  if (!isPlainRecord(parsed)) {
    throw new InvalidArgumentError("invalid review snapshot metadata");
  }
  if (readOwnField(parsed, "sessionId") !== sessionId) {
    throw new InvalidArgumentError("review snapshot does not belong to this session");
  }
  return parsed;
}

function resolveContainedTarget(workspaceRoot: string, rawRelPath: string): string | null {
  if (
    !rawRelPath ||
    rawRelPath.includes("\0") ||
    isAbsolute(rawRelPath) ||
    rawRelPath.startsWith("\\") ||
    rawRelPath === "."
  ) {
    return null;
  }
  const segments = rawRelPath.split(/[/\\]/).filter((part) => part.length > 0);
  if (
    segments.length === 0 ||
    segments.includes("..") ||
    segments.some((part) => part.toLowerCase() === ".git")
  ) {
    return null;
  }
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(workspaceRoot);
    if (!statSync(canonicalRoot).isDirectory()) return null;
  } catch {
    return null;
  }
  const direct = join(canonicalRoot, rawRelPath);
  if (lstatOrNull(direct)?.isSymbolicLink()) {
    return null;
  }
  const resolved = resolvePathStrictFalse(direct);
  if (!isStrictlyWithinDir(canonicalRoot, resolved)) {
    return null;
  }
  return resolved;
}

function writeSnapshotMeta(snapshotDir: string, meta: Record<string, unknown>): void {
  const tempPath = join(snapshotDir, "meta.json.tmp");
  const metaPath = join(snapshotDir, "meta.json");
  const serialized = JSON.stringify(sortJsonKeys(meta), null, 2);
  writeFileSync(tempPath, serialized, "utf8");
  renameSync(tempPath, metaPath);
}

/** Update stored transcript messages for `sessionId` so `review.state` persists as `rolledBack`. */
export function markReviewRolledBack(
  store: NodeHostStore,
  sessionId: string,
  messageId: string,
): void {
  if (!messageId) return;
  store.withImmediateTransaction(() => {
    const rows = store.queryAll(
      `SELECT tm.turn_id, tm.sequence, tm.message_json
       FROM turn_messages tm
       JOIN turns t ON t.id = tm.turn_id
       WHERE t.session_id = ? AND (tm.message_id = ? OR tm.message_id IS NULL)`,
      sessionId,
      messageId,
    );
    const updateStmt = store.db.prepare(
      "UPDATE turn_messages SET message_json = ?, search_text = ?, message_id = ? WHERE turn_id = ? AND sequence = ?",
    );
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = parseStrictJson(readString(row, "message_json"));
      } catch {
        continue;
      }
      if (!isPlainRecord(parsed) || readOwnField(parsed, "id") !== messageId) continue;
      const toolResult = readOwnField(parsed, "toolResult");
      const details = isPlainRecord(toolResult) ? readOwnField(toolResult, "details") : undefined;
      const review = isPlainRecord(details) ? readOwnField(details, "review") : undefined;
      if (!isPlainRecord(review)) continue;
      Object.defineProperty(review, "state", {
        value: "rolledBack",
        enumerable: true,
        configurable: true,
        writable: true,
      });
      updateStmt.run(
        compactJsonStringify(parsed),
        computeMessageSearchText(parsed),
        messageId,
        readString(row, "turn_id"),
        readNumber(row, "sequence"),
      );
    }
  });
}

/**
 * Implement `review.rollback`: verify snapshot ownership, workspace path containment,
 * and post-edit hash integrity before restoring or removing the recorded workspace change.
 */
export function rollbackReviewChange(
  store: NodeHostStore,
  sessionId: string,
  snapshotId: string,
): ReviewRollbackResult {
  if (!sessionId || !snapshotId) {
    throw new InvalidArgumentError("sessionId and snapshotId are required");
  }
  const sessionRow = readSessionRow(store, sessionId);
  const dataDir = canonicalDataDir(store);
  const snapshotDir = resolveSnapshotDirectory(dataDir, sessionId, snapshotId);
  const meta = readSnapshotMeta(snapshotDir, sessionId);

  const messageId = typeof meta.messageId === "string" ? meta.messageId : "";
  const rawRelPath = typeof meta.path === "string" ? meta.path : "";
  const base = { snapshotId, messageId, path: rawRelPath };

  if (meta.state === "rolledBack") {
    markReviewRolledBack(store, sessionId, messageId);
    return { status: "alreadyRolledBack", ...base };
  }
  if (meta.reversible !== true) {
    return { status: "unavailable", ...base };
  }

  const rawRoot = readString(sessionRow, "project_root");
  const workspaceRoot = rawRoot || join(dataDir, "scratch", sessionId);
  const target = resolveContainedTarget(workspaceRoot, rawRelPath);
  if (!target) {
    return { status: "unavailable", ...base };
  }

  const targetInfo = lstatOrNull(target);
  const currentExists = targetInfo !== null;
  const currentIsFile = Boolean(
    targetInfo && !targetInfo.isSymbolicLink() && targetInfo.isFile(),
  );

  if (meta.afterExists) {
    if (!currentIsFile || !targetInfo || targetInfo.size > MAX_SNAPSHOT_BYTES) {
      return { status: "conflict", ...base };
    }
    const currentHash = sha256Hex(readFileSync(target));
    if (currentHash !== meta.afterHash) {
      return { status: "conflict", ...base };
    }
  } else if (currentExists) {
    return { status: "conflict", ...base };
  }

  if (meta.beforeExists) {
    const beforePath = join(snapshotDir, "before");
    const beforeInfo = lstatOrNull(beforePath);
    if (
      !beforeInfo ||
      beforeInfo.isSymbolicLink() ||
      !beforeInfo.isFile() ||
      beforeInfo.size > MAX_SNAPSHOT_BYTES
    ) {
      return { status: "unavailable", ...base };
    }
    const beforeBytes = readFileSync(beforePath);
    if (typeof meta.beforeHash === "string" && sha256Hex(beforeBytes) !== meta.beforeHash) {
      return { status: "unavailable", ...base };
    }
    mkdirSync(dirname(target), { recursive: true });
    if (!isWithinDir(realpathSync(workspaceRoot), realpathSync(dirname(target)))) {
      return { status: "unavailable", ...base };
    }
    writeFileSync(target, beforeBytes);
  } else if (currentIsFile) {
    unlinkSync(target);
  }

  Object.defineProperty(meta, "state", {
    value: "rolledBack",
    enumerable: true,
    configurable: true,
    writable: true,
  });
  writeSnapshotMeta(snapshotDir, meta);
  markReviewRolledBack(store, sessionId, messageId);
  return { status: "rolledBack", ...base };
}

/** Register `review.rollback` on `HostControlRegistry`. */
export const registerReviewModule: HostControlModule = (registry, context) => {
  registry.registerDesktopMethod("review.rollback", (params) =>
    rollbackReviewChange(
      context.store,
      readStringField(params, "sessionId"),
      readStringField(params, "snapshotId"),
    ),
  );
};
