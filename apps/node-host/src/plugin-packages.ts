import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { copyPluginTree, MAX_PACKAGE_BYTES, MAX_PACKAGE_FILES, PluginStoreError, readPluginFile, safePluginChild } from "./plugin-files.js";

type ZipEntry = {
  path: string;
  type: string;
  compressionMethod: number;
  uncompressedSize: number;
  compressedSize: number;
  externalFileAttributes: number;
  stream(): Readable;
};
type ZipDirectory = { files: ZipEntry[] };
type ZipLibrary = { Open: { buffer(data: Buffer): Promise<ZipDirectory> } };
const require = createRequire(import.meta.url);
const unzipper = require("unzipper") as ZipLibrary;

function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new PluginStoreError("PLUGIN_MARKET_CANCELLED: installation cancelled");
}

async function readEntry(entry: ZipEntry, remaining: number, signal?: AbortSignal): Promise<Buffer> {
  checkCancelled(signal);
  if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0 || entry.uncompressedSize > remaining) {
    throw new PluginStoreError("PLUGIN_INVALID: package exceeds 50MB limit");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  await new Promise<void>((resolve, reject) => {
    const stream = entry.stream();
    const abort = () => stream.destroy(new PluginStoreError("PLUGIN_MARKET_CANCELLED: installation cancelled"));
    signal?.addEventListener("abort", abort, { once: true });
    stream.on("data", (part: Buffer | Uint8Array) => {
      const chunk = Buffer.from(part);
      total += chunk.length;
      if (total > remaining || total > entry.uncompressedSize) {
        stream.destroy(new PluginStoreError("PLUGIN_INVALID: package exceeds 50MB limit"));
        return;
      }
      chunks.push(chunk);
    });
    stream.once("error", (error) => { signal?.removeEventListener("abort", abort); reject(error); });
    stream.once("end", () => { signal?.removeEventListener("abort", abort); resolve(); });
    if (signal?.aborted) abort();
  });
  if (total !== entry.uncompressedSize) throw new PluginStoreError("PLUGIN_INVALID: archive entry size mismatch");
  return Buffer.concat(chunks, total);
}

function extractRoot(content: string): string {
  const manifests: string[] = [];
  const visit = (root: string): void => {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const path = join(root, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && entry.name === "manifest.json") manifests.push(path);
    }
  };
  visit(content);
  if (manifests.length !== 1 || manifests[0] === undefined) throw new PluginStoreError("PLUGIN_INVALID: package must contain one manifest.json");
  return join(manifests[0], "..");
}

export async function stagePluginPackage(source: string, content: string, expectedShasum?: string, signal?: AbortSignal): Promise<string> {
  checkCancelled(signal);
  const stat = lstatSync(source);
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    copyPluginTree(source, content);
    checkCancelled(signal);
    return content;
  }
  const data = readPluginFile(source);
  if (expectedShasum && createHash("sha256").update(data).digest("hex").toLowerCase() !== expectedShasum.toLowerCase()) {
    throw new PluginStoreError("PLUGIN_INTEGRITY: checksum mismatch");
  }
  const archive = await unzipper.Open.buffer(data);
  if (archive.files.length > MAX_PACKAGE_FILES) throw new PluginStoreError("PLUGIN_INVALID: package has too many files");
  mkdirSync(content, { recursive: true, mode: 0o700 });
  let totalSize = 0;
  const names = new Set<string>();
  for (const entry of archive.files) {
    checkCancelled(signal);
    if (entry.compressionMethod !== 0) throw new PluginStoreError("PLUGIN_INVALID: packages must use store-only ZIP entries");
    const name = entry.path.replace(/\\/g, "/");
    if (names.has(name)) throw new PluginStoreError("PLUGIN_INVALID: duplicate package path");
    names.add(name);
    const unixMode = entry.externalFileAttributes >>> 16;
    if ((unixMode & 0o170000) === 0o120000) throw new PluginStoreError("PLUGIN_INVALID: symlinks are not allowed in plugin packages");
    if (entry.type === "Directory" || name.endsWith("/")) {
      if (name.startsWith("/") || name.split("/").includes("..")) throw new PluginStoreError("PLUGIN_INVALID: package path escapes staging directory");
      continue;
    }
    if (name.startsWith("/") || name.split("/").includes("..") || name.includes(":") || name.includes("\0")) {
      throw new PluginStoreError("PLUGIN_INVALID: package path escapes staging directory");
    }
    if (entry.type !== "File") throw new PluginStoreError("PLUGIN_INVALID: unsupported package entry type");
    totalSize += entry.uncompressedSize;
    if (totalSize > MAX_PACKAGE_BYTES) throw new PluginStoreError("PLUGIN_INVALID: package exceeds 50MB limit");
    const target = safePluginChild(content, name, true);
    const file = await readEntry(entry, MAX_PACKAGE_BYTES - (totalSize - entry.uncompressedSize), signal);
    checkCancelled(signal);
    writeFileSync(target, file, { flag: "wx", mode: 0o600 });
  }
  return extractRoot(content);
}
