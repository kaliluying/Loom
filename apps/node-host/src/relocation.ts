import { closeSync, constants, fstatSync, openSync, readFileSync, lstatSync, realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isAbsolute, join, relative, resolve } from "node:path";
import { acquireFileLock, assertSupportedPlatform } from "./locks.js";
import { pythonJsonStringify } from "./json.js";
import { writeFileAtomicNoFollow } from "./path-safety.js";

const PATH_KEYS = new Set([
  "path", "ref", "filePath", "scratchReportPath", "workspacePath",
  "projectPath", "primaryPath", "cwd", "scratchDir", "attachmentsDir", "sourcePath",
]);
const PATH_LIST_KEYS = new Set(["detachedPaths", "openProjectPaths", "paths"]);
const OPAQUE_KEYS = new Set(["text", "content", "summary", "command", "code", "prompt", "markdown", "instructions", "env", "inlinePath"]);
const JSON_PATH_COLUMNS = [
  ["turn_queue", "attachments_json"], ["scheduled_tasks", "config_json"],
  ["project_groups", "detached_paths_json"], ["project_group_settings", "memory_json"],
  ["turn_messages", "message_json"],
] as const;
const PATH_COLUMNS = [
  ["projects", "path"], ["artifacts", "path"], ["sessions", "project_root"],
  ["capability_grants", "project_root"], ["project_groups", "primary_path"],
  ["project_group_roots", "path"], ["project_group_session_roots", "path"],
  ["workspace_snapshots", "path"], ["mcp_servers", "project_path"],
  ["worktrees", "path"], ["worktree_setup_commands", "project_path"],
] as const;
type JsonObject = Record<string, unknown>;
type PathPart = string | number;
type StringToken = { path: PathPart[]; start: number; end: number; value: string };
type BinaryPart = string | { image: number; escapes?: { at: number; raw: string }[] } | { text: number };
type BinaryEnvelope = { version: 1; data: string[]; refs: { path: PathPart[]; image: number }[]; texts: { path: PathPart[]; parts: BinaryPart[] }[] };

