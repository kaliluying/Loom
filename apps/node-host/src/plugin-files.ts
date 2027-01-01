import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, writeFileSync } from "node:fs";
import {
  isAbsolute,
  join,
  relative,
  resolve,
  win32,
} from "node:path";
import { InvalidArgumentError } from "./errors.js";
import { ensureParentDirsWithinRoot } from "./path-safety.js";

export const MAX_PACKAGE_BYTES = 50 * 1024 * 1024;
export const MAX_PACKAGE_FILES = 2000;

export class PluginStoreError extends InvalidArgumentError {
  constructor(message: string) {
    super(message);
    this.name = "PluginStoreError";
  }
}

export function pluginDirectoryName(id: string): string {
  const name = id.replace(/[^a-zA-Z0-9._-]/gu, "_");
  if (!name || name === "." || name === ".." || name.length > 240) {
    throw new PluginStoreError("PLUGIN_INVALID: unsafe plugin id");
  }
  return name;
}

export function safePluginChild(root: string, name: string, createParents = false): string {
  const canonicalRoot = realpathSync(root);
  const normalized = name.replace(/\\/g, "/");
  if (!normalized.trim() || normalized.includes("\0") || normalized.includes(":")
      || isAbsolute(normalized) || win32.isAbsolute(normalized) || normalized.split("/").includes("..")) {
    throw new PluginStoreError("PLUGIN_INVALID: path escapes plugin root");
  }
  const target = resolve(canonicalRoot, normalized);
  const rel = relative(canonicalRoot, target);
  if (!rel || rel.startsWith("../") || isAbsolute(rel) || !ensureParentDirsWithinRoot(canonicalRoot, target, createParents)) {
    throw new PluginStoreError("PLUGIN_INVALID: symlinks are not allowed or path escapes plugin root");
  }
  return target;
}

export function ensurePluginDirectory(root: string, name: string): string {
  const target = safePluginChild(root, name, true);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  if (!lstatSync(target).isDirectory()) throw new PluginStoreError("PLUGIN_INVALID: plugin directory is not a directory");
  return target;
}

export function readPluginFile(path: string, limit = MAX_PACKAGE_BYTES): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > limit) throw new PluginStoreError("PLUGIN_INVALID: package exceeds size limit or is not a regular file");
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit - total + 1));
      const count = readSync(fd, chunk);
      if (!count) break;
      total += count;
      if (total > limit) throw new PluginStoreError("PLUGIN_INVALID: package exceeds size limit");
      chunks.push(chunk.subarray(0, count));
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

export function copyPluginTree(source: string, target: string): void {
  let entries = 0;
  let bytes = 0;
  const visit = (from: string, to: string): void => {
    if (!lstatSync(from).isDirectory() || lstatSync(from).isSymbolicLink()) {
      throw new PluginStoreError("PLUGIN_INVALID: symlinks are not allowed in plugin packages");
    }
    mkdirSync(to, { mode: 0o700 });
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      if (entry.isFile() && ++entries > MAX_PACKAGE_FILES) throw new PluginStoreError("PLUGIN_INVALID: package exceeds file limit");
      const input = safePluginChild(source, relative(source, join(from, entry.name)));
      const output = join(to, entry.name);
      if (entry.isDirectory()) {
        visit(input, output);
      } else if (entry.isFile()) {
        const data = readPluginFile(input, MAX_PACKAGE_BYTES - bytes);
        bytes += data.length;
        writeFileSync(output, data, { flag: "wx", mode: 0o600 });
      } else {
        throw new PluginStoreError("PLUGIN_INVALID: symlinks are not allowed or package entry is not a regular file");
      }
    }
  };
  if (target === source || relative(source, target).split(/[\\/]/)[0] !== "..") {
    throw new PluginStoreError("PLUGIN_INVALID: staging directory is inside package source");
  }
  visit(source, target);
}
