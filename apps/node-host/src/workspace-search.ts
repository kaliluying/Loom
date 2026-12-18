import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { FailedPreconditionError, InvalidArgumentError, PermissionDeniedError } from "./errors.js";
import { canonicalJsonStringify, parseStrictJson } from "./json.js";
import { readNumberField, readStringField } from "./rpc-fields.js";
import { readRegularFileNoFollow } from "./path-safety.js";
import type { HostControlModule } from "./rpc-registry.js";
import { readString, type NodeHostStore } from "./store.js";
import { verifyTurnLeaseLocked } from "./turn-leases.js";

const IGNORED = new Set(["node_modules", "dist", "build", ".target", "target", ".git", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", "coverage", ".turbo", ".next", ".cache"]);
const SENSITIVE_NAMES = new Set([".npmrc", "credentials.json", "id_rsa", "id_ed25519"]);
const ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"]);
const DEFAULT_IGNORED_FILES = new Set([".ds_store"]);

export function isSensitivePath(path: string): boolean {
  const parts = path.split(sep).map((part) => part.toLowerCase());
  const name = parts.at(-1) || "";
  return (
    name === ".env" ||
    (name.startsWith(".env.") && !ENV_TEMPLATES.has(name)) ||
    SENSITIVE_NAMES.has(name) ||
    [".pem", ".key", ".p12", ".pfx"].some((suffix) => name.endsWith(suffix) && name.length > suffix.length) ||
    parts.some((part, index) => part === ".git" && parts[index + 1] === "objects")
  );
}

function matcher(pattern: string): RegExp {
  if (pattern.length > 4096) throw new InvalidArgumentError("pattern exceeds 4096 characters");
  let source = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i]!;
    if (c === "*" && pattern[i + 1] === "*") {
      source += pattern[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += pattern[i + 2] === "/" ? 2 : 1;
    }
    else if (c === "*") source += "[^/]*";
    else if (c === "?") source += "[^/]";
    else source += /[|\{}()[\]^$+?.]/.test(c) ? "\\" + c : c;
  }
  return new RegExp(source + "$");
}

function alternatives(pattern: string): string[] {
  const pending = [pattern];
  const expanded: string[] = [];
  while (pending.length > 0) {
    const candidate = pending.pop()!;
    const opening = candidate.indexOf("{");
    if (opening < 0) {
      expanded.push(candidate);
      continue;
    }
    let depth = 1;
    let start = opening + 1;
    let closing = -1;
    const choices: string[] = [];
    for (let index = start; index < candidate.length; index += 1) {
      const char = candidate[index];
      if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          choices.push(candidate.slice(start, index));
          closing = index;
          break;
        }
      } else if (char === "," && depth === 1) {
        choices.push(candidate.slice(start, index));
        start = index + 1;
      }
    }
    if (closing < 0 || choices.length < 2) {
      throw new InvalidArgumentError("invalid glob alternation");
    }
    if (pending.length + expanded.length + choices.length > 256) {
      throw new InvalidArgumentError("glob alternation exceeds 256 patterns");
    }
    pending.push(...choices.map((choice) => candidate.slice(0, opening) + choice + candidate.slice(closing + 1)));
  }
  return expanded;
}

type GlobMatcher = { expression: RegExp; matchesBasename: boolean };

function compileGlob(pattern: string): GlobMatcher[] {
  return alternatives(pattern).map((alternative) => ({
    expression: matcher(alternative),
    matchesBasename: !alternative.includes("/"),
  }));
}

function globMatches(patterns: GlobMatcher[], path: string): boolean {
  const basename = path.split("/").at(-1) || path;
  return patterns.some(({ expression, matchesBasename }) =>
    expression.test(path) || (matchesBasename && expression.test(basename))
  );
}

function files(root: string, directory: string, output: string[], deadline: number, ignoreDefaults: boolean): void {
  if (Date.now() > deadline) throw new FailedPreconditionError("SEARCH_TIMEOUT");
  let entries;
  try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = resolve(directory, entry.name);
    if (isSensitivePath(full)) continue;
    if (entry.isDirectory()) {
      if (!ignoreDefaults || !IGNORED.has(entry.name)) files(root, full, output, deadline, ignoreDefaults);
    } else if (entry.isFile()) {
      if (ignoreDefaults && (DEFAULT_IGNORED_FILES.has(entry.name.toLowerCase()) || entry.name.toLowerCase().endsWith(".log"))) continue;
      output.push(relative(root, full).split(sep).join("/"));
      if (output.length >= 20000) return;
    }
  }
}

function authorize(store: NodeHostStore, request: unknown): string {
  const sessionId = readStringField(request, "sessionId");
  const session = store.queryOne("SELECT project_root, mode FROM sessions WHERE id = ? AND status = 'active'", sessionId);
  if (!session) throw new FailedPreconditionError("SESSION_NOT_ACTIVE");
  if ((readStringField(request, "principal") || "agent-runtime") !== "agent-runtime" || readString(session, "mode") !== "agent") throw new PermissionDeniedError("invalid tool principal");
  store.withImmediateTransaction(() => {
    const lease = verifyTurnLeaseLocked(store, { sessionId, turnId: readStringField(request, "turnId"), runtimeGeneration: readNumberField(request, "runtimeGeneration"), owner: readStringField(request, "owner"), leaseToken: readStringField(request, "leaseToken"), forbidTaskTurn: true });
    if (!lease.ok) throw lease.error;
    if (!store.queryOne("SELECT 1 FROM capability_grants WHERE session_id = ? AND capability = 'read' AND capability_class = 'workspace.read' AND revoked = 0 LIMIT 1", sessionId)) throw new PermissionDeniedError("workspace.read capability is not granted");
  });
  return readString(session, "project_root");
}

