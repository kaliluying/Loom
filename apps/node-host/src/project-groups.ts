import { lstatSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { FailedPreconditionError, InvalidArgumentError, NotFoundError } from "./errors.js";
import { compactJsonStringify, parseStrictJson, pythonJsonStringify } from "./json.js";
import { resolvePathStrictFalse } from "./migrations.js";
import type { HostControlModule } from "./rpc-registry.js";
import { readNumber, readString, type DbRow, type NodeHostStore } from "./store.js";

const MAX_PROJECT_GROUP_NAME_CHARS = 80;
const MAX_PROJECT_GROUP_INSTRUCTIONS_BYTES = 32 * 1024;
const MAX_PROJECT_MEMORY_BYTES = 32 * 1024;
const MAX_PROJECT_GROUP_SESSION_ROOTS_BYTES = 8 * 1024 * 1024;
const ARTIFACT_ID_PATTERN = /^artifact_[0-9a-f]{32}$/;

const SESSION_DELETE_SQL = [
  "DELETE FROM artifacts WHERE session_id = ?", "DELETE FROM tasks WHERE session_id = ?",
  "DELETE FROM turn_messages WHERE turn_id IN (SELECT id FROM turns WHERE session_id = ?)",
  "DELETE FROM turn_usage WHERE turn_id IN (SELECT id FROM turns WHERE session_id = ?)",
  "DELETE FROM turn_notifications WHERE turn_id IN (SELECT id FROM turns WHERE session_id = ?)",
  "DELETE FROM session_compactions WHERE session_id = ?", "DELETE FROM turns WHERE session_id = ?",
  "DELETE FROM capability_grants WHERE session_id = ?", "DELETE FROM idempotency WHERE session_id = ?",
  "DELETE FROM kv WHERE ns = 'session_inflight' AND key = ?", "DELETE FROM sessions WHERE id = ?",
] as const;

export type ProtoProjectGroupRoot = { path: string; name: string; position: number };
export type ProtoProjectGroup = {
  id: string; name: string; primaryPath: string; roots: ProtoProjectGroupRoot[];
  createdAtMs: number; updatedAtMs: number; pinned: boolean; lastOpenedAtMs: number;
  legacy: boolean; detachedPaths: string[];
};

export type ProjectMemoryEntry = { id: string; title: string; content: string };
export type ProjectMemoryRecord = { content: string; entries: ProjectMemoryEntry[]; updatedAt: number };
export type ProjectGroupContextRecord = {
  groupId: string;
  roots: ProtoProjectGroupRoot[];
  instructions: string;
  memory: ProjectMemoryRecord;
};
export type RemoveProjectsResult = { removed: boolean; sessionsRemoved: number };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readStringField(obj: unknown, key: string, fallback = ""): string {
  return isPlainRecord(obj) && typeof obj[key] === "string" ? obj[key] : fallback;
}

function readStringArrayField(obj: unknown, key: string): string[] {
  if (!isPlainRecord(obj) || !Array.isArray(obj[key])) return [];
  return obj[key].filter((item): item is string => typeof item === "string");
}

function validateGroupName(rawName: string): string {
  const name = rawName.trim();
  if (!name || Array.from(name).length > MAX_PROJECT_GROUP_NAME_CHARS) {
    throw new InvalidArgumentError("project group name is invalid");
  }
  return name;
}

function storedProjectPath(raw: string): string {
  if (!raw || raw.includes("\0")) throw new InvalidArgumentError("project group root must be a non-empty path");
  try {
    return resolvePathStrictFalse(raw);
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
}

function projectDisplayName(targetPath: string): string {
  return basename(targetPath) || targetPath;
}

function isDirectory(targetPath: string): boolean {
  try {
    return statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function defaultMemoryRecord(): ProjectMemoryRecord {
  return { content: "", entries: [], updatedAt: 0 };
}

function parseDetachedPaths(rawJson: string): string[] {
  const parsed = parseStrictJson(rawJson);
  if (!Array.isArray(parsed) || !parsed.every((item): item is string => typeof item === "string")) {
    throw new InvalidArgumentError("project group detached roots are invalid");
  }
  return [...parsed];
}

function isMemoryEntry(value: unknown): value is ProjectMemoryEntry {
  return isPlainRecord(value) && typeof value.id === "string" && typeof value.title === "string" && typeof value.content === "string";
}

function parseStoredMemory(rawJson: string): ProjectMemoryRecord {
  const parsed = parseStrictJson(rawJson);
  if (!isPlainRecord(parsed)) throw new InvalidArgumentError("project memory is invalid");
  const content = typeof parsed.content === "string" ? parsed.content : "";
  const updatedAt = typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0;
  const entries = Array.isArray(parsed.entries)
    ? parsed.entries.filter(isMemoryEntry).map((e) => ({ id: e.id, title: e.title, content: e.content }))
    : [];
  return { content, entries, updatedAt };
}

function normalizeMemoryEntries(entries: unknown): { entries: ProjectMemoryEntry[]; content: string } {
  if (!Array.isArray(entries)) throw new InvalidArgumentError("project memory entries must be an array");
  const normalized: ProjectMemoryEntry[] = [];
  for (const entry of entries) {
    if (!isMemoryEntry(entry)) throw new InvalidArgumentError("project memory entries are invalid");
    normalized.push({ id: entry.id, title: entry.title, content: entry.content });
  }
  const content = normalized.map((entry) => `## ${entry.title}\n\n${entry.content}`).join("\n\n");
  if (Buffer.byteLength(content, "utf8") > MAX_PROJECT_MEMORY_BYTES) {
    throw new InvalidArgumentError(`project memory exceeds ${MAX_PROJECT_MEMORY_BYTES} bytes`);
  }
  return { entries: normalized, content };
}

function ensureProjectGroupSettings(store: NodeHostStore, groupId: string): void {
  store.db
    .prepare("INSERT OR IGNORE INTO project_group_settings(group_id, memory_json, instructions, updated_at_ms) VALUES (?, ?, '', 0)")
    .run(groupId, pythonJsonStringify(defaultMemoryRecord()));
}

function readGroupRow(store: NodeHostStore, groupId: string): DbRow {
  const row = store.queryOne("SELECT * FROM project_groups WHERE id = ?", groupId);
  if (!row) throw new NotFoundError("project group not found");
  return row;
}

function readGroupRecord(store: NodeHostStore, groupId: string): ProtoProjectGroup {
  const group = readGroupRow(store, groupId);
  const roots = store
    .queryAll("SELECT path, name, position FROM project_group_roots WHERE group_id = ? ORDER BY position ASC", groupId)
    .map((row) => ({ path: readString(row, "path"), name: readString(row, "name"), position: readNumber(row, "position") }));
  const primaryPath = readString(group, "primary_path");
  if (roots.length === 0 || roots[0].path !== primaryPath) {
    throw new InvalidArgumentError("project group primary root must be first");
  }
  return {
    id: readString(group, "id"),
    name: readString(group, "name"),
    primaryPath,
    roots,
    createdAtMs: readNumber(group, "created_at_ms"),
    updatedAtMs: readNumber(group, "updated_at_ms"),
    pinned: readNumber(group, "pinned") !== 0,
    lastOpenedAtMs: readNumber(group, "last_opened_at_ms"),
    legacy: false,
    detachedPaths: parseDetachedPaths(readString(group, "detached_paths_json")),
  };
}

function replaceGroupRoots(store: NodeHostStore, groupId: string, orderedPaths: string[]): void {
  store.db.prepare("DELETE FROM project_group_roots WHERE group_id = ?").run(groupId);
  const insertRoot = store.db.prepare("INSERT INTO project_group_roots(group_id, path, name, position) VALUES (?, ?, ?, ?)");
  for (let position = 0; position < orderedPaths.length; position += 1) {
    const rootPath = orderedPaths[position];
    insertRoot.run(groupId, rootPath, projectDisplayName(rootPath), position);
  }
}

function insertProjectGroupRecord(store: NodeHostStore, groupId: string, name: string, orderedPaths: string[], now: number): void {
  store.db
    .prepare("INSERT INTO project_groups(id, name, primary_path, created_at_ms, updated_at_ms, last_opened_at_ms) VALUES (?, ?, ?, ?, ?, ?)")
    .run(groupId, name, orderedPaths[0], now, now, now);
  replaceGroupRoots(store, groupId, orderedPaths);
  ensureProjectGroupSettings(store, groupId);
}

function writeMemorySettingsLocked(
  store: NodeHostStore,
  groupId: string,
  normalized: { entries: ProjectMemoryEntry[]; content: string },
): ProjectMemoryRecord {
  ensureProjectGroupSettings(store, groupId);
  const value: ProjectMemoryRecord = { content: normalized.content, entries: normalized.entries, updatedAt: store.nowMs() };
  store.db
    .prepare("UPDATE project_group_settings SET memory_json = ?, updated_at_ms = ? WHERE group_id = ?")
    .run(pythonJsonStringify(value), value.updatedAt, groupId);
  return value;
}

function readGroupSettings(store: NodeHostStore, groupId: string): { memory: ProjectMemoryRecord; instructions: string } {
  const existing = store.withReadTransaction(() => {
    readGroupRow(store, groupId);
    return store.queryOne("SELECT memory_json, instructions FROM project_group_settings WHERE group_id = ?", groupId);
  });
  const row =
    existing ??
    store.withImmediateTransaction(() => {
      readGroupRow(store, groupId);
      ensureProjectGroupSettings(store, groupId);
      const created = store.queryOne("SELECT memory_json, instructions FROM project_group_settings WHERE group_id = ?", groupId);
      if (!created) throw new NotFoundError("project group not found");
      return created;
    });
  return { memory: parseStoredMemory(readString(row, "memory_json")), instructions: readString(row, "instructions") };
}

export function listProjectGroups(store: NodeHostStore): ProtoProjectGroup[] {
  return store.withReadTransaction(() =>
    store
      .queryAll("SELECT id FROM project_groups ORDER BY pinned DESC, last_opened_at_ms DESC, lower(name) ASC")
      .map((row) => readGroupRecord(store, readString(row, "id"))),
  );
}

export function projectGroupForPath(store: NodeHostStore, rawPath: string): ProtoProjectGroup | null {
  const canonical = storedProjectPath(rawPath);
  return store.withReadTransaction(() => {
    const row = store.queryOne("SELECT group_id FROM project_group_roots WHERE path = ?", canonical);
    return row ? readGroupRecord(store, readString(row, "group_id")) : null;
  });
}

function collectValidatedRoots(
  store: NodeHostStore,
  folders: string[],
  ownedRoots: Set<string>,
  ownerGroupId: string | null,
): string[] {
  const selected: string[] = [];
  for (const raw of folders) {
    const value = storedProjectPath(raw);
    if (selected.includes(value)) continue;
    if (!ownedRoots.has(value) && !isDirectory(value)) {
      throw new InvalidArgumentError(`project group root is not a directory: ${value}`);
    }
    const owner = store.queryOne("SELECT group_id FROM project_group_roots WHERE path = ?", value);
    if (owner && readString(owner, "group_id") !== ownerGroupId) {
      throw new InvalidArgumentError(`folder already belongs to a project group: ${value}`);
    }
    selected.push(value);
  }
  if (selected.length === 0) throw new InvalidArgumentError("project group requires at least one folder");
  return selected;
}

export function createProjectGroup(store: NodeHostStore, rawName: string, folders: string[]): ProtoProjectGroup {
  const name = validateGroupName(rawName);
  const groupId = store.generateId("group");
  return store.withImmediateTransaction(() => {
    const selected = collectValidatedRoots(store, folders, new Set(), null);
    insertProjectGroupRecord(store, groupId, name, selected, store.nowMs());
    return readGroupRecord(store, groupId);
  });
}

export function updateProjectGroup(
  store: NodeHostStore,
  groupId: string,
  rawName: string,
  folders: string[],
  primary?: string,
): ProtoProjectGroup {
  const name = validateGroupName(rawName);
  return store.withImmediateTransaction(() => {
    const current = readGroupRow(store, groupId.trim());
    const resolvedGroupId = readString(current, "id");
    const currentRoots = new Set(
      store.queryAll("SELECT path FROM project_group_roots WHERE group_id = ?", resolvedGroupId).map((row) => readString(row, "path")),
    );
    const selected = collectValidatedRoots(store, folders, currentRoots, resolvedGroupId);
    const requestedPrimary = primary ? storedProjectPath(primary) : readString(current, "primary_path");
    if (!selected.includes(requestedPrimary)) {
      throw new InvalidArgumentError("the primary folder must be one of the group folders");
    }
    const removed = [...currentRoots].filter((rootPath) => !selected.includes(rootPath));
    if (removed.length > 0) {
      const placeholders = removed.map(() => "?").join(",");
      const used = store.queryOne(
        `SELECT 1 AS in_use FROM (SELECT project_root AS path FROM sessions UNION SELECT path FROM project_group_session_roots) WHERE path IN (${placeholders}) LIMIT 1`,
        ...removed,
      );
      if (used) throw new FailedPreconditionError("cannot detach a root still used by a Session");
    }
    const ordered = [requestedPrimary, ...selected.filter((rootPath) => rootPath !== requestedPrimary)];
    const detachedPaths = parseDetachedPaths(readString(current, "detached_paths_json"));
    for (const rootPath of [...removed].sort()) {
      if (!detachedPaths.includes(rootPath)) detachedPaths.push(rootPath);
    }
    const nextDetached = detachedPaths.filter((rootPath) => !ordered.includes(rootPath));
    store.db
      .prepare("UPDATE project_groups SET name = ?, primary_path = ?, updated_at_ms = ?, detached_paths_json = ? WHERE id = ?")
      .run(name, ordered[0], store.nowMs(), pythonJsonStringify(nextDetached), resolvedGroupId);
    replaceGroupRoots(store, resolvedGroupId, ordered);
    return readGroupRecord(store, resolvedGroupId);
  });
}

export function renameProjectGroup(store: NodeHostStore, groupId: string, rawName: string): ProtoProjectGroup {
  const name = validateGroupName(rawName);
  return store.withImmediateTransaction(() => {
    const resolvedGroupId = readString(readGroupRow(store, groupId.trim()), "id");
    store.db
      .prepare("UPDATE project_groups SET name = ?, updated_at_ms = ? WHERE id = ?")
      .run(name, store.nowMs(), resolvedGroupId);
    return readGroupRecord(store, resolvedGroupId);
  });
}

export function getProjectGroupMemory(store: NodeHostStore, groupId: string): ProjectMemoryRecord {
  return readGroupSettings(store, groupId).memory;
}

export function setProjectGroupMemory(store: NodeHostStore, groupId: string, entries: unknown): ProjectMemoryRecord {
  const normalized = normalizeMemoryEntries(entries);
  return store.withImmediateTransaction(() => {
    readGroupRow(store, groupId);
    return writeMemorySettingsLocked(store, groupId, normalized);
  });
}

export function getProjectGroupInstructions(store: NodeHostStore, groupId: string): string {
  return readGroupSettings(store, groupId).instructions;
}

export function setProjectGroupInstructions(store: NodeHostStore, groupId: string, content: string): string {
  if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_PROJECT_GROUP_INSTRUCTIONS_BYTES) {
    throw new InvalidArgumentError(`project instructions exceed ${MAX_PROJECT_GROUP_INSTRUCTIONS_BYTES} bytes`);
  }
  return store.withImmediateTransaction(() => {
    readGroupRow(store, groupId);
    ensureProjectGroupSettings(store, groupId);
    store.db
      .prepare("UPDATE project_group_settings SET instructions = ?, updated_at_ms = ? WHERE group_id = ?")
      .run(content, store.nowMs(), groupId);
    return content;
  });
}

export function getProjectGroupContext(store: NodeHostStore, rawPath: string): ProjectGroupContextRecord | null {
  const group = projectGroupForPath(store, rawPath);
  if (!group) return null;
  const settings = readGroupSettings(store, group.id);
  return { groupId: group.id, roots: group.roots, instructions: settings.instructions, memory: settings.memory };
}

export function replaceProjectGroupSessionRoots(store: NodeHostStore, sessionRoots: unknown): void {
  if (!Array.isArray(sessionRoots) || !sessionRoots.every((item) => typeof item === "string")) {
    throw new InvalidArgumentError("project group session roots are invalid");
  }
  const unique = new Set<string>();
  for (const rootPath of sessionRoots) unique.add(storedProjectPath(rootPath));
  const sorted = [...unique].sort();
  if (Buffer.byteLength(compactJsonStringify(sorted), "utf8") > MAX_PROJECT_GROUP_SESSION_ROOTS_BYTES) {
    throw new InvalidArgumentError("project group session roots are too large");
  }
  store.withImmediateTransaction(() => {
    store.db.exec("DELETE FROM project_group_session_roots");
    const insert = store.db.prepare("INSERT INTO project_group_session_roots(path) VALUES (?)");
    for (const rootPath of sorted) insert.run(rootPath);
  });
}

export function getProjectMemoryByPath(store: NodeHostStore, rawPath: string): { memory: ProjectMemoryRecord } {
  const context = getProjectGroupContext(store, rawPath);
  return { memory: context ? context.memory : defaultMemoryRecord() };
}

export function setProjectMemoryByPath(
  store: NodeHostStore,
  rawPath: string,
  rawEntries: unknown,
  rawContent: unknown,
): { memory: ProjectMemoryRecord } {
  const resolved = storedProjectPath(rawPath);
  if (!getProjectGroupContext(store, resolved) && !isDirectory(resolved)) {
    throw new InvalidArgumentError("project path must be an existing directory");
  }
  let candidateEntries: unknown = rawEntries;
  if (rawEntries === undefined || rawEntries === null) {
    if (typeof rawContent !== "string") throw new InvalidArgumentError("project memory content is required");
    candidateEntries = rawContent.trim() ? [{ id: "legacy", title: "", content: rawContent }] : [];
  }
  const normalized = normalizeMemoryEntries(candidateEntries);
  const memory = store.withImmediateTransaction(() => {
    const owner = store.queryOne("SELECT group_id FROM project_group_roots WHERE path = ?", resolved);
    let groupId: string;
    if (owner) {
      groupId = readString(owner, "group_id");
    } else {
      if (!isDirectory(resolved)) throw new InvalidArgumentError("project path must be an existing directory");
      groupId = store.generateId("group");
      insertProjectGroupRecord(store, groupId, projectDisplayName(resolved), [resolved], store.nowMs());
    }
    return writeMemorySettingsLocked(store, groupId, normalized);
  });
  return { memory };
}

function unlinkArtifactFile(filePath: string): void {
  try {
    const info = lstatSync(filePath);
    if (!info.isSymbolicLink() && info.isFile()) unlinkSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function deleteSessionPermanent(store: NodeHostStore, sessionId: string): void {
  const dbDir = dirname(store.dbPath);
  const artifactsDir = join(dbDir, `${basename(store.dbPath)}.artifacts`);
  const legacyDir = join(dbDir, "artifacts");
  const artifactFiles = store.withImmediateTransaction(() => {
    if (!store.queryOne("SELECT id FROM sessions WHERE id = ?", sessionId)) throw new NotFoundError("session not found");
    const activeTurn = store.queryOne(
      "SELECT id FROM turns WHERE session_id = ? AND status IN ('running', 'cancellation_requested') LIMIT 1",
      sessionId,
    );
    if (activeTurn) throw new FailedPreconditionError("Cannot delete session with active turn");
    const artifactIds = store
      .queryAll("SELECT id FROM artifacts WHERE session_id = ?", sessionId)
      .map((row) => readString(row, "id"))
      .filter((id) => ARTIFACT_ID_PATTERN.test(id));
    for (const sql of SESSION_DELETE_SQL) store.db.prepare(sql).run(sessionId);
    store.appendEvent("session.deleted", sessionId, { sessionId, mode: "permanent" });
    return artifactIds.flatMap((id) => [join(artifactsDir, id), join(legacyDir, id)]);
  });
  for (const filePath of artifactFiles) unlinkArtifactFile(filePath);
}

export function removeProjectsByPath(store: NodeHostStore, rawPath: string): RemoveProjectsResult {
  const targetPath = rawPath.trim();
  if (!targetPath) throw new InvalidArgumentError("path is required");
  const sessions = store.queryAll("SELECT id FROM sessions WHERE project_root = ? AND status != 'soft_deleted'", targetPath);
  for (const row of sessions) deleteSessionPermanent(store, readString(row, "id"));
  return { removed: sessions.length > 0, sessionsRemoved: sessions.length };
}

/** Register project-group gRPC RPCs and desktop project compatibility RPCs on `HostControlRegistry`. */
export const registerProjectGroupsModule: HostControlModule = (registry, context) => {
  const { store } = context;
  registry.registerCapability("project.groups");
  registry.registerUnary("ListProjectGroups", () => ({ groups: listProjectGroups(store) }));
  registry.registerUnary("CreateProjectGroup", (req) => ({
    group: createProjectGroup(store, readStringField(req, "name"), readStringArrayField(req, "folders")),
  }));
  registry.registerUnary("UpdateProjectGroup", (req) => ({
    group: updateProjectGroup(
      store,
      readStringField(req, "groupId"),
      readStringField(req, "name"),
      readStringArrayField(req, "folders"),
      readStringField(req, "primary") || undefined,
    ),
  }));
  registry.registerUnary("RenameProjectGroup", (req) => ({
    group: renameProjectGroup(store, readStringField(req, "groupId"), readStringField(req, "name")),
  }));
  registry.registerUnary("GetProjectGroupMemory", (req) => ({
    memoryJson: pythonJsonStringify(getProjectGroupMemory(store, readStringField(req, "groupId"))),
  }));
  registry.registerUnary("SetProjectGroupMemory", (req) => ({
    memoryJson: pythonJsonStringify(
      setProjectGroupMemory(store, readStringField(req, "groupId"), parseStrictJson(readStringField(req, "entriesJson"))),
    ),
  }));
  registry.registerUnary("GetProjectGroupInstructions", (req) => ({
    content: getProjectGroupInstructions(store, readStringField(req, "groupId")),
  }));
  registry.registerUnary("SetProjectGroupInstructions", (req) => ({
    content: setProjectGroupInstructions(store, readStringField(req, "groupId"), readStringField(req, "content")),
  }));
  registry.registerUnary("GetProjectGroupContext", (req) => {
    const ctx = getProjectGroupContext(store, readStringField(req, "path"));
    return ctx
      ? { found: true, context: { groupId: ctx.groupId, roots: ctx.roots, instructions: ctx.instructions, memoryJson: pythonJsonStringify(ctx.memory) } }
      : { found: false };
  });
  registry.registerUnary("ReplaceProjectGroupSessionRoots", (req) => {
    replaceProjectGroupSessionRoots(store, readStringArrayField(req, "sessionRoots"));
    return { replaced: true };
  });
  registry.registerDesktopMethod("project.memory.get", (params) => getProjectMemoryByPath(store, readStringField(params, "path")));
  registry.registerDesktopMethod("project.memory.set", (params) =>
    setProjectMemoryByPath(store, readStringField(params, "path"), params.entries, params.content),
  );
  registry.registerDesktopMethod("projects.remove", (params) => removeProjectsByPath(store, readStringField(params, "path")));
};
