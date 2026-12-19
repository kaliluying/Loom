import { lstatSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { InvalidArgumentError } from "./errors.js";
import { isPlainRecord } from "./rpc-fields.js";
import { readRegularFileNoFollow, writeFileAtomicNoFollow } from "./path-safety.js";

export type FileSnapshot = Buffer | null;

export function snapshotFile(path: string): FileSnapshot {
  try {
    lstatSync(path);
    const bytes = readRegularFileNoFollow(path, 1024 * 1024);
    if (!bytes) throw new InvalidArgumentError("CAPABILITY_INVALID: capability state is not a safe regular file");
    return bytes;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

export function restoreFile(path: string, snapshot: FileSnapshot, safePath: string): void {
  if (snapshot === null) {
    try { rmSync(path, { force: true }); } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    return;
  }
  writeFileAtomicNoFollow(safePath, snapshot);
}

export function rollbackOrThrow(error: unknown, rollbackErrors: unknown[], message: string): never {
  if (rollbackErrors.length) throw new AggregateError([error, ...rollbackErrors], message);
  throw error;
}

export function readCapabilityState(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readRegularFileNoFollow(path, 1024 * 1024)?.toString("utf8") ?? "");
    return isPlainRecord(parsed) && isPlainRecord(parsed.values) ? parsed.values : {};
  } catch {
    return {};
  }
}

export function readCapabilityScopes(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readRegularFileNoFollow(path, 1024 * 1024)?.toString("utf8") ?? "");
    return isPlainRecord(parsed) && isPlainRecord(parsed.scopes) ? parsed.scopes : {};
  } catch {
    return {};
  }
}

export function writeCapabilityScope(path: string, key: string, scope: unknown): void {
  let parsed: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(readRegularFileNoFollow(path, 1024 * 1024)?.toString("utf8") ?? "");
    if (isPlainRecord(value)) parsed = value;
  } catch {
    // Replace malformed state while preserving the validated new scope.
  }
  const scopes = isPlainRecord(parsed.scopes) ? { ...parsed.scopes, [key]: scope } : { [key]: scope };
  writeFileAtomicNoFollow(path, JSON.stringify({ ...parsed, scopes }));
}

export function disabledBuiltins(path: string, kind: string): string[] {
  return Object.entries(readCapabilityState(path)).flatMap(([rawKey, enabled]) => {
    if (enabled !== false) return [];
    try {
      const key: unknown = JSON.parse(rawKey);
      return isPlainRecord(key) && key.kind === kind && key.level === "global" && typeof key.id === "string" ? [key.id] : [];
    } catch {
      return [];
    }
  }).sort();
}
