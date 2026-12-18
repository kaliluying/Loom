import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { FailedPreconditionError, InvalidArgumentError, PermissionDeniedError } from "./errors.js";
import { canonicalJsonStringify, parseStrictJson } from "./json.js";
import { readNumberField, readStringField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { readString, type NodeHostStore } from "./store.js";
import { verifyTurnLeaseLocked } from "./turn-leases.js";

const IGNORED = new Set(["node_modules", "dist", "build", ".git", ".venv", "coverage", ".cache"]);
const SENSITIVE = /(^\\.env(?:\\.|$)|\\.pem$|\\.key$|\\.p12$|\\.pfx$|^\\.npmrc$|^credentials\\.json$|^id_rsa$|^id_ed25519$)/i;

function matcher(pattern: string): RegExp {
  if (pattern.length > 4096) throw new InvalidArgumentError("pattern exceeds 4096 characters");
  let source = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i]!;
    if (c === "*" && pattern[i + 1] === "*") { source += ".*"; i += 1; }
    else if (c === "*") source += "[^/]*";
    else if (c === "?") source += "[^/]";
    else source += c.replace(/[|\{}()[\]^$+?.]/g, "\$&");
  }
  return new RegExp(source + "$", "i");
}

function files(root: string, directory: string, output: string[], deadline: number): void {
  if (Date.now() > deadline) throw new FailedPreconditionError("SEARCH_TIMEOUT");
  let entries;
  try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || SENSITIVE.test(entry.name)) continue;
    const full = resolve(directory, entry.name);
    if (entry.isDirectory()) { if (!IGNORED.has(entry.name)) files(root, full, output, deadline); }
    else if (entry.isFile()) { output.push(relative(root, full).split(sep).join("/")); if (output.length >= 20000) return; }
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
    if (!store.queryOne("SELECT 1 FROM capability_grants WHERE session_id = ? AND project_root = ? AND capability = 'workspace.read' AND revoked = 0 LIMIT 1", sessionId, readString(session, "project_root"))) throw new PermissionDeniedError("workspace.read capability is not granted");
  });
  return readString(session, "project_root");
}

function execute(store: NodeHostStore, request: unknown): Record<string, unknown> {
  const root = resolve(authorize(store, request));
  const tool = readStringField(request, "toolName");
  const args = parseStrictJson(readStringField(request, "argsJson"));
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new InvalidArgumentError("tool arguments must be an object");
  const input = args as Record<string, unknown>;
  const start = resolve(root, typeof input.path === "string" ? input.path : ".");
  const contained = relative(root, start);
  if (isAbsolute(contained) || contained === ".." || contained.startsWith(".." + sep)) throw new PermissionDeniedError("search path escapes workspace");
  const stat = lstatSync(start);
  if (stat.isSymbolicLink() || (!stat.isDirectory() && !(tool === "Grep" && stat.isFile()))) throw new InvalidArgumentError("path must be a directory or file");
  if (SENSITIVE.test(start.split(sep).at(-1) || "")) throw new PermissionDeniedError("path is blocked by workspace policy");
  const candidates = stat.isFile() ? [relative(root, start).split(sep).join("/")] : [];
  if (stat.isDirectory()) files(root, start, candidates, Date.now() + 10000);
  candidates.sort();
  if (tool === "Glob") {
    const pattern = typeof input.pattern === "string" && input.pattern ? input.pattern : "**/*";
    const found = candidates.filter((file) => matcher(pattern).test(file));
    const limit = Number.isInteger(input.limit) && Number(input.limit) > 0 ? Math.min(1000, Number(input.limit)) : 100;
    const matches = found.slice(0, limit);
    return { status: "succeeded", matches, count: matches.length, truncated: found.length > matches.length, content: [{ kind: "text", text: matches.join("\\n") }] };
  }
  if (tool !== "Grep") throw new FailedPreconditionError("unsupported workspace tool");
  const pattern = typeof input.pattern === "string" ? input.pattern : "";
  if (!pattern) throw new InvalidArgumentError("pattern required");
  const include = typeof input.include === "string" && input.include ? matcher(input.include) : null;
  let expression: RegExp;
  try { expression = new RegExp(pattern, input.caseInsensitive === true ? "i" : ""); } catch { throw new InvalidArgumentError("invalid regular expression"); }
  const matches: Array<{ path: string; line: number; text: string }> = [];
  for (const file of candidates) {
    if (include && !include.test(file)) continue;
    try {
      const bytes = readFileSync(resolve(root, file));
      if (bytes.includes(0)) continue;
      bytes.toString("utf8").split(/\\r?\\n/).forEach((line, index) => { expression.lastIndex = 0; if (expression.test(line) && matches.length < 2000) matches.push({ path: file, line: index + 1, text: line.slice(0, 16384) }); });
    } catch { continue; }
  }
  return { status: "succeeded", matches, count: matches.length, truncated: matches.length >= 2000, content: [{ kind: "text", text: matches.map((item) => item.path + ":" + item.line + ":" + item.text).join("\\n") }] };
}

export const registerWorkspaceSearchModule: HostControlModule = (registry, context) => {
  registry.registerCapability("workspace.read");
  registry.registerUnary("ExecuteTool", (request) => {
    const result = execute(context.store, request);
    const sessionId = readStringField(request, "sessionId");
    const tool = readStringField(request, "toolName");
    const eventRevision = context.store.withImmediateTransaction(() => context.store.appendEvent("audit.workspace.search", sessionId, { tool, decision: "allowed", outcome: "succeeded", principal: readStringField(request, "principal"), toolCallId: readStringField(request, "toolCallId") }));
    const content = result.content as Array<{ kind: string; text?: string }>;
    return { status: result.status, content: content.map((item) => ({ kind: item.kind, text: item.text || "", json: "" })), truncated: result.truncated, eventRevision, resultHash: createHash("sha256").update(canonicalJsonStringify(result)).digest("hex"), errorCode: "" };
  });
};
