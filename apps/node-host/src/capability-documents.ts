import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { InvalidArgumentError } from "./errors.js";
import { canonicalJsonStringify } from "./json.js";
import { isActiveInProject, resolveScope, type ActivationScope } from "@loom/shared";
import { expandTilde } from "./migrations.js";
import {
  disabledBuiltins as disabledBuiltinsFile,
  readCapabilityScopes,
  readCapabilityState as readCapabilityStateFile,
  restoreFile as restoreFileSnapshot,
  rollbackOrThrow,
  snapshotFile,
  writeCapabilityScope,
} from "./capability-state.js";
import { ensureParentDirsWithinRoot, isWithinDir, readRegularFileNoFollow, writeFileAtomicNoFollow } from "./path-safety.js";
import { isPlainRecord, readOwnField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";

export const MAX_SKILL_BYTES = 128 * 1024;
export const MAX_SUBAGENT_BYTES = 32 * 1024;
const MAX_NAME_CHARS = 120;
const MAX_DESCRIPTION_CHARS = 400;
const CAPABILITY_TOOLS = ["Read", "Glob", "Grep", "RepoMap", "SymbolSearch", "BrowserPreview", "Bash", "Edit", "Write"];
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "omit"]);

type SkillRecord = {
  id: string;
  name: string;
  level: string;
  projectPath: string | null;
  description: string | null;
  enabled: boolean;
  scope: { mode: string; projects: string[] };
  source: string;
  path: string;
  sizeBytes: number;
  createdAt: string;
  updatedAt: string;
};

export function globalAgentsRoot(): string {
  const configured = process.env.LOOM_AGENTS_DIR?.trim();
  return resolve(expandTilde(configured || join(homedir(), ".agents")));
}
function capabilityRoot(level: string, projectPath: string, leaf: string): string {
  if (level === "global") return join(globalAgentsRoot(), leaf);
  if (level !== "project" || !projectPath.trim()) {
    throw new InvalidArgumentError("CAPABILITY_INVALID: projectPath is required for project capabilities");
  }
  const projectRoot = resolve(expandTilde(projectPath.trim()));
  const canonicalProjectRoot = canonicalPath(projectPath.trim());
  try {
    if (!lstatSync(canonicalProjectRoot).isDirectory()) throw new InvalidArgumentError("CAPABILITY_INVALID: projectPath must be a directory");
  } catch (error) {
    if (error instanceof InvalidArgumentError) throw error;
    throw new InvalidArgumentError("CAPABILITY_INVALID: projectPath must be an existing directory");
  }
  const root = join(projectRoot, ".agents", leaf);
  for (const directory of [join(canonicalProjectRoot, ".agents"), join(canonicalProjectRoot, ".agents", leaf)]) {
    try {
      const info = lstatSync(directory);
      if (info.isSymbolicLink() || !info.isDirectory() || !isWithinDir(canonicalProjectRoot, realpathSync(directory))) {
        throw new InvalidArgumentError("CAPABILITY_INVALID: project capability directory escapes its project root");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
  }
  return root;
}
function canonicalPath(path: string): string {
  let cursor = resolve(expandTilde(path));
  const missing: string[] = [];
  while (true) {
    try {
      const canonical = realpathSync(cursor);
      return resolve(canonical, ...missing.reverse());
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      missing.push(basename(cursor));
      cursor = dirname(cursor);
    }
  }
}

export function stringField(value: unknown, field: string, fallback = ""): string {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string") throw new InvalidArgumentError(`${field} must be a string`);
  return value;
}

function clip(value: string, limit: number): string {
  return value.trim().slice(0, limit);
}

export function slug(value: string, limit = 64): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, (match, offset: number) => offset ? "-" : "").replace(/-+$/, "").slice(0, limit).replace(/-+$/, "");
}

function plainPayload(params: unknown, key: string): Record<string, unknown> {
  const nested = readOwnField(params, key);
  const payload = nested === undefined ? params : nested;
  if (!isPlainRecord(payload)) throw new InvalidArgumentError(`${key} must be an object`);
  return payload;
}

function ensureSafeDirectory(directory: string): string {
  const target = resolve(expandTilde(directory));
  let cursor = target;
  const missing: string[] = [];
  while (true) {
    try {
      const info = lstatSync(cursor);
      if (info.isSymbolicLink() && missing.length > 0) throw new InvalidArgumentError("capability directory contains a symbolic link");
      if (!info.isDirectory()) throw new InvalidArgumentError("capability root must be a directory");
      cursor = realpathSync(cursor);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      missing.push(basename(cursor));
      cursor = dirname(cursor);
    }
  }
  for (const part of missing.reverse()) {
    cursor = join(cursor, part);
    mkdirSync(cursor, { mode: 0o700 });
  }
  return realpathSync(target);
}

export function safeTarget(root: string, target: string, createParents: boolean): string {
  const canonicalRoot = ensureSafeDirectory(root);
  const lexicalRoot = resolve(root);
  const lexicalTarget = resolve(target);
  if (!isWithinDir(lexicalRoot, lexicalTarget) || lexicalTarget === lexicalRoot) {
    throw new InvalidArgumentError("capability path escapes its scope or contains a symbolic link");
  }
  const resolvedTarget = resolve(canonicalRoot, relative(lexicalRoot, lexicalTarget));
  if (!isWithinDir(canonicalRoot, resolvedTarget) || !ensureParentDirsWithinRoot(canonicalRoot, resolvedTarget, createParents)) {
    throw new InvalidArgumentError("capability path escapes its scope or contains a symbolic link");
  }
  return resolvedTarget;
}

