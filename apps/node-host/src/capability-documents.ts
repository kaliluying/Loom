import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { InvalidArgumentError } from "./errors.js";
import { canonicalJsonStringify } from "./json.js";
import { ensureParentDirsWithinRoot, isWithinDir, readRegularFileNoFollow, writeFileAtomicNoFollow } from "./path-safety.js";
import { isPlainRecord, readOwnField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { expandTilde } from "./migrations.js";

const MAX_SKILL_BYTES = 128 * 1024;
const MAX_SUBAGENT_BYTES = 32 * 1024;
const MAX_NAME_CHARS = 120;
const MAX_DESCRIPTION_CHARS = 400;
const CAPABILITY_TOOLS = ["Read", "Glob", "Grep", "BrowserPreview", "Bash", "Edit", "Write"];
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

function globalAgentsRoot(): string {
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
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      missing.push(basename(cursor));
      cursor = dirname(cursor);
    }
  }
}

function stringField(value: unknown, field: string, fallback = ""): string {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string") throw new InvalidArgumentError(`${field} must be a string`);
  return value;
}

function clip(value: string, limit: number): string {
  return value.trim().slice(0, limit);
}

function slug(value: string, limit = 64): string {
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

function safeTarget(root: string, target: string, createParents: boolean): string {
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

function writeDocument(root: string, target: string, document: string): void {
  const safePath = safeTarget(root, target, true);
  writeFileAtomicNoFollow(safePath, document);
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

function parseDocument(raw: string): { front: Map<string, string>; body: string } {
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
  const statePath = join(dirname(globalAgentsRoot()), "agent-capabilities", `${kind}.json`);
  let values: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readRegularFileNoFollow(statePath, 1024 * 1024)?.toString("utf8") ?? "");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rawValues = (parsed as { values?: unknown }).values;
      if (rawValues && typeof rawValues === "object" && !Array.isArray(rawValues)) values = rawValues as Record<string, unknown>;
    }
  } catch {
    return true;
  }
  const key = (owner: string | null) => canonicalJsonStringify({ id, kind, level, project_path: owner });
  if (level === "global" && projectPath && typeof values[key(projectPath)] === "boolean") {
    return values[key(projectPath)] === true;
  }
  return values[key(level === "global" ? null : projectPath)] !== false;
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

function listSkills(level: string, projectPath: string): SkillRecord[] {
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
    const id = capabilityId(name, path);
    const updatedAt = isoTimestamp(path);
    records.push({
      id, name, level, projectPath: owner,
      description: front.get("description")?.trim().slice(0, MAX_DESCRIPTION_CHARS) || null,
      enabled: capabilityEnabled("skills", level, id, level === "global" && projectPath ? resolve(expandTilde(projectPath.trim())) : owner),
      scope: level === "global" ? { mode: "global", projects: [] } : { mode: "projects", projects: owner ? [owner] : [] },
      source: "imported", path, sizeBytes: bytes.length, createdAt: updatedAt, updatedAt,
    });
  }
  return records.sort((a, b) => {
    const leftName = a.name.toLowerCase();
    const rightName = b.name.toLowerCase();
    return (leftName < rightName ? -1 : leftName > rightName ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
}

function findSkill(id: string, level: string | undefined, projectPath: string): SkillRecord | null {
  const levels = level ? [level] : projectPath ? ["project", "global"] : ["global"];
  for (const selected of levels) {
    const record = listSkills(selected, selected === "project" ? projectPath : "").find((item) => item.id === id);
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

function listAgents(): Record<string, unknown>[] {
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
      scope: { mode: "global", projects: [] }, tools,
      model: front.get("model") || null, fallbackModels: parseList(front.get("fallbackmodels")),
      thinkingLevel: front.get("thinkinglevel")?.toLowerCase() || null,
      maxTokens: /^\d+$/.test(front.get("maxtokens") || "") && Number(front.get("maxtokens")) > 0 ? Number(front.get("maxtokens")) : null,
      path, sizeBytes: bytes.length, createdAt: updatedAt, updatedAt,
    });
  }
  return records.sort((a, b) => String(a.name) < String(b.name) ? -1 : String(a.name) > String(b.name) ? 1 : 0);
}

function setCapabilityEnabled(kind: string, level: string, id: string, enabled: boolean, projectPath: string | null): void {
  const statePath = join(dirname(globalAgentsRoot()), "agent-capabilities", `${kind}.json`);
  let values: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readRegularFileNoFollow(statePath, 1024 * 1024)?.toString("utf8") ?? "");
    if (isPlainRecord(parsed) && isPlainRecord(parsed.values)) values = parsed.values;
  } catch {
    values = {};
  }
  const key = canonicalJsonStringify({ id, kind, level, project_path: projectPath });
  if (enabled) delete values[key];
  else values[key] = false;
  const stateRoot = dirname(statePath);
  const safePath = safeTarget(stateRoot, statePath, true);
  const orderedValues = Object.fromEntries(Object.entries(values).sort(([left], [right]) => left.localeCompare(right)));
  writeFileAtomicNoFollow(safePath, JSON.stringify({ values: orderedValues }));
}

