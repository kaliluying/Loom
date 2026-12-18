import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, link, lstat, open, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { CancelledError, InvalidArgumentError, NotFoundError, PermissionDeniedError } from "./errors.js";
import { assertPrivateNonSymlinkDirectory } from "./locks.js";
import type { NodeHostStore } from "./store.js";

export const MAX_ARTIFACT_BYTES = 1_048_576;
export const MAX_ARTIFACT_CHUNK_BYTES = 65_536;
const ARTIFACT_ID = /^artifact_[0-9a-f]{32}$/;

export type ArtifactMetadata = {
  id: string;
  sessionId: string;
  size: number;
  sha256: string;
  mediaType: string;
};

function artifactsDirectory(store: NodeHostStore): string {
  return join(dirname(store.dbPath), basename(store.dbPath) + ".artifacts");
}

function assertActive(signal: AbortSignal): void {
  if (signal.aborted) throw new CancelledError("Artifact operation cancelled");
}

async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

function mediaTypeFor(data: Buffer, requested: string): string {
  if (requested) {
    if (requested.length > 256 || /[\r\n\0]/.test(requested)) {
      throw new InvalidArgumentError("invalid Artifact media type");
    }
    return requested;
  }
  if (data.includes(0)) return "application/octet-stream";
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(data);
    return "text/plain; charset=utf-8";
  } catch {
    return "application/octet-stream";
  }
}

/** Write an immutable bounded artifact; callers publish its metadata in their SQLite transaction. */
export async function publishArtifact(
  store: NodeHostStore,
  sessionId: string,
  toolCallId: string,
  data: Buffer,
  mediaType: string,
  signal: AbortSignal,
): Promise<ArtifactMetadata & { path: string }> {
  if (data.length > MAX_ARTIFACT_BYTES) {
    throw new InvalidArgumentError("Artifact exceeds the Read byte limit");
  }
  assertActive(signal);
  const directory = artifactsDirectory(store);
  assertPrivateNonSymlinkDirectory(directory);
  const artifactId = "artifact_" + randomUUID().replaceAll("-", "");
  const temporaryPath = join(directory, ".partial-" + randomUUID().replaceAll("-", ""));
  const destination = join(directory, artifactId);
  let published = false;
  try {
    const output = await open(
      temporaryPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      for (let offset = 0; offset < data.length; offset += MAX_ARTIFACT_CHUNK_BYTES) {
        assertActive(signal);
        const end = Math.min(data.length, offset + MAX_ARTIFACT_CHUNK_BYTES);
        let written = 0;
        while (written < end - offset) {
          const result = await output.write(data, offset + written, end - offset - written, null);
          if (result.bytesWritten <= 0) throw new Error("Artifact write made no progress");
          written += result.bytesWritten;
        }
        await setImmediate();
      }
      assertActive(signal);
      await output.sync();
    } finally {
      await output.close();
    }
    assertActive(signal);
    await link(temporaryPath, destination);
    published = true;
    await chmod(destination, 0o400);
    const info = await lstat(destination);
    if (!info.isFile() || info.isSymbolicLink()) throw new InvalidArgumentError("Artifact is not a regular file");
    const directoryHandle = await open(directory, constants.O_RDONLY);
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
    await unlinkIfPresent(temporaryPath);
    return {
      id: artifactId,
      sessionId,
      size: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
      mediaType: mediaTypeFor(data, mediaType),
      path: destination,
    };
  } catch (error) {
    if (published) await unlinkIfPresent(destination);
    await unlinkIfPresent(temporaryPath);
    throw error;
  }
}

/** Remove a published file when its enclosing SQLite commit did not succeed. */
export async function discardArtifact(path: string): Promise<void> {
  await unlinkIfPresent(path);
}

export async function readArtifactRange(
  store: NodeHostStore,
  sessionId: string,
  artifactId: string,
  offset: number,
  length: number,
  signal: AbortSignal,
): Promise<{ artifact: ArtifactMetadata; offset: number; data: Buffer; eof: boolean }> {
  if (!ARTIFACT_ID.test(artifactId) || !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(length) || length < 1 || length > MAX_ARTIFACT_CHUNK_BYTES) {
    throw new InvalidArgumentError("invalid Artifact identity or range");
  }
  assertActive(signal);
  const row = store.queryOne(
    "SELECT id, session_id, principal, size, sha256, media_type FROM artifacts WHERE id = ? AND session_id = ? AND principal = ?",
    artifactId,
    sessionId,
    "electron-main",
  );
  if (!row) throw new PermissionDeniedError("Artifact unavailable to this Session");
  const size = Number(row.size);
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_ARTIFACT_BYTES || offset > size) {
    throw new InvalidArgumentError("Artifact metadata is invalid");
  }

  const directory = artifactsDirectory(store);
  assertPrivateNonSymlinkDirectory(directory);
  const path = join(directory, artifactId);
  let input;
  try {
    input = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new NotFoundError("Artifact not found");
    }
    throw error;
  }
  try {
    const info = await input.stat();
    if (!info.isFile() || info.size !== size) throw new InvalidArgumentError("Artifact content is corrupted");
    const digest = createHash("sha256");
    const selected = Buffer.alloc(Math.min(length, Math.max(0, size - offset)));
    const chunk = Buffer.allocUnsafe(MAX_ARTIFACT_CHUNK_BYTES);
    let position = 0;
    while (position < size) {
      assertActive(signal);
      const result = await input.read(chunk, 0, Math.min(chunk.length, size - position), position);
      if (result.bytesRead <= 0) throw new InvalidArgumentError("Artifact content is corrupted");
      const bytes = chunk.subarray(0, result.bytesRead);
      digest.update(bytes);
      const start = Math.max(offset - position, 0);
      const end = Math.min(offset + length - position, result.bytesRead);
      if (end > start) bytes.copy(selected, position + start - offset, start, end);
      position += result.bytesRead;
      await setImmediate();
    }
    if (digest.digest("hex") !== String(row.sha256)) {
      throw new InvalidArgumentError("Artifact content is corrupted");
    }
    assertActive(signal);
    return {
      artifact: {
        id: artifactId,
        sessionId,
        size,
        sha256: String(row.sha256),
        mediaType: String(row.media_type),
      },
      offset,
      data: selected,
      eof: offset + selected.length >= size,
    };
  } finally {
    await input.close();
  }
}

export async function recordArtifact(
  store: NodeHostStore,
  sessionId: string,
  toolCallId: string,
  data: Buffer,
  mediaType: string,
  signal: AbortSignal,
): Promise<ArtifactMetadata> {
  if (!toolCallId || toolCallId.length > 256) {
    throw new InvalidArgumentError("toolCallId must contain 1 to 256 characters");
  }
  store.withImmediateTransaction(() => {
    if (!store.queryOne("SELECT id FROM sessions WHERE id = ? AND status != 'soft_deleted'", sessionId)) {
      throw new NotFoundError("session not found");
    }
  });
  const artifact = await publishArtifact(store, sessionId, toolCallId, data, mediaType, signal);
  try {
    assertActive(signal);
    store.withImmediateTransaction(() => {
      store.db.prepare(
        "INSERT INTO artifacts(id, session_id, principal, tool_call_id, size, sha256, media_type) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(artifact.id, sessionId, "electron-main", toolCallId, artifact.size, artifact.sha256, artifact.mediaType);
    });
    const { path: _path, ...metadata } = artifact;
    return metadata;
  } catch (error) {
    await discardArtifact(artifact.path);
    throw error;
  }
}