function skillDocument(name: string, description: string, body: string): string {
  return `---\nname: ${name.replace(/\r?\n/g, " ")}\n${description ? `description: ${description.replace(/\r?\n/g, " ")}\n` : ""}---\n\n${body.trim()}\n`;
}

function parseCapabilityList(value: unknown, field: string): string[] {
  if (value === undefined || value === null || value === "") return [];
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.toLowerCase() === "inherit") return ["inherit"];
    const contents = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
    return contents.split(",").map((item) => item.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new InvalidArgumentError(`${field} must be a string or string array`);
  }
  return value as string[];
}

export function parseDocument(raw: string): { front: Map<string, string>; body: string } {
  const text = raw.replace(/^\uFEFF/, "");
  const lines = text.split(/(?<=\n)/);
  if (!lines.length || lines[0].trim() !== "---") return { front: new Map(), body: text };
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (end < 0) return { front: new Map(), body: text };
  const front = new Map<string, string>();
  for (const line of lines.slice(1, end)) {
    if (!line || /^\s/.test(line) || !line.includes(":")) continue;
    const separator = line.indexOf(":");
    front.set(line.slice(0, separator).trim().toLowerCase(), line.slice(separator + 1).trim());
  }
  return { front, body: lines.slice(end + 1).join("") };
}

function capabilityId(name: string, path: string): string {
  const value = slug(name);
  if (value) return value;
  const fallback = slug(basename(path).toLowerCase() === "skill.md" ? basename(dirname(path)) : basename(path, extname(path)));
  if (fallback && fallback !== "skill") return fallback;
  return `skill-${createHash("sha256").update(name).digest("hex").slice(0, 12)}`;
}

function isoTimestamp(path: string): string {
  const timestampMicros = (lstatSync(path, { bigint: true }).mtimeNs + 500n) / 1_000n;
  const seconds = timestampMicros / 1_000_000n;
  const micros = timestampMicros % 1_000_000n;
  const base = new Date(Number(seconds) * 1_000).toISOString().slice(0, 19);
  return `${base}${micros ? `.${micros.toString().padStart(6, "0")}` : ""}+00:00`;
}

function capabilityEnabled(kind: string, level: string, id: string, projectPath: string | null): boolean {
  const values = readCapabilityState(kind);
  const key = (owner: string | null) => canonicalJsonStringify({ id, kind, level, project_path: owner });
  if (level === "global" && projectPath && typeof values[key(projectPath)] === "boolean") {
    return values[key(projectPath)] === true;
  }
  return values[key(level === "global" ? null : projectPath)] !== false;
}

function capabilityScope(kind: string, level: string, id: string, projectPath: string | null): ActivationScope {
  const key = canonicalJsonStringify({ id, kind, level, project_path: projectPath });
  const scope = readCapabilityScopes(capabilityStatePath(kind))[key];
  return resolveScope(isPlainRecord(scope) ? scope as ActivationScope : undefined);
}

export function setCapabilityScope(kind: string, level: string, id: string, scope: ActivationScope, projectPath: string | null): void {
  const key = canonicalJsonStringify({ id, kind, level, project_path: projectPath });
  const statePath = capabilityStatePath(kind);
  writeCapabilityScope(safeTarget(dirname(statePath), statePath, true), key, resolveScope(scope));
}

export function validatedScope(value: unknown): ActivationScope {
  if (!isPlainRecord(value) || (value.mode !== "global" && value.mode !== "projects") || !Array.isArray(value.projects) || value.projects.some((project) => typeof project !== "string")) {
    throw new InvalidArgumentError("CAPABILITY_INVALID: invalid scope");
  }
  return resolveScope(value as ActivationScope);
}

function capabilityStatePath(kind: string): string {
  return join(dirname(globalAgentsRoot()), "agent-capabilities", `${kind}.json`);
}

function readCapabilityState(kind: string): Record<string, unknown> {
  return readCapabilityStateFile(capabilityStatePath(kind));
}

export function disabledBuiltins(kind: string): string[] {
  return disabledBuiltinsFile(capabilityStatePath(kind), kind);
}

function restoreFile(path: string, snapshot: Buffer | null): void {
  restoreFileSnapshot(path, snapshot, snapshot === null ? path : safeTarget(dirname(path), path, true));
}

function listSkillFiles(root: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(root).sort();
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(root, entry);
    let info;
    try {
      info = lstatSync(path);
    } catch {
      continue;
    }
    if (info.isSymbolicLink()) continue;
    if (info.isFile() && entry.endsWith(".md")) files.push(path);
    if (!info.isDirectory()) continue;
    const nested = join(path, "SKILL.md");
    try {
      const nestedInfo = lstatSync(nested);
      if (nestedInfo.isFile() && !nestedInfo.isSymbolicLink()) files.push(nested);
    } catch {
      // Missing or unreadable nested skill documents are omitted like other unreadable entries.
    }
  }
  return files.sort();
}