function execute(store: NodeHostStore, request: unknown): Record<string, unknown> {
  const root = resolve(authorize(store, request));
  const tool = readStringField(request, "toolName");
  const args = parseStrictJson(readStringField(request, "argsJson"));
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new InvalidArgumentError("tool arguments must be an object");
  const input = args as Record<string, unknown>;
  if (input.path !== undefined && (typeof input.path !== "string" || !input.path || input.path.includes("\0"))) throw new InvalidArgumentError("path must be a non-empty string");
  const requestedStart = resolve(root, typeof input.path === "string" ? input.path : ".");
  const contained = relative(root, requestedStart);
  if (isAbsolute(contained) || contained === ".." || contained.startsWith(".." + sep)) throw new PermissionDeniedError("search path escapes workspace");
  const canonicalRoot = realpathSync(root);
  const canonicalStart = realpathSync(requestedStart);
  const canonicalRelative = relative(canonicalRoot, canonicalStart);
  if (isAbsolute(canonicalRelative) || canonicalRelative === ".." || canonicalRelative.startsWith(".." + sep)) throw new PermissionDeniedError("search path escapes workspace");
  const start = canonicalStart;
  const stat = lstatSync(start);
  if (!stat.isDirectory() && !(tool === "Grep" && stat.isFile())) throw new InvalidArgumentError("path must be a directory or file");
  if (isSensitivePath(start)) throw new PermissionDeniedError("path is blocked by workspace policy");
  const candidates = stat.isFile() ? [relative(root, start).split(sep).join("/")] : [];
  if (stat.isDirectory()) files(root, start, candidates, Date.now() + 10000, input.path === undefined);
  candidates.sort((a, b) => lstatSync(resolve(root, b)).mtimeMs - lstatSync(resolve(root, a)).mtimeMs || a.localeCompare(b));
  if (tool === "Glob") {
    const pattern = typeof input.pattern === "string" && input.pattern ? input.pattern : "**/*";
    const patterns = compileGlob(pattern);
    const found = candidates.filter((file) => globMatches(patterns, relative(start, resolve(root, file)).split(sep).join("/")));
    const limit = Number.isInteger(input.limit) && Number(input.limit) > 0 ? Math.min(1000, Number(input.limit)) : 100;
    const matches = found.slice(0, limit);
    return { status: "succeeded", matches, count: matches.length, truncated: found.length > matches.length, content: [{ kind: "text", text: matches.join("\n") }] };
  }
  if (tool !== "Grep") throw new FailedPreconditionError("unsupported workspace tool");
  const pattern = typeof input.pattern === "string" ? input.pattern : "";
  if (!pattern) throw new InvalidArgumentError("pattern required");
  const include = typeof input.include === "string" && input.include ? compileGlob(input.include) : null;
  let expression: RegExp;
  try { expression = new RegExp(pattern, input.caseInsensitive === true ? "i" : ""); } catch { throw new InvalidArgumentError("invalid regular expression"); }
  const matches: Array<{ path: string; line: number; text: string }> = [];
  let scannedBytes = 0;
  let scannedLines = 0;
  let truncated = false;
  for (const file of candidates) {
    if (include && !globMatches(include, relative(start, resolve(root, file)).split(sep).join("/"))) continue;
    if (scannedBytes >= 131072) { truncated = true; break; }
    try {
      const bytes = readRegularFileNoFollow(resolve(root, file), 131072 - scannedBytes);
      if (!bytes || bytes.includes(0)) continue;
      scannedBytes += bytes.length;
      for (const [index, line] of bytes.toString("utf8").split(/\r?\n/).entries()) {
        if (scannedLines >= 4000) { truncated = true; break; }
        scannedLines += 1;
        expression.lastIndex = 0;
        if (expression.test(line) && matches.length < 4000) matches.push({ path: file, line: index + 1, text: line.slice(0, 16384) });
        else if (matches.length >= 4000) truncated = true;
      }
      if (truncated) break;
    } catch { continue; }
  }
  return { status: "succeeded", matches, count: matches.length, truncated, content: [{ kind: "text", text: matches.map((item) => item.path + ":" + item.line + ":" + item.text).join("\n") }] };
}

export const registerWorkspaceSearchModule: HostControlModule = (registry, context) => {
  registry.registerCapability("workspace.read");
  for (const tool of ["Glob", "Grep"]) registry.registerTool(tool, (request, context) => {
    const result = execute(context.store, request);
    const sessionId = readStringField(request, "sessionId");
    const tool = readStringField(request, "toolName");
    const eventRevision = context.store.withImmediateTransaction(() => context.store.appendEvent("audit.read", sessionId, { toolName: tool, decision: "allowed", outcome: "succeeded", principal: readStringField(request, "principal"), toolCallId: readStringField(request, "toolCallId"), count: result.count }));
    const content = result.content as Array<{ kind: string; text?: string }>;
    return { status: result.status, content: content.map((item) => ({ kind: item.kind, text: item.text || "", json: "" })), truncated: result.truncated, eventRevision, resultHash: createHash("sha256").update(canonicalJsonStringify(result)).digest("hex"), errorCode: "" };
  });
};