function fail(reason: string): never {
  throw new Error(reason);
}
function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function atPath(value: unknown, path: PathPart[]): unknown {
  let current = value;
  for (const part of path) {
    if (Array.isArray(current) && typeof part === "number" && Number.isSafeInteger(part) && part >= 0 && Object.hasOwn(current, part)) current = current[part];
    else if (isObject(current) && typeof part === "string" && Object.hasOwn(current, part)) current = current[part];
    else fail("invalid binary storage path");
  }
  return current;
}
function setAtPath(value: unknown, path: PathPart[], replacement: unknown): void {
  if (!path.length) fail("invalid binary storage path");
  const parent = atPath(value, path.slice(0, -1));
  const key = path[path.length - 1];
  if (Array.isArray(parent) && typeof key === "number" && Number.isSafeInteger(key) && key >= 0 && Object.hasOwn(parent, key)) parent[key] = replacement;
  else if (isObject(parent) && typeof key === "string" && Object.hasOwn(parent, key)) parent[key] = replacement;
  else fail("invalid binary storage path");
}
function jsonStringTokens(text: string): StringToken[] {
  JSON.parse(text);
  const tokens: StringToken[] = [];
  let position = 0;
  const skip = () => { while (/[ \t\r\n]/.test(text[position] ?? "") && position < text.length) position++; };
  const string = (): { start: number; end: number; value: string } => {
    const start = position++;
    while (position < text.length) {
      const character = text[position++];
      if (character === "\\") position++;
      else if (character === '"') break;
    }
    return { start, end: position, value: JSON.parse(text.slice(start, position)) as string };
  };
  const value = (path: PathPart[]): void => {
    skip();
    if (text[position] === '"') { tokens.push({ path, ...string() }); return; }
    if (text[position] === "{") {
      position++; skip();
      if (text[position] === "}") { position++; return; }
      while (position < text.length) {
        const key = string().value; skip();
        if (text[position++] !== ":") fail("invalid binary storage mirror object");
        value([...path, key]); skip();
        if (text[position] === "}") { position++; return; }
        if (text[position++] !== ",") fail("invalid binary storage mirror object");
        skip();
      }
      fail("invalid binary storage mirror object");
    }
    if (text[position] === "[") {
      position++; skip();
      if (text[position] === "]") { position++; return; }
      let index = 0;
      while (position < text.length) {
        value([...path, index++]); skip();
        if (text[position] === "]") { position++; return; }
        if (text[position++] !== ",") fail("invalid binary storage mirror array");
        skip();
      }
      fail("invalid binary storage mirror array");
    }
    const start = position;
    while (position < text.length && !/[\s,\]}]/.test(text[position])) position++;
    if (position === start) fail("invalid binary storage mirror value");
  };
  value([]);
  const last = new Map<string, number>();
  tokens.forEach((token, index) => last.set(JSON.stringify(token.path), index));
  return tokens.filter((token, index) => last.get(JSON.stringify(token.path)) === index);
}
function rewriteJsonText(text: string, before: unknown, after: unknown): string {
  const replacements: { start: number; end: number; value: string }[] = [];
  for (const token of jsonStringTokens(text)) {
    let oldValue: unknown; let newValue: unknown;
    try { oldValue = atPath(before, token.path); newValue = atPath(after, token.path); } catch { continue; }
    if (oldValue === token.value && typeof newValue === "string" && newValue !== oldValue) {
      replacements.push({ ...token, value: JSON.stringify(newValue) });
    }
  }
  for (const replacement of replacements.reverse()) {
    text = text.slice(0, replacement.start) + replacement.value + text.slice(replacement.end);
  }
  if (!equalJson(JSON.parse(text), after)) fail("relocated result mirror diverged from canonical data");
  return text;
}
function equalJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length && left.every((item, index) => equalJson(item, right[index]));
  if (!isObject(left) || !isObject(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && equalJson(left[key], right[key]));
}
function renderImagePart(part: { image: number; escapes?: { at: number; raw: string }[] }, data: string[]): string {
  const image = data[part.image];
  if (typeof image !== "string") fail("invalid binary storage image part");
  let cursor = 0; const output = ['"'];
  for (const escape of part.escapes ?? []) {
    if (!Number.isSafeInteger(escape.at) || escape.at < cursor || escape.at >= image.length || JSON.parse(`"${escape.raw}"`) !== image[escape.at]) fail("invalid binary storage image escape");
    output.push(image.slice(cursor, escape.at), escape.raw); cursor = escape.at + 1;
  }
  output.push(image.slice(cursor), '"');
  return output.join("");
}
function decodeBinary(value: JsonObject): { decoded: JsonObject; texts: string[]; envelope: BinaryEnvelope } {
  const raw = value.binaryStorage;
  if (!isObject(raw) || raw.version !== 1 || !Array.isArray(raw.data) || !raw.data.every((item) => typeof item === "string") || !Array.isArray(raw.refs) || !Array.isArray(raw.texts)) fail("invalid binary storage envelope");
  const envelope = structuredClone(raw) as BinaryEnvelope;
  const decoded = structuredClone(value); delete decoded.binaryStorage;
  for (const ref of envelope.refs) {
    if (!isObject(ref) || !Array.isArray(ref.path) || !Number.isInteger(ref.image) || ref.image < 0 || ref.image >= envelope.data.length) fail("invalid binary storage reference");
    setAtPath(decoded, ref.path, envelope.data[ref.image]);
  }
  const restored: (string | undefined)[] = Array(envelope.texts.length); const visiting = new Set<number>();
  const restore = (index: number): string => {
    if (!Number.isInteger(index) || index < 0 || index >= envelope.texts.length) fail("invalid binary storage text index");
    if (restored[index] !== undefined) return restored[index]!;
    if (visiting.has(index)) fail("binary storage text dependency cycle");
    const entry = envelope.texts[index];
    if (!isObject(entry) || !Array.isArray(entry.parts)) fail("invalid binary storage text");
    visiting.add(index);
    const parts: string[] = []; let hasReference = false;
    for (const part of entry.parts) {
      if (typeof part === "string") parts.push(part);
      else if (isObject(part) && Object.hasOwn(part, "image")) {
        hasReference = true; parts.push(renderImagePart(part as { image: number; escapes?: { at: number; raw: string }[] }, envelope.data));
      } else if (typeof part === "object" && part !== null && "text" in part && Number.isInteger(part.text)) {
        hasReference = true; parts.push(JSON.stringify(restore(part.text as number)));
      } else fail("invalid binary storage text part");
    }
    if (!hasReference) fail("binary storage text has no references");
    visiting.delete(index); const text = parts.join(""); restored[index] = text; return text;
  };
  const texts = envelope.texts.map((_entry, index) => restore(index));
  for (let index = 0; index < envelope.texts.length; index++) {
    const entry = envelope.texts[index];
    if (!Array.isArray(entry.path)) fail("invalid binary storage text path");
    setAtPath(decoded, entry.path, texts[index]);
  }
  for (const entry of envelope.texts) {
    if (!entry.path.length || !["text", "content"].includes(String(entry.path.at(-1)))) fail("invalid binary storage mirror path");
    const path = entry.path; const parent = atPath(decoded, path.slice(0, -1));
    const parsed = JSON.parse(String(atPath(decoded, path)));
    if (!isObject(parent) || !["result", "toolResult"].some((key) => equalJson(parent[key], parsed))) fail("invalid binary storage result mirror");
  }
  return { decoded, texts, envelope };
}
function rewriteBinaryRecord(value: JsonObject, roots: Roots): JsonObject {
  const { decoded, texts: originalTexts, envelope } = decodeBinary(value);
  const relocated = structuredClone(decoded); roots.rewrite(relocated);
  const paths = envelope.texts.map((entry) => entry.path); const texts = [...originalTexts];
  const ordered = paths.map((_path, index) => index).sort((left, right) => paths[right].length - paths[left].length);
  for (const index of ordered) {
    const path = paths[index]; const parsed = JSON.parse(originalTexts[index]);
    const parent = atPath(decoded, path.slice(0, -1));
    if (!isObject(parent)) fail("invalid binary storage result mirror");
    const sibling = ["result", "toolResult"].find((key) => equalJson(parent[key], parsed));
    if (!sibling) fail("invalid binary storage result mirror");
    texts[index] = rewriteJsonText(originalTexts[index], parsed, atPath(relocated, [...path.slice(0, -1), sibling]));
    setAtPath(relocated, path, texts[index]);
  }
  const encoded = structuredClone(value); roots.rewrite(encoded);
  paths.forEach((path, index) => setAtPath(encoded, path, texts[index]));
  for (let index = 0; index < envelope.texts.length; index++) {
    const oldParts = envelope.texts[index].parts; const tokens: string[] = [];
    for (const part of oldParts) {
      if (typeof part === "string") continue;
      tokens.push("image" in part ? renderImagePart(part, envelope.data) : JSON.stringify(texts[part.text]));
    }
    let cursor = 0; let tokenIndex = 0; const nextParts: BinaryPart[] = [];
    for (const part of oldParts) {
      if (typeof part === "string") continue;
      const token = tokens[tokenIndex++]; const position = texts[index].indexOf(token, cursor);
      if (position < 0) fail("relocated binary storage text cannot be encoded");
      nextParts.push(texts[index].slice(cursor, position), structuredClone(part)); cursor = position + token.length;
    }
    nextParts.push(texts[index].slice(cursor)); envelope.texts[index].parts = nextParts;
  }
  for (const path of paths) setAtPath(encoded, path, null);
  encoded.binaryStorage = envelope;
  return encoded;
}