function createOrUpdateSkill(method: string, params: unknown): { skill: SkillRecord | null } {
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
    writeFileAtomicNoFollow(targetPath, document);
  } else {
    writeDocument(root, target, document);
  }
  if (typeof payload.enabled === "boolean") {
    const owner = effectiveLevel === "project" ? effectiveProjectPath : method === "skills.create" ? projectPath || null : null;
    setCapabilityEnabled("skills", effectiveLevel, method === "skills.update" ? existing!.id : id, payload.enabled, owner);
  }
  return { skill: findSkill(method === "skills.update" ? existing!.id : id, effectiveLevel, effectiveProjectPath) };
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

function createOrUpdateAgent(method: string, params: unknown): { subagent: Record<string, unknown> | null } {
  const payload = plainPayload(params, "subagent");
  const rawId = stringField(readOwnField(params, "id") ?? payload.id ?? payload.name, "subagent.name");
  const id = slug(rawId, 40);
  if (!id) throw new InvalidArgumentError("SUBAGENT_INVALID: name and description are required");
  const current = listAgents().find((item) => item.id === id) ?? null;
  if (method === "agents.create" && current) throw new InvalidArgumentError("SUBAGENT_INVALID: a subagent with this name already exists");
  if (method === "agents.update" && !current) return { subagent: null };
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
  if (!current && lstatOrMissing(targetPath)) throw new InvalidArgumentError("SUBAGENT_INVALID: a subagent with this name already exists");
  writeFileAtomicNoFollow(targetPath, document);
  if (current) {
    const oldPath = safeTarget(root, String(current.path), false);
    if (oldPath !== targetPath) {
      const oldBytes = readRegularFileNoFollow(oldPath, MAX_SUBAGENT_BYTES);
      if (!oldBytes) throw new InvalidArgumentError("SUBAGENT_INVALID: existing subagent is not a safe regular file");
      unlinkSync(oldPath);
    }
  }
  if (typeof payload.enabled === "boolean") setCapabilityEnabled("subagents", "global", id, payload.enabled, null);
  return { subagent: listAgents().find((item) => item.id === id) ?? null };
}

export const registerCapabilityDocumentsModule: HostControlModule = (registry) => {
  registry.registerDesktopMethod("skills.list", (params) => ({
    skills: listSkills(String(readOwnField(params, "level") || "global"), String(readOwnField(params, "projectPath") || "")),
  }));
  registry.registerDesktopMethod("skills.read", (params) => {
    const requestedLevel = readOwnField(params, "level");
    const record = findSkill(String(readOwnField(params, "id") || ""), typeof requestedLevel === "string" ? requestedLevel : undefined, String(readOwnField(params, "projectPath") || ""));
    const body = record ? readRegularFileNoFollow(record.path, MAX_SKILL_BYTES)?.toString("utf8") : null;
    return { skill: record, body: body === null || body === undefined ? null : parseDocument(body).body };
  });
  registry.registerDesktopMethod("agents.list", () => ({ subagents: listAgents() }));
  registry.registerDesktopMethod("skills.create", (params) => createOrUpdateSkill("skills.create", params));
  registry.registerDesktopMethod("skills.update", (params) => createOrUpdateSkill("skills.update", params));
  registry.registerDesktopMethod("agents.create", (params) => createOrUpdateAgent("agents.create", params));
  registry.registerDesktopMethod("agents.update", (params) => createOrUpdateAgent("agents.update", params));
};