export function listSkills(level: string, projectPath: string): SkillRecord[] {
  const root = capabilityRoot(level, projectPath, "skills");
  const owner = level === "project" ? resolve(expandTilde(projectPath.trim())) : null;
  const records: SkillRecord[] = [];
  for (const path of listSkillFiles(root)) {
    const bytes = readRegularFileNoFollow(path, MAX_SKILL_BYTES);
    if (!bytes) continue;
    const raw = bytes.toString("utf8");
    const { front, body } = parseDocument(raw);
    if (!body.trim()) continue;
    const directorySkill = basename(path).toLowerCase() === "skill.md";
    const name = (front.get("name") || (directorySkill ? basename(dirname(path)) : basename(path, ".md"))).trim().slice(0, MAX_NAME_CHARS);
    if (!name) continue;
    const id = capabilityId(directorySkill ? basename(dirname(path)) : basename(path, ".md"), path);
    const updatedAt = isoTimestamp(path);
    records.push({
      id, name, level, projectPath: owner,
      description: front.get("description")?.trim().slice(0, MAX_DESCRIPTION_CHARS) || null,
      enabled: capabilityEnabled("skills", level, id, level === "global" && projectPath ? resolve(expandTilde(projectPath.trim())) : owner),
      scope: capabilityScope("skills", level, id, level === "global" ? null : owner),
      source: "imported", path, sizeBytes: bytes.length, createdAt: updatedAt, updatedAt,
    });
  }
  return records.sort((a, b) => {
    const leftName = a.name.toLowerCase();
    const rightName = b.name.toLowerCase();
    return (leftName < rightName ? -1 : leftName > rightName ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
}

export function findSkill(id: string, level: string | undefined, projectPath: string): SkillRecord | null {
  const levels = level ? [level] : projectPath ? ["project", "global"] : ["global"];
  for (const selected of levels) {
    const record = listSkills(selected, projectPath).find((item) => item.id === id);
    if (record) return record;
  }
  return null;
}

function parseList(value: string | undefined): string[] {
  if (!value) return [];
  const trimmed = value.trim();
  if (trimmed.toLowerCase() === "inherit") return ["inherit"];
  const contents = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  return contents.split(",").map((item) => item.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
}

export function listAgents(): Record<string, unknown>[] {
  const root = join(globalAgentsRoot(), "subagents");
  let entries: string[];
  try {
    entries = readdirSync(root).filter((entry) => entry.endsWith(".md")).sort();
  } catch {
    return [];
  }
  const records: Record<string, unknown>[] = [];
  for (const entry of entries) {
    const path = join(root, entry);
    const bytes = readRegularFileNoFollow(path, MAX_SUBAGENT_BYTES);
    if (!bytes) continue;
    const raw = bytes.toString("utf8");
    const { front, body } = parseDocument(raw);
    if (!body.trim()) continue;
    const id = slug(front.get("name") || basename(path, ".md"), 40);
    const description = front.get("description")?.trim().slice(0, MAX_DESCRIPTION_CHARS) ?? "";
    const declaredTools = parseList(front.get("tools"));
    const tools = [...new Set((declaredTools.length ? declaredTools : ["Read", "Glob", "Grep"]).map((tool) => tool.toLowerCase() === "inherit" ? "inherit" : CAPABILITY_TOOLS.find((known) => known.toLowerCase() === tool.toLowerCase()) ?? "").filter(Boolean))];
    if (!id || !description || !tools.length) continue;
    const updatedAt = isoTimestamp(path);
    records.push({
      id, name: id, level: "global", description,
      enabled: capabilityEnabled("subagents", "global", id, null),
      scope: capabilityScope("subagents", "global", id, null), tools,
      model: front.get("model") || null, fallbackModels: parseList(front.get("fallbackmodels")),
      thinkingLevel: front.get("thinkinglevel")?.toLowerCase() || null,
      maxTokens: /^\d+$/.test(front.get("maxtokens") || "") && Number(front.get("maxtokens")) > 0 ? Number(front.get("maxtokens")) : null,
      path, sizeBytes: bytes.length, createdAt: updatedAt, updatedAt,
    });
  }
  return records.sort((a, b) => String(a.name) < String(b.name) ? -1 : String(a.name) > String(b.name) ? 1 : 0);
}

export function setCapabilityEnabled(kind: string, level: string, id: string, enabled: boolean, projectPath: string | null): void {
  const statePath = capabilityStatePath(kind);
  const values = readCapabilityState(kind);
  const key = canonicalJsonStringify({ id, kind, level, project_path: projectPath });
  if (enabled) delete values[key];
  else values[key] = false;
  const stateRoot = dirname(statePath);
  const safePath = safeTarget(stateRoot, statePath, true);
  const orderedValues = Object.fromEntries(Object.entries(values).sort(([left], [right]) => left.localeCompare(right)));
  writeFileAtomicNoFollow(safePath, JSON.stringify({ values: orderedValues }));
}

function renameCapabilityState(kind: string, level: string, oldId: string, newId: string, enabled: boolean | undefined, projectPath: string | null): void {
  const statePath = capabilityStatePath(kind);
  const values = readCapabilityState(kind);
  for (const key of Object.keys(values)) {
    try {
      const parsed: unknown = JSON.parse(key);
      if (isPlainRecord(parsed) && parsed.kind === kind && parsed.level === level && parsed.id === oldId) {
        const next = { ...parsed, id: newId };
        values[canonicalJsonStringify(next)] = values[key];
        delete values[key];
      }
    } catch {
      // Ignore unrelated malformed keys; the state file remains forward-compatible.
    }
  }
  if (enabled !== undefined) {
    const owner = level === "project" ? projectPath : null;
    const key = canonicalJsonStringify({ id: newId, kind, level, project_path: owner });
    if (enabled) delete values[key];
    else values[key] = false;
  }
  const stateRoot = dirname(statePath);
  const safePath = safeTarget(stateRoot, statePath, true);
  writeFileAtomicNoFollow(safePath, JSON.stringify({ values: Object.fromEntries(Object.entries(values).sort(([left], [right]) => left.localeCompare(right))) }));
}

function moveCapabilityState(kind: string, oldLevel: string, oldId: string, newLevel: string, newId: string, enabled: boolean, projectPath: string | null): void {
  const statePath = capabilityStatePath(kind);
  const values = readCapabilityState(kind);
  for (const key of Object.keys(values)) {
    try {
      const parsed: unknown = JSON.parse(key);
      if (isPlainRecord(parsed) && parsed.kind === kind && parsed.level === oldLevel && parsed.id === oldId) delete values[key];
    } catch {
      // Ignore unrelated malformed keys.
    }
  }
  const destinationKey = canonicalJsonStringify({
    id: newId,
    kind,
    level: newLevel,
    project_path: newLevel === "project" ? projectPath : null,
  });
  if (enabled) delete values[destinationKey];
  else values[destinationKey] = false;
  const stateRoot = dirname(statePath);
  const safePath = safeTarget(stateRoot, statePath, true);
  writeFileAtomicNoFollow(safePath, JSON.stringify({ values: Object.fromEntries(Object.entries(values).sort(([left], [right]) => left.localeCompare(right))) }));
}

export function setBuiltinEnabled(kind: string, id: string, enabled: boolean): { id: string; enabled: boolean } {
  const identifier = id.trim();
  if (!identifier) throw new InvalidArgumentError(`${kind === "skill-builtins" ? "SKILL" : "SUBAGENT"}_INVALID: invalid builtin id`);
  setCapabilityEnabled(kind, "global", identifier, enabled, null);
  return { id: identifier, enabled };
}

function copyCapabilityTree(source: string, destination: string, budget = { entries: 0, bytes: 0 }, depth = 0): void {
  if (++budget.entries > 4096 || depth > 32) throw new InvalidArgumentError("SKILL_INVALID: import contains too many entries or levels");
  const info = lstatSync(source);
  if (info.isSymbolicLink()) throw new InvalidArgumentError("CAPABILITY_INVALID: import source contains a symbolic link");
  if (info.isDirectory()) {
    mkdirSync(destination, { mode: 0o700 });
    for (const entry of readdirSync(source).sort()) copyCapabilityTree(join(source, entry), join(destination, entry), budget, depth + 1);
    return;
  }
  if (!info.isFile()) throw new InvalidArgumentError("CAPABILITY_INVALID: import source must contain regular files");
  const bytes = readRegularFileNoFollow(source, 16 * 1024 * 1024);
  if (!bytes) throw new InvalidArgumentError("SKILL_INVALID: import file is not a safe regular file or exceeds size limit");
  budget.bytes += bytes.length;
  if (budget.bytes > 50 * 1024 * 1024) throw new InvalidArgumentError("SKILL_INVALID: import exceeds size limit");
  writeFileAtomicNoFollow(destination, bytes);
}

export function importSkill(params: unknown): { skill: SkillRecord | null } {
  const payload = plainPayload(params, "skill");
  if (payload.enabled !== undefined && typeof payload.enabled !== "boolean") throw new InvalidArgumentError("skill.enabled must be a boolean");
  const mode = stringField(payload.mode, "skill.mode", "copy");
  if (mode !== "copy") throw new InvalidArgumentError("SKILL_INVALID: import mode must be copy; symbolic links are not supported");
  const sourcePath = stringField(readOwnField(params, "path"), "path").trim();
  if (!sourcePath) throw new InvalidArgumentError("SKILL_INVALID: import source does not exist");
  let source: string;
  source = resolve(expandTilde(sourcePath));
  try {
    if (lstatSync(source).isSymbolicLink()) throw new InvalidArgumentError("SKILL_INVALID: import source must not be a symbolic link");
    source = realpathSync(source);
  } catch (error) {
    if (error instanceof InvalidArgumentError) throw error;
    throw new InvalidArgumentError("SKILL_INVALID: import source does not exist");
  }
  const sourceInfo = lstatSync(source);
  if (!sourceInfo.isFile() && !sourceInfo.isDirectory()) throw new InvalidArgumentError("SKILL_INVALID: import source must be a file or directory");
  const sourceFile = sourceInfo.isDirectory() ? join(source, "SKILL.md") : source;
  const raw = readRegularFileNoFollow(sourceFile, MAX_SKILL_BYTES)?.toString("utf8");
  if (raw === undefined) throw new InvalidArgumentError("SKILL_INVALID: import source document is not readable");
  const { front, body } = parseDocument(raw);
  if (!body.trim()) throw new InvalidArgumentError("SKILL_INVALID: document is empty");
  const name = clip(front.get("name") || (sourceInfo.isDirectory() ? basename(source) : basename(source, extname(source))), MAX_NAME_CHARS);
  const id = stringField(payload.id, "skill.id", capabilityId(name, sourceFile)).trim();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) throw new InvalidArgumentError("SKILL_INVALID: invalid id");
  if (id !== capabilityId(name, sourceFile)) throw new InvalidArgumentError("SKILL_INVALID: id must match the imported document name");
  const level = stringField(payload.level, "skill.level", "global") || "global";
  const projectPath = stringField(payload.projectPath, "skill.projectPath");
  const root = capabilityRoot(level, projectPath, "skills");
  const target = sourceInfo.isDirectory() ? join(root, id) : join(root, `${id}.md`);
  const safePath = safeTarget(root, target, true);
  if (sourceInfo.isDirectory() && isWithinDir(source, safePath)) throw new InvalidArgumentError("SKILL_INVALID: destination is inside import source");
  if (lstatOrMissing(safePath)) throw new InvalidArgumentError("SKILL_INVALID: destination already exists");
  const statePath = capabilityStatePath("skills");
  const stateSnapshot = snapshotFile(statePath);
  try {
    if (sourceInfo.isDirectory()) copyCapabilityTree(source, safePath);
    else writeFileAtomicNoFollow(safePath, raw);
  } catch (error) {
    if (lstatOrMissing(safePath)) rmSync(safePath, { recursive: true });
    try { restoreFile(statePath, stateSnapshot); } catch (rollbackError) { return rollbackOrThrow(error, [rollbackError], "Skill import failed and rollback was incomplete"); }
    throw error;
  }
  if (payload.enabled === false) {
    try { setCapabilityEnabled("skills", level, id, false, level === "project" ? projectPath : projectPath || null); }
    catch (error) {
      const rollbackErrors: unknown[] = [];
      try { rmSync(safePath, { recursive: true, force: true }); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
      try { restoreFile(statePath, stateSnapshot); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
      return rollbackOrThrow(error, rollbackErrors, "Skill import failed and rollback was incomplete");
    }
  }
  const skill = findSkill(id, level, projectPath);
  if (!skill) {
    const rollbackErrors: unknown[] = [];
    try { rmSync(safePath, { recursive: true, force: true }); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
    try { restoreFile(statePath, stateSnapshot); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
    return rollbackOrThrow(new InvalidArgumentError("SKILL_INVALID: imported skill was not found"), rollbackErrors, "Skill import failed and rollback was incomplete");
  }
  return { skill };
}

export function removeSkill(params: unknown): { ok: boolean } {
  const id = stringField(readOwnField(params, "id"), "skill.id");
  const levelValue = readOwnField(params, "level");
  const projectPath = stringField(readOwnField(params, "projectPath"), "skill.projectPath");
  const record = findSkill(id, typeof levelValue === "string" ? levelValue : undefined, projectPath);
  if (!record) return { ok: false };
  const root = capabilityRoot(record.level, record.projectPath ?? "", "skills");
  const safePath = safeTarget(root, record.path, false);
  if (basename(safePath).toLowerCase() === "skill.md" && basename(dirname(safePath)) !== "skills") {
    rmSync(dirname(safePath), { recursive: true, force: false });
  } else unlinkSync(safePath);
  return { ok: true };
}

export function transferSkill(params: unknown): { skill: SkillRecord | null } {
  const id = stringField(readOwnField(params, "id"), "skill.id");
  const from = readOwnField(params, "from");
  const to = readOwnField(params, "to");
  if (!isPlainRecord(from) || !isPlainRecord(to)) throw new InvalidArgumentError("skill transfer scopes must be objects");
  const sourceLevel = stringField(from.level, "from.level");
  const sourceProject = stringField(from.projectPath, "from.projectPath");
  const record = findSkill(id, sourceLevel || undefined, sourceProject);
  if (!record) throw new InvalidArgumentError("SKILL_INVALID: unknown skill");
  const level = stringField(to.level, "to.level", "global") || "global";
  const projectPath = stringField(to.projectPath, "to.projectPath");
  const sameProject = sourceLevel === level && (sourceLevel !== "project" || canonicalPath(sourceProject) === canonicalPath(projectPath));
  if (sameProject) return { skill: record };
  const sourceRoot = capabilityRoot(record.level, record.projectPath ?? "", "skills");
  const targetRoot = capabilityRoot(level, projectPath, "skills");
  const documentPath = safeTarget(sourceRoot, record.path, false);
  const sourcePath = basename(documentPath).toLowerCase() === "skill.md" && dirname(documentPath) !== realpathSync(sourceRoot) ? dirname(documentPath) : documentPath;
  const directorySkill = sourcePath !== documentPath;
  let name = record.name;
  let targetId = id;
  let suffix = 1;
  while (listSkills(level, projectPath).some((item) => item.id === targetId || item.name.toLowerCase() === name.toLowerCase())) {
    suffix += 1;
    name = `${record.name} (${suffix})`;
    targetId = slug(name);
  }
  const targetLeaf = directorySkill ? targetId : `${targetId}.md`;
  const target = safeTarget(targetRoot, join(targetRoot, targetLeaf), true);
  if (lstatOrMissing(target)) throw new InvalidArgumentError("SKILL_INVALID: destination already exists");
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const destinationDocument = directorySkill ? join(target, "SKILL.md") : target;
  const oldBytes = readRegularFileNoFollow(documentPath, MAX_SKILL_BYTES);
  if (!oldBytes) throw new InvalidArgumentError("SKILL_INVALID: source document is not readable");
  let renamedDocument: string | null = null;
  if (name !== record.name) {
    const original = readRegularFileNoFollow(documentPath, MAX_SKILL_BYTES)?.toString("utf8");
    if (original === undefined) throw new InvalidArgumentError("SKILL_INVALID: source document is not readable");
    const { front } = parseDocument(original);
    const firstEnd = original.indexOf("\n");
    if (!original.startsWith("---\n") || firstEnd < 0) throw new InvalidArgumentError("SKILL_INVALID: source document has invalid front matter");
    const endMatch = /^---\s*$/m.exec(original.slice(firstEnd + 1));
    if (!endMatch || endMatch.index === undefined) throw new InvalidArgumentError("SKILL_INVALID: source document has invalid front matter");
    const end = firstEnd + 1 + endMatch.index;
    const frontMatter = original.slice(0, end);
    const updatedFront = front.has("name")
      ? frontMatter.replace(/^name\s*:.+$/mi, `name: ${name}`)
      : frontMatter.replace(/\n$/, `\nname: ${name}\n`);
    renamedDocument = updatedFront + original.slice(end);
  }
  const statePath = capabilityStatePath("skills");
  const stateSnapshot = snapshotFile(statePath);
  let copiedAcrossDevices = false;
  let moved = false;
  try {
    try { renameSync(sourcePath, target); moved = true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      try { copyCapabilityTree(sourcePath, target); }
      catch (copyError) {
        if (lstatOrMissing(target)) rmSync(target, { recursive: true });
        throw copyError;
      }
      copiedAcrossDevices = true;
    }
    if (renamedDocument !== null) {
      writeFileAtomicNoFollow(destinationDocument, renamedDocument);
    }
    moveCapabilityState("skills", record.level, id, level, targetId, record.enabled, projectPath);
    const skill = findSkill(targetId, level, projectPath);
    if (!skill) throw new InvalidArgumentError("SKILL_INVALID: transferred skill was not found");
    if (copiedAcrossDevices) rmSync(sourcePath, { recursive: true });
    return { skill };
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    try {
      if (copiedAcrossDevices) {
        if (lstatOrMissing(target)) rmSync(target, { recursive: true, force: true });
      } else if (moved && lstatOrMissing(target)) {
        renameSync(target, sourcePath);
        writeFileAtomicNoFollow(documentPath, oldBytes);
      }
    } catch (rollbackError) { rollbackErrors.push(rollbackError); }
    try { restoreFile(statePath, stateSnapshot); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
    return rollbackOrThrow(error, rollbackErrors, "Skill transfer failed and rollback was incomplete");
  }
}

export function createOrUpdateSkill(method: string, params: unknown): { skill: SkillRecord | null } {
  const payload = plainPayload(params, "skill");
  const level = stringField(payload.level, "skill.level", "global") || "global";
  const projectPath = stringField(payload.projectPath, "skill.projectPath");
  const name = clip(stringField(payload.name, "skill.name"), MAX_NAME_CHARS);
  if (method === "skills.create" && !name) throw new InvalidArgumentError("SKILL_INVALID: name is required");
  const requestId = stringField(readOwnField(params, "id") ?? payload.id, "skill.id");
  const id = (requestId || slug(name)).trim();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) throw new InvalidArgumentError("SKILL_INVALID: invalid id");
  const existing = method === "skills.update"
    ? findSkill(id, typeof payload.level === "string" ? payload.level : undefined, projectPath)
    : null;
  if (method === "skills.update" && !existing) return { skill: null };
  const effectiveLevel = existing?.level ?? level;
  const effectiveProjectPath = existing?.projectPath ?? projectPath;
  const root = capabilityRoot(effectiveLevel, effectiveProjectPath, "skills");
  const description = clip(stringField(payload.description, "skill.description"), MAX_DESCRIPTION_CHARS);
  if (payload.enabled !== undefined && typeof payload.enabled !== "boolean") throw new InvalidArgumentError("skill.enabled must be a boolean");
  const shape = stringField(payload.shape, "skill.shape");
  if (shape && shape !== "dir" && shape !== "directory") throw new InvalidArgumentError("SKILL_INVALID: invalid shape");
  const body = method === "skills.update" && payload.body === undefined
    ? readRegularFileNoFollow(existing!.path, MAX_SKILL_BYTES)?.toString("utf8") ?? ""
    : stringField(payload.body, "skill.body", method === "skills.create" ? "Describe the steps the agent should follow when this skill applies." : "");
  const effectiveBody = method === "skills.update" && payload.body === undefined ? parseDocument(body).body : body;
  if (!effectiveBody.trim()) throw new InvalidArgumentError("SKILL_INVALID: document is empty");
  const effectiveName = method === "skills.update" && !name ? existing!.name : name;
  const effectiveDescription = method === "skills.update" && payload.description == null ? existing!.description ?? "" : description;
  const document = skillDocument(effectiveName, effectiveDescription, effectiveBody);
  if (Buffer.byteLength(document, "utf8") > MAX_SKILL_BYTES) throw new InvalidArgumentError("SKILL_INVALID: document exceeds size limit");
  const target = method === "skills.update" ? existing!.path : shape === "dir" || shape === "directory"
    ? join(root, id, "SKILL.md") : join(root, `${id}.md`);
  if (method === "skills.create") {
    if (listSkills(level, projectPath).some((item) => item.id === id || item.name.toLowerCase() === name.toLowerCase())) {
      throw new InvalidArgumentError("SKILL_INVALID: a skill with this name already exists at this level");
    }
    const targetPath = safeTarget(root, target, true);
    if (lstatOrMissing(targetPath)) throw new InvalidArgumentError("SKILL_INVALID: destination already exists");
    const statePath = capabilityStatePath("skills");
    const stateSnapshot = snapshotFile(statePath);
    let written = false;
    try {
      writeFileAtomicNoFollow(targetPath, document);
      written = true;
      if (typeof payload.enabled === "boolean") {
        const owner = effectiveLevel === "project" ? effectiveProjectPath : projectPath || null;
        setCapabilityEnabled("skills", effectiveLevel, id, payload.enabled, owner);
      }
      if (Object.hasOwn(payload, "scope")) setCapabilityScope("skills", effectiveLevel, id, validatedScope(payload.scope), effectiveLevel === "project" ? effectiveProjectPath : null);
      const skill = findSkill(id, effectiveLevel, effectiveProjectPath);
      if (!skill) throw new InvalidArgumentError("SKILL_INVALID: created skill was not found");
      return { skill };
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      if (written) { try { rmSync(targetPath, { recursive: true, force: true }); } catch (rollbackError) { rollbackErrors.push(rollbackError); } }
      try { restoreFile(statePath, stateSnapshot); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
      return rollbackOrThrow(error, rollbackErrors, "Skill create failed and rollback was incomplete");
    }
  }

  const sourceRoot = capabilityRoot(existing!.level, existing!.projectPath ?? "", "skills");
  const sourceDocument = safeTarget(sourceRoot, existing!.path, false);
  if (listSkills(effectiveLevel, effectiveProjectPath).some((item) => item.id !== existing!.id && item.name.toLowerCase() === effectiveName.toLowerCase())) {
      throw new InvalidArgumentError("SKILL_INVALID: a skill with this name already exists at this level");
  }
  const statePath = capabilityStatePath("skills");
  const stateSnapshot = snapshotFile(statePath);
  const oldBytes = readRegularFileNoFollow(sourceDocument, MAX_SKILL_BYTES);
  if (!oldBytes) throw new InvalidArgumentError("SKILL_INVALID: existing skill is not a safe regular file");
  try {
    writeFileAtomicNoFollow(sourceDocument, document);
    if (typeof payload.enabled === "boolean") {
      setCapabilityEnabled("skills", effectiveLevel, existing!.id, payload.enabled, effectiveLevel === "project" ? effectiveProjectPath : null);
    }
    if (Object.hasOwn(payload, "scope")) setCapabilityScope("skills", effectiveLevel, existing!.id, validatedScope(payload.scope), effectiveLevel === "project" ? effectiveProjectPath : null);
    const skill = findSkill(existing!.id, effectiveLevel, effectiveProjectPath);
    if (!skill) throw new InvalidArgumentError("SKILL_INVALID: updated skill was not found");
    return { skill };
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    try {
      writeFileAtomicNoFollow(sourceDocument, oldBytes);
    } catch (rollbackError) { rollbackErrors.push(rollbackError); }
    try { restoreFile(statePath, stateSnapshot); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
    return rollbackOrThrow(error, rollbackErrors, "Skill update failed and rollback was incomplete");
  }
}

function lstatOrMissing(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function createOrUpdateAgent(method: string, params: unknown): { subagent: Record<string, unknown> | null } {
  const payload = plainPayload(params, "subagent");
  const lookupId = slug(stringField(readOwnField(params, "id") ?? payload.id ?? payload.name, "subagent.name"), 40);
  if (!lookupId) throw new InvalidArgumentError("SUBAGENT_INVALID: name and description are required");
  const current = listAgents().find((item) => item.id === lookupId) ?? null;
  if (method === "agents.create" && current) throw new InvalidArgumentError("SUBAGENT_INVALID: a subagent with this name already exists");
  if (method === "agents.update" && !current) return { subagent: null };
  const nextName = clip(stringField(payload.name, "subagent.name", String(current?.name ?? lookupId)), MAX_NAME_CHARS);
  const id = slug(nextName, 40);
  if (!id) throw new InvalidArgumentError("SUBAGENT_INVALID: name and description are required");
  if (method === "agents.update" && id !== lookupId && listAgents().some((item) => item.id === id)) {
    throw new InvalidArgumentError("SUBAGENT_INVALID: a subagent with this name already exists");
  }
  const description = clip(stringField(payload.description, "subagent.description", String(current?.description ?? "")), MAX_DESCRIPTION_CHARS);
  if (payload.enabled !== undefined && typeof payload.enabled !== "boolean") throw new InvalidArgumentError("subagent.enabled must be a boolean");
  if (!description) throw new InvalidArgumentError("SUBAGENT_INVALID: name and description are required");
  const toolsValue = payload.tools === undefined ? current?.tools : payload.tools;
  const selectedTools = toolsValue === undefined || toolsValue === null || (Array.isArray(toolsValue) && toolsValue.length === 0)
    ? ["Read", "Glob", "Grep"]
    : parseCapabilityList(toolsValue, "subagent.tools");
  const tools = [...new Set(selectedTools
    .map((tool) => tool.toLowerCase() === "inherit" ? "inherit" : CAPABILITY_TOOLS.find((known) => known.toLowerCase() === tool.toLowerCase()) ?? "")
    .filter(Boolean))];
  if (!tools.length) throw new InvalidArgumentError("SUBAGENT_INVALID: grant at least one known tool");
  const body = stringField(payload.body, "subagent.body", current ? readRegularFileNoFollow(String(current.path), MAX_SUBAGENT_BYTES)?.toString("utf8") ?? "" : "Do the work the task names and report only what the parent needs.");
  const effectiveBody = current && payload.body === undefined ? parseDocument(body).body : body;
  const toolText = tools.length === 1 && tools[0] === "inherit" ? "inherit" : "[" + tools.join(", ") + "]";
  const front = [`name: ${id}`, `description: ${description.replace(/\r?\n/g, " ")}`, `tools: ${toolText}`];
  const modelValue = payload.model === undefined ? current?.model : payload.model;
  const model = modelValue === undefined || modelValue === null || modelValue === "" ? "" : stringField(modelValue, "subagent.model");
  if (model) front.push(`model: ${model.replace(/\r?\n/g, " ")}`);
  const fallbackValue = payload.fallbackModels === undefined ? current?.fallbackModels : payload.fallbackModels;
  const fallbackModels = parseCapabilityList(fallbackValue, "subagent.fallbackModels");
  if (fallbackModels.length) front.push("fallbackModels: [" + fallbackModels.map((item) => item.replace(/\r?\n/g, " " )).join(", ") + "]");
  const thinkingValue = payload.thinkingLevel === undefined ? current?.thinkingLevel : payload.thinkingLevel;
  if (thinkingValue !== undefined && thinkingValue !== null && thinkingValue !== "") {
    const thinkingLevel = stringField(thinkingValue, "subagent.thinkingLevel").toLowerCase();
    if (!THINKING_LEVELS.has(thinkingLevel)) throw new InvalidArgumentError("SUBAGENT_INVALID: invalid thinking level");
    front.push(`thinkingLevel: ${thinkingLevel}`);
  }
  const maxTokensValue = payload.maxTokens === undefined ? current?.maxTokens : payload.maxTokens;
  if (maxTokensValue !== undefined && maxTokensValue !== null && maxTokensValue !== "" && maxTokensValue !== 0) {
    const maxTokens = typeof maxTokensValue === "number" ? maxTokensValue : typeof maxTokensValue === "string" && /^\d+$/.test(maxTokensValue) ? Number(maxTokensValue) : NaN;
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) throw new InvalidArgumentError("SUBAGENT_INVALID: maxTokens must be a positive integer");
    front.push(`maxTokens: ${Math.min(maxTokens, 200000)}`);
  }
  const document = `---\n${front.join("\n")}\n---\n\n${effectiveBody.trim()}\n`;
  if (Buffer.byteLength(document, "utf8") > MAX_SUBAGENT_BYTES) throw new InvalidArgumentError("SUBAGENT_INVALID: document exceeds size limit");
  const root = join(globalAgentsRoot(), "subagents");
  const target = join(root, `${id}.md`);
  const targetPath = safeTarget(root, target, true);
  if ((!current || id !== lookupId) && lstatOrMissing(targetPath)) throw new InvalidArgumentError("SUBAGENT_INVALID: a subagent with this name already exists");
  const oldPath = current ? safeTarget(root, String(current.path), false) : null;
  const oldBytes = oldPath ? readRegularFileNoFollow(oldPath, MAX_SUBAGENT_BYTES) : null;
  if (current && !oldBytes) throw new InvalidArgumentError("SUBAGENT_INVALID: existing subagent is not a safe regular file");
  const statePath = capabilityStatePath("subagents");
  const stateSnapshot = snapshotFile(statePath);
  let written = false;
  try {
    writeFileAtomicNoFollow(targetPath, document);
    written = true;
    if (current && oldPath && oldPath !== targetPath) {
      if (typeof payload.enabled === "boolean") {
        renameCapabilityState("subagents", "global", lookupId, id, payload.enabled, null);
      } else {
        renameCapabilityState("subagents", "global", lookupId, id, undefined, null);
      }
      unlinkSync(oldPath);
    } else if (typeof payload.enabled === "boolean") {
      setCapabilityEnabled("subagents", "global", id, payload.enabled, null);
    }
    if (Object.hasOwn(payload, "scope")) setCapabilityScope("subagents", "global", id, validatedScope(payload.scope), null);
    const subagent = listAgents().find((item) => item.id === id) ?? null;
    if (!subagent) throw new InvalidArgumentError("SUBAGENT_INVALID: saved subagent was not found");
    return { subagent };
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    try {
      if (written) rmSync(targetPath, { force: true });
      if (current && oldPath && oldBytes) writeFileAtomicNoFollow(oldPath, oldBytes);
    } catch (rollbackError) { rollbackErrors.push(rollbackError); }
    try { restoreFile(statePath, stateSnapshot); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
    return rollbackOrThrow(error, rollbackErrors, "Subagent mutation failed and rollback was incomplete");
  }
}