class Roots {
  readonly canonicalSource: string;
  constructor(readonly source: string, readonly destination: string) { this.canonicalSource = realpathSync(source); }
  remap(value: string): string | null {
    if (!isAbsolute(value) || value.split(/[\\/]/).includes("..")) return null;
    for (const root of [this.source, this.canonicalSource]) {
      const suffix = relative(root, value);
      if (suffix === "" || (!suffix.startsWith("..") && !isAbsolute(suffix))) return join(this.destination, suffix);
    }
    return null;
  }
  rewrite(value: unknown): boolean {
    let changed = false;
    if (Array.isArray(value)) { for (const item of value) changed = this.rewrite(item) || changed; return changed; }
    if (!isObject(value)) return false;
    for (const [key, item] of Object.entries(value)) {
      if (PATH_KEYS.has(key) && typeof item === "string") {
        const replacement = this.remap(item); if (replacement !== null) { value[key] = replacement; changed = true; }
      } else if (PATH_LIST_KEYS.has(key) && Array.isArray(item)) {
        for (let index = 0; index < item.length; index++) {
          if (typeof item[index] !== "string") continue;
          const replacement = this.remap(item[index]); if (replacement !== null) { item[index] = replacement; changed = true; }
        }
      } else if (!OPAQUE_KEYS.has(key)) changed = this.rewrite(item) || changed;
    }
    return changed;
  }
  storedRecord(value: unknown): boolean {
    if (!isObject(value) || !Object.hasOwn(value, "binaryStorage")) return this.rewrite(value);
    const next = rewriteBinaryRecord(value, this); const changed = !equalJson(next, value);
    if (changed) { for (const key of Object.keys(value)) delete value[key]; Object.assign(value, next); }
    return changed;
  }
}
function regularFile(path: string): { text: string; mode: number } | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  try {
    const stat = fstatSync(fd); if (!stat.isFile()) fail(`relocation metadata is not a regular file: ${path}`);
    return { text: readFileSync(fd, "utf8"), mode: stat.mode & 0o7777 };
  } finally { closeSync(fd); }
}
function replaceJson(path: string, roots: Roots, record?: (value: unknown) => boolean, sort = false): void {
  const file = regularFile(path); if (!file) return;
  const value: unknown = JSON.parse(file.text);
  if (!(record ?? roots.rewrite.bind(roots))(value)) return;
  writeFileAtomicNoFollow(path, sort ? pythonJsonStringify(value) : JSON.stringify(value), file.mode);
}
function rewriteQueue(value: unknown, roots: Roots): boolean {
  if (!Array.isArray(value)) fail("invalid relocation persistence queue");
  let changed = false; for (const item of value) changed = roots.storedRecord(item) || changed; return changed;
}
function rewriteCapabilityState(path: string, roots: Roots): void {
  const file = regularFile(path); if (!file) return;
  const value: unknown = JSON.parse(file.text);
  if (!isObject(value) || !isObject(value.values)) fail("invalid relocation capability metadata");
  const rewritten = Object.create(null) as JsonObject; let changed = false;
  for (const [key, enabled] of Object.entries(value.values)) {
    let nextKey = key; let identity: unknown;
    try { identity = JSON.parse(key); } catch { identity = null; }
    if (isObject(identity) && typeof identity.project_path === "string") {
      const project = roots.remap(identity.project_path);
      if (project !== null) { identity.project_path = project; nextKey = pythonJsonStringify(identity); changed = true; }
    }
    if (Object.hasOwn(rewritten, nextKey)) fail("relocated capability identity conflicts with an existing identity");
    rewritten[nextKey] = enabled;
  }
  if (changed) { value.values = rewritten; writeFileAtomicNoFollow(path, pythonJsonStringify(value), file.mode); }
}
function rewritePluginRegistry(path: string, roots: Roots): void {
  const file = regularFile(path); if (!file) return;
  const value: unknown = JSON.parse(file.text); let changed = false;
  if (Array.isArray(value)) for (const entry of value) {
    if (!isObject(entry) || !["installed", "marketplace"].includes(String(entry.source)) || typeof entry.path !== "string") continue;
    const replacement = roots.remap(entry.path); if (replacement !== null) { entry.path = replacement; changed = true; }
  }
  if (changed) writeFileAtomicNoFollow(path, JSON.stringify(value), file.mode);
}
function tableColumns(db: DatabaseSync, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((row) => row.name));
}
function rewritePathColumn(db: DatabaseSync, tables: Set<string>, roots: Roots, table: string, column: string): void {
  if (!tables.has(table) || !tableColumns(db, table).has(column)) return;
  const select = db.prepare(`SELECT DISTINCT "${column}" AS value FROM "${table}" WHERE "${column}" IS NOT NULL`);
  const update = db.prepare(`UPDATE "${table}" SET "${column}"=? WHERE "${column}"=?`);
  for (const row of select.all() as { value: unknown }[]) {
    if (typeof row.value !== "string") continue;
    const replacement = roots.remap(row.value); if (replacement !== null) update.run(replacement, row.value);
  }
}
function rewriteJsonColumn(db: DatabaseSync, tables: Set<string>, roots: Roots, table: string, column: string): void {
  if (!tables.has(table) || !tableColumns(db, table).has(column)) return;
  const rows = db.prepare(`SELECT rowid AS id, "${column}" AS value FROM "${table}" WHERE "${column}" IS NOT NULL`).all() as { id: number; value: unknown }[];
  const update = db.prepare(`UPDATE "${table}" SET "${column}"=? WHERE rowid=?`);
  for (const row of rows) {
    let value: unknown;
    try { if (typeof row.value !== "string") throw new Error(); value = JSON.parse(row.value); }
    catch { fail(`invalid relocation JSON in ${table}.${column}`); }
    let changed = roots.rewrite(value);
    if (Array.isArray(value)) for (let index = 0; index < value.length; index++) {
      if (typeof value[index] !== "string") continue;
      const replacement = roots.remap(value[index]); if (replacement !== null) { value[index] = replacement; changed = true; }
    }
    if (changed) update.run(JSON.stringify(value), row.id);
  }
}
export async function relocateStorage(source: string, destination: string): Promise<void> {
  assertSupportedPlatform();
  if (!isAbsolute(source) || !isAbsolute(destination)) fail("relocation roots must be absolute");
  for (const root of [source, destination]) {
    const info = lstatSync(root); if (info.isSymbolicLink() || !info.isDirectory()) fail("relocation roots must be regular directories");
  }
  const canonicalSource = realpathSync(source); const canonicalDestination = realpathSync(destination);
  if (canonicalSource === canonicalDestination || relative(canonicalSource, canonicalDestination).split(/[\\/]/)[0] !== ".." || relative(canonicalDestination, canonicalSource).split(/[\\/]/)[0] !== "..") fail("relocation roots must be disjoint");
  const roots = new Roots(source, destination);
  for (const name of ["session-message-outbox.json", "session-message-outbox.dead-letter.json"]) replaceJson(join(destination, name), roots, (value) => rewriteQueue(value, roots));
  const capabilityDirectory = join(destination, "agent-capabilities");
  try { const info = lstatSync(capabilityDirectory); if (info.isSymbolicLink() || !info.isDirectory()) fail(`relocation metadata is not a regular directory: ${capabilityDirectory}`); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (existsDirectory(capabilityDirectory)) for (const name of ["mcp", "skills", "subagents", "subagent-builtins"]) rewriteCapabilityState(join(capabilityDirectory, `${name}.json`), roots);
  const pluginDirectory = join(destination, "plugins");
  try { const info = lstatSync(pluginDirectory); if (info.isSymbolicLink() || !info.isDirectory()) fail(`relocation metadata is not a regular directory: ${pluginDirectory}`); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (existsDirectory(pluginDirectory)) rewritePluginRegistry(join(pluginDirectory, "registry.json"), roots);
  const database = join(destination, "python-host", "host.sqlite");
  await rewriteDatabaseWithLock(database, roots);
}
function existsDirectory(path: string): boolean {
  try { return lstatSync(path).isDirectory(); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
async function rewriteDatabaseWithLock(path: string, roots: Roots): Promise<void> {
  try { lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  const held = await acquireFileLock(`${resolve(path)}.lock`);
  let db: DatabaseSync | null = null;
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isFile()) fail(`relocation metadata is not a regular file: ${path}`);
    for (const sidecar of [`${path}-wal`, `${path}-shm`]) {
      try { const sidecarInfo = lstatSync(sidecar); if (sidecarInfo.isSymbolicLink() || !sidecarInfo.isFile()) fail(`relocation metadata is not a regular file: ${sidecar}`); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    const connection = new DatabaseSync(path);
    db = connection;
    connection.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    const tables = new Set((connection.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((row) => row.name));
    for (const [table, column] of PATH_COLUMNS) rewritePathColumn(connection, tables, roots, table, column);
    for (const [table, column] of JSON_PATH_COLUMNS) rewriteJsonColumn(connection, tables, roots, table, column);
    if (tables.has("kv") && ["ns", "key", "value_json"].every((column) => tableColumns(connection, "kv").has(column))) {
      const rows = connection.prepare("SELECT ns, key, value_json FROM kv WHERE ns IN ('app','ui','projectGroups','projectMemory','projectInstructions')").all() as { ns: string; key: string; value_json: string }[];
      const update = connection.prepare("UPDATE kv SET key=?, value_json=? WHERE ns=? AND key=?");
      for (const row of rows) {
        let nextKey = row.key;
        if (row.ns === "projectMemory" || row.ns === "projectInstructions") {
          const replacement = roots.remap(row.key); if (replacement !== null) nextKey = resolve(replacement);
        }
        let value: unknown;
        try { value = JSON.parse(row.value_json); } catch { fail(`invalid relocation JSON in kv.${row.ns}`); }
        let changed = false;
        if (row.ns === "app" && row.key === "currentProjectId" && typeof value === "string") {
          const replacement = roots.remap(value); if (replacement !== null) { value = replacement; changed = true; }
        }
        if (["app", "ui", "projectGroups"].includes(row.ns)) changed = roots.rewrite(value) || changed;
        if (changed || nextKey !== row.key) update.run(nextKey, JSON.stringify(value), row.ns, row.key);
      }
    }
    db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
  } catch (error) {
    try { db?.exec("ROLLBACK"); } catch { /* A failed begin or completed transaction has nothing to roll back. */ }
    throw error;
  } finally {
    db?.close(); await held.release();
  }
}
