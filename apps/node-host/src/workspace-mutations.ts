import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";
import { closeSync, fchmodSync, fsyncSync, lstatSync, linkSync, openSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { FailedPreconditionError, InvalidArgumentError, PermissionDeniedError } from "./errors.js";
import { canonicalJsonStringify } from "./json.js";
import { canonicalDataDir, ensureParentDirsWithinRoot, isWithinDir, readRegularFileNoFollow, writeFileAtomicNoFollow } from "./path-safety.js";
import { readNumberField, readStringField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { readString, type NodeHostStore } from "./store.js";
import { verifyTurnLeaseLocked } from "./turn-leases.js";

const MAX_WRITE_BYTES = 1_048_576;
const MAX_EDIT_BYTES = 256 * 1024;

type Locator = { mode: "range" | "before" | "after" | "end"; start?: number; end?: number };
type EditOp =
  | { kind: "put"; locator: Locator; body: string[]; register?: string }
  | { kind: "cut"; locator: Locator; register?: string }
  | { kind: "remove" }
  | { kind: "move"; destination: string };

const editRegisters = new Map<string, Map<string, string[]>>();

function parseLocator(raw: string): Locator {
  if (raw === ">$" ) return { mode: "end" };
  if (raw.endsWith("*") || raw.includes("*")) throw new FailedPreconditionError("EDIT_BLOCK_UNRESOLVED");
  const range = /^([1-9][0-9]*)\.=([1-9][0-9]*)$/.exec(raw);
  if (range) {
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) throw new InvalidArgumentError("EDIT_RANGE_INVALID");
    return { mode: "range", start, end };
  }
  const gap = /^([<>])([1-9][0-9]*)$/.exec(raw);
  if (gap) {
    const line = Number(gap[2]);
    if (!Number.isSafeInteger(line)) throw new InvalidArgumentError("EDIT_PARSE_FAILED");
    return { mode: gap[1] === "<" ? "before" : "after", start: line };
  }
  throw new InvalidArgumentError("EDIT_PARSE_FAILED");
}

function parseOperations(ops: string, path: string, tag: string): EditOp[] {
  if (Buffer.byteLength(ops, "utf8") > MAX_EDIT_BYTES) throw new InvalidArgumentError("ops payload exceeds 262144 bytes");
  const rows = ops.split("\n");
  if (rows.at(-1) === "") rows.pop();
  if (rows[0]?.startsWith("[") && rows[0].endsWith("]")) {
    const header = rows.shift()!.slice(1, -1);
    const split = header.lastIndexOf("#");
    if (split < 0 || header.slice(0, split) !== path || header.slice(split + 1).toUpperCase() !== tag.toUpperCase()) throw new InvalidArgumentError("ops header disagrees with path or tag");
  }
  const parsed: EditOp[] = [];
  for (let index = 0; index < rows.length;) {
    const raw = rows[index++]!.replace(/\r$/, "").trimEnd();
    if (!raw.trim()) continue;
    if (raw.startsWith("+") || raw.startsWith("-")) throw new InvalidArgumentError("EDIT_PARSE_FAILED");
    const colon = raw.endsWith(":");
    const parts = (colon ? raw.slice(0, -1) : raw).trim().split(/\s+/);
    const register = parts.at(-1)?.startsWith("@") ? parts.pop()!.slice(1) : undefined;
    if (register !== undefined && !/^[A-Za-z0-9_-]{1,32}$/.test(register)) throw new InvalidArgumentError("EDIT_PARSE_FAILED");
    if (parts[0] === "PUT" && parts.length === 2) {
      const locator = parseLocator(parts[1]!);
      if (!colon && !register) throw new InvalidArgumentError("register paste requires a register");
      if (colon && register) throw new InvalidArgumentError("register paste takes no body");
      const body: string[] = [];
      if (colon) {
        while (index < rows.length && rows[index]!.startsWith("+")) body.push(rows[index++]!.slice(1));
        if (!body.length) throw new InvalidArgumentError("PUT body must contain at least one + row");
      }
      parsed.push({ kind: "put", locator, body, ...(register ? { register } : {}) });
    } else if (parts[0] === "CUT" && parts.length === 2 && !colon) {
      const locator = parseLocator(parts[1]!);
      if (locator.mode !== "range") throw new InvalidArgumentError("CUT requires a range");
      parsed.push({ kind: "cut", locator, ...(register ? { register } : {}) });
    } else if (parts[0] === "REM" && parts.length === 1 && !colon && !register) parsed.push({ kind: "remove" });
    else if (parts[0] === "MV" && parts.length === 2 && !colon && !register) parsed.push({ kind: "move", destination: parts[1]!.replace(/^['\"]|['\"]$/g, "") });
    else throw new InvalidArgumentError("EDIT_PARSE_FAILED");
  }
  if (!parsed.length || parsed.length > 200) throw new InvalidArgumentError("Edit requires 1 to 200 operations");
  return parsed;
}

function anchoredLines(operations: EditOp[]): number[] {
  return [...new Set(operations.flatMap((op) => op.kind === "cut" || op.kind === "put" && op.locator.mode === "range"
    ? Array.from({ length: op.locator.end! - op.locator.start! + 1 }, (_, index) => op.locator.start! + index)
    : op.kind === "put" && op.locator.mode === "after" ? [op.locator.start!]
      : op.kind === "put" && op.locator.mode === "before" && op.locator.start !== 1 ? [op.locator.start!] : []))].sort((a, b) => a - b);
}

function recoverLineOffset(snapshotText: string, liveText: string, anchors: number[]): number | null {
  const oldLines = linesOf(snapshotText).lines;
  const newLines = linesOf(liveText).lines;
  if (!anchors.length || anchors.some((line) => line < 1 || line > oldLines.length)) return null;
  const offsets: number[] = [];
  for (let offset = -oldLines.length; offset <= newLines.length; offset += 1) {
    if (!anchors.every((line) => newLines[line - 1 + offset] === oldLines[line - 1])) continue;
    const validContext = anchors.every((line) => {
      const oldIndex = line - 1;
      const newIndex = oldIndex + offset;
      const oldOccurrences = oldLines.filter((value) => value === oldLines[oldIndex]).length;
      const newOccurrences = newLines.filter((value) => value === oldLines[oldIndex]).length;
      const adjacent = [-1, 1].filter((delta) => !anchors.includes(line + delta) && oldLines[oldIndex + delta] !== undefined && newLines[newIndex + delta] === oldLines[oldIndex + delta]).length;
      return adjacent >= (oldOccurrences === 1 && newOccurrences === 1 ? 1 : 2);
    });
    if (validContext) offsets.push(offset);
  }
  return offsets.length === 1 ? offsets[0]! : null;
}

function applyOperations(text: string, operations: EditOp[], registers: Map<string, string[]>): { text: string; remove: boolean; move?: string } {
  const { lines, trailing } = linesOf(text);
  const inserts = new Map<number, string[]>();
  const deleted = new Set<number>();
  const gaps = new Set<number>();
  let remove = false;
  let move: string | undefined;
  for (const op of operations) {
    if (op.kind === "remove") {
      if (remove || inserts.size || deleted.size || move) throw new InvalidArgumentError("EDIT_RANGE_INVALID");
      remove = true;
      continue;
    }
    if (op.kind === "move") {
      if (move || remove) throw new InvalidArgumentError("EDIT_RANGE_INVALID");
      move = op.destination;
      continue;
    }
    let body: string[] = op.kind === "put" ? op.body : [];
    if (op.kind === "cut") {
      const start = op.locator.start!;
      const end = op.locator.end!;
      if (end > lines.length) throw new InvalidArgumentError("EDIT_RANGE_INVALID");
      if (op.register) {
        registers.set(op.register, lines.slice(start - 1, end));
        while (registers.size > 16) registers.delete(registers.keys().next().value!);
      }
    }
    if (op.kind === "put" && op.register) {
      const saved = registers.get(op.register);
      if (!saved) throw new FailedPreconditionError("EDIT_REGISTER_EMPTY");
      body = saved;
    }
    const locator = op.locator;
    if (locator.mode === "range") {
      const start = locator.start!;
      const end = locator.end!;
      if (start < 1 || end > lines.length || Array.from({ length: end - start + 1 }, (_, i) => deleted.has(start + i)).some(Boolean)) throw new InvalidArgumentError("EDIT_RANGE_INVALID");
      for (let line = start; line <= end; line += 1) deleted.add(line);
      const gap = start - 1;
      if (gaps.has(gap)) throw new InvalidArgumentError("EDIT_RANGE_INVALID");
      gaps.add(gap);
      inserts.set(gap, (inserts.get(gap) ?? []).concat(body));
    } else {
      const gap = locator.mode === "end" ? lines.length : locator.mode === "before" ? locator.start! - 1 : locator.start!;
      if ((locator.mode === "before" && locator.start !== 1 && locator.start! > lines.length) || (locator.mode === "after" && locator.start! > lines.length) || gaps.has(gap)) throw new InvalidArgumentError("EDIT_RANGE_INVALID");
      gaps.add(gap);
      inserts.set(gap, (inserts.get(gap) ?? []).concat(body));
    }
  }
  if (remove) return { text: "", remove: true, ...(move ? { move } : {}) };
  const output: string[] = [];
  for (let index = 0; index <= lines.length; index += 1) {
    output.push(...(inserts.get(index) ?? []));
    if (index < lines.length && !deleted.has(index + 1)) output.push(lines[index]!);
  }
  const updated = output.length ? output.join("\n") + (trailing ? "\n" : "") : trailing ? "\n" : "";
  if (updated === text && !move) throw new InvalidArgumentError("EDIT_NO_CHANGE");
  return { text: updated, remove: false, ...(move ? { move } : {}) };
}

function legacyOperations(text: string, oldValue: string, newValue: string): string {
  const positions: number[] = [];
  let offset = 0;
  while (offset <= text.length) {
    const found = text.indexOf(oldValue, offset);
    if (found < 0) break;
    positions.push(found);
    offset = found + Math.max(oldValue.length, 1);
  }
  if (positions.length !== 1) throw new FailedPreconditionError("EDIT_LEGACY_MATCH_FAILED");
  const replaced = text.slice(0, positions[0]) + newValue + text.slice(positions[0]! + oldValue.length);
  const before = linesOf(text).lines;
  const after = linesOf(replaced).lines;
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < before.length - prefix && suffix < after.length - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix += 1;
  const oldEnd = before.length - suffix;
  const body = after.slice(prefix, after.length - suffix);
  if (prefix === oldEnd) {
    if (!body.length) throw new FailedPreconditionError("EDIT_NO_CHANGE");
    return (prefix === 0 ? "PUT <1:" : "PUT >" + prefix + ":") + "\n" + body.map((line) => "+" + line).join("\n") + "\n";
  }
  if (!body.length) return "CUT " + (prefix + 1) + ".=" + oldEnd + "\n";
  return "PUT " + (prefix + 1) + ".=" + oldEnd + ":\n" + body.map((line) => "+" + line).join("\n") + "\n";
}

function tagOf(data: Buffer): string {
  const { text } = decodeText(data);
  const normalized = text.replace(/\r\n?/g, "\n").split("\n").map((line) => line.replace(/[ \t\r]+$/g, "")).join("\n");
  return createHash("sha256").update(normalized).digest().subarray(-2).toString("hex").toUpperCase();
}

type DecodedText = { text: string; ending: "lf" | "crlf"; bom: boolean; encoding: "utf8" | "utf16le" | "utf16be" };

function decodeText(data: Buffer): DecodedText {
  let encoding: DecodedText["encoding"] = "utf8";
  let bom = false;
  let body = data;
  if (data.subarray(0, 2).equals(Buffer.from([0xff, 0xfe]))) { encoding = "utf16le"; body = data.subarray(2); }
  else if (data.subarray(0, 2).equals(Buffer.from([0xfe, 0xff]))) { encoding = "utf16be"; body = data.subarray(2); }
  else if (data.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) { bom = true; body = data.subarray(3); }
  let text: string;
  if (encoding === "utf16le") {
    if (body.length % 2) throw new InvalidArgumentError("EDIT_ENCODING_INVALID");
    try { text = new TextDecoder("utf-16le", { fatal: true }).decode(body); } catch { throw new InvalidArgumentError("EDIT_ENCODING_INVALID"); }
  } else if (encoding === "utf16be") {
    if (body.length % 2) throw new InvalidArgumentError("EDIT_ENCODING_INVALID");
    const little = Buffer.from(body);
    for (let i = 0; i < little.length; i += 2) [little[i], little[i + 1]] = [little[i + 1]!, little[i]!];
    try { text = new TextDecoder("utf-16le", { fatal: true }).decode(little); } catch { throw new InvalidArgumentError("EDIT_ENCODING_INVALID"); }
  } else {
    text = body.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(body)) throw new InvalidArgumentError("EDIT_ENCODING_INVALID");
  }
  const crlfCount = (text.match(/\r\n/g) ?? []).length;
  const lfCount = (text.match(/\n/g) ?? []).length - crlfCount;
  return { text: text.replace(/\r\n?/g, "\n"), ending: crlfCount > lfCount ? "crlf" : "lf", bom, encoding };
}

function encodeText(text: string, encoding: DecodedText["encoding"], bom: boolean, ending: DecodedText["ending"]): Buffer {
  const normalized = ending === "crlf" ? text.replace(/\n/g, "\r\n") : text;
  if (encoding === "utf16le") return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(normalized, "utf16le")]);
  if (encoding === "utf16be") {
    const little = Buffer.from(normalized, "utf16le");
    for (let i = 0; i < little.length; i += 2) [little[i], little[i + 1]] = [little[i + 1]!, little[i]!];
    return Buffer.concat([Buffer.from([0xfe, 0xff]), little]);
  }
  return Buffer.concat([bom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0), Buffer.from(normalized, "utf8")]);
}

function linesOf(text: string): { lines: string[]; trailing: boolean } {
  const trailing = text.endsWith("\n");
  const lines = text.split("\n");
  if (trailing) lines.pop();
  return { lines: text === "" ? [] : lines, trailing };
}

function pathFor(store: NodeHostStore, root: string, raw: unknown): { path: string; relativePath: string } {
  if (typeof raw !== "string" || !raw || raw.length > 4096 || raw.includes("\0")) throw new InvalidArgumentError("path must be a non-empty string");
  const candidate = resolve(root, raw);
  const rel = relative(root, candidate);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) throw new PermissionDeniedError("WORKSPACE_PATH_DENIED");
  const name = candidate.split(sep).at(-1)?.toLowerCase() ?? "";
  if (name === ".env" || (name.startsWith(".env.") && ![".env.example", ".env.sample", ".env.template"].includes(name)) ||
      [".npmrc", "credentials.json", "id_rsa", "id_ed25519"].includes(name) ||
      [".pem", ".key", ".p12", ".pfx"].some((suffix) => name.endsWith(suffix) && name.length > suffix.length) ||
      rel.split(sep).some((part) => part.toLowerCase() === ".git")) throw new PermissionDeniedError("WORKSPACE_PATH_DENIED");
  if (!ensureParentDirsWithinRoot(root, candidate, false)) throw new PermissionDeniedError("WORKSPACE_PATH_DENIED");
  try {
    const parent = realpathSync(resolve(candidate, ".."));
    const parentRel = relative(root, parent);
    if (isAbsolute(parentRel) || parentRel === ".." || parentRel.startsWith(".." + sep)) throw new PermissionDeniedError("WORKSPACE_PATH_DENIED");
  } catch (error) {
    if (error instanceof PermissionDeniedError) throw error;
    throw new InvalidArgumentError("workspace parent directory is unavailable");
  }
  let existing;
  try { existing = lstatSync(candidate); } catch { existing = null; }
  if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1)) throw new PermissionDeniedError("workspace target must be a regular file without links");
  const dataDir = canonicalDataDir(store);
  const database = store.dbPath;
  const protectedPaths = [database, database + "-wal", database + "-shm", database + ".lock", join(dataDir, basename(database) + ".artifacts"), join(dataDir, "artifacts"), join(dataDir, "secrets")];
  if (protectedPaths.some((protectedPath) => isWithinDir(protectedPath, candidate))) throw new PermissionDeniedError("WORKSPACE_PATH_DENIED");
  return { path: candidate, relativePath: rel.split(sep).join("/") };
}

function authorize(store: NodeHostStore, request: unknown, capability: "write" | "edit"): { root: string } {
  const sessionId = readStringField(request, "sessionId");
  const session = store.queryOne("SELECT project_root, mode FROM sessions WHERE id = ? AND status = 'active'", sessionId);
  if (!session) throw new FailedPreconditionError("SESSION_NOT_ACTIVE");
  if (readStringField(request, "principal") !== "agent-runtime" || readString(session, "mode") !== "agent") throw new PermissionDeniedError("invalid tool principal");
  const lease = verifyTurnLeaseLocked(store, { sessionId, turnId: readStringField(request, "turnId"), runtimeGeneration: readNumberField(request, "runtimeGeneration"), owner: readStringField(request, "owner"), leaseToken: readStringField(request, "leaseToken"), forbidTaskTurn: true });
  if (!lease.ok) throw lease.error;
  if (!store.queryOne("SELECT 1 FROM capability_grants WHERE session_id = ? AND capability = ? AND capability_class = ? AND revoked = 0 LIMIT 1", sessionId, capability, "workspace." + capability)) throw new PermissionDeniedError("workspace." + capability + " capability is not granted");
  return { root: resolve(readString(session, "project_root")) };
}

function result(text: string): Record<string, unknown> {
  return { status: "succeeded", content: [{ kind: "text", text }], truncated: false, errorCode: "" };
}

function saveSnapshot(store: NodeHostStore, sessionId: string, path: string, data: Buffer, seenLines: number[]): void {
  store.db.prepare("INSERT OR REPLACE INTO workspace_snapshots(session_id,path,tag,content,sha256,seen_lines_json,created_at_ms) VALUES(?,?,?,?,?,?,?)")
    .run(sessionId, path, tagOf(data), data, createHash("sha256").update(data).digest("hex"), JSON.stringify(seenLines), store.nowMs());
}

function executeMutation(store: NodeHostStore, request: unknown, tool: "Write" | "Edit"): Record<string, unknown> {
  const sessionId = readStringField(request, "sessionId");
  let input: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readStringField(request, "argsJson"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid object");
    input = parsed as Record<string, unknown>;
  } catch { throw new InvalidArgumentError("tool arguments must be a JSON object"); }
  const toolCallId = readStringField(request, "toolCallId");
  const idempotencyKey = readStringField(request, "idempotencyKey");
  if (!toolCallId || toolCallId.length > 256 || !idempotencyKey || idempotencyKey.length > 256) throw new InvalidArgumentError(tool + " requires ToolCall and idempotency identities");
  const identity = { tool, sessionId, toolCallId, args: input, turnId: readStringField(request, "turnId"), taskId: readStringField(request, "taskId"), runtimeGeneration: readNumberField(request, "runtimeGeneration"), owner: readStringField(request, "owner"), principal: readStringField(request, "principal") };
  const requestHash = createHash("sha256").update(canonicalJsonStringify(identity)).digest("hex");
  const capability = tool === "Write" ? "write" : "edit";
  let targetPath = "";
  let destinationPath = "";
  let removeTarget = false;
  let targetMode: number | undefined;
  let seenLines: number[] = [];
  let data: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let expectedLive: Buffer<ArrayBufferLike> | null = null;
  let stagedRegisters: Map<string, string[]> | null = null;
  let metadata: Record<string, unknown> = {};
  const unknown = {
    status: "unknown_outcome",
    content: [{ kind: "text", text: "Unknown Outcome: " + tool + " may have occurred. Do not replay this operation." }],
    truncated: false,
    errorCode: "TOOL_UNKNOWN_OUTCOME",
  };
  const admission = store.withImmediateTransaction(() => {
    const previous = store.readIdempotentResult(idempotencyKey, requestHash, sessionId);
    if (previous) return previous;
    const { root } = authorize(store, request, capability);
    let target = pathFor(store, root, input.path);
    targetPath = target.path;
    try { targetMode = lstatSync(target.path).mode & 0o7777; } catch { targetMode = undefined; }
    if (tool === "Write") {
      if (Object.keys(input).some((key) => !["path", "content"].includes(key)) || typeof input.content !== "string") throw new InvalidArgumentError("Write requires path and UTF-8 content");
      data = Buffer.from(input.content, "utf8");
      if (data.length > MAX_WRITE_BYTES) throw new InvalidArgumentError("Write content exceeds 1048576 bytes");
      const decoded = decodeText(data);
      const tag = tagOf(data);
      const text = decoded.text;
      const count = linesOf(text).lines.length;
      seenLines = Array.from({ length: count }, (_, index) => index + 1);
      metadata = { tag, header: "[" + target.relativePath + "#" + tag + "]", path: target.relativePath, sha256: createHash("sha256").update(data).digest("hex"), size: data.length };
    } else {
      const legacy = Object.hasOwn(input, "old_string") || Object.hasOwn(input, "new_string");
      const allowed = legacy ? ["path", "old_string", "new_string"] : ["path", "tag", "ops"];
      if (Object.keys(input).some((key) => !allowed.includes(key)) || legacy && (typeof input.old_string !== "string" || typeof input.new_string !== "string") || !legacy && (typeof input.tag !== "string" || !/^[0-9a-f]{4}$/i.test(input.tag) || typeof input.ops !== "string")) throw new InvalidArgumentError("Edit requires path and either old_string/new_string or a 4-hex tag with line-anchored ops");
      let recoveryNotice = "";
      const live = readRegularFileNoFollow(target.path, MAX_EDIT_BYTES);
      if (!live && typeof input.tag === "string") {
        const rows = store.queryAll("SELECT DISTINCT path, content FROM workspace_snapshots WHERE session_id = ? AND tag = ?", sessionId, String(input.tag).toUpperCase())
          .filter((row) => String(row.path).split(sep).at(-1) === target.relativePath.split("/").at(-1) && tagOf(Buffer.from(row.content as Uint8Array)) === String(input.tag).toUpperCase())
          .filter((row) => {
            const snapshotPath = String(row.path);
            const current = readRegularFileNoFollow(snapshotPath, MAX_EDIT_BYTES);
            return current !== null && current.equals(Buffer.from(row.content as Uint8Array));
          });
        const distinctPaths = [...new Set(rows.map((row) => String(row.path)))];
        if (distinctPaths.length === 1) {
          const recovered = distinctPaths[0]!;
          target = pathFor(store, root, recovered);
          targetPath = target.path;
          targetMode = lstatSync(target.path).mode & 0o7777;
          recoveryNotice = "Edit path recovered to the unique recorded file with matching content.";
        }
      }
      const current = live ?? readRegularFileNoFollow(target.path, MAX_EDIT_BYTES);
      if (!current) throw new InvalidArgumentError("Edit target is missing or exceeds 256 KB");
      const decoded = decodeText(current);
      expectedLive = current;
      const text = decoded.text;
      const liveTag = tagOf(current);
      const tag = legacy ? liveTag : String(input.tag).toUpperCase();
      const ops = legacy ? legacyOperations(text, String(input.old_string), String(input.new_string)) : String(input.ops);
      const liveTagMatches = legacy || tag === liveTag;
      let parsed = parseOperations(ops, target.relativePath, tag);
      const positionStable = parsed.length > 0 && parsed.every((op) => op.kind === "put" && (op.locator.mode === "end" || op.locator.mode === "before" && op.locator.start === 1));
      let notice = recoveryNotice;
      const anchors = anchoredLines(parsed);
      const snapshot = legacy ? null : store.queryOne("SELECT content, seen_lines_json FROM workspace_snapshots WHERE session_id = ? AND path = ? AND tag = ? ORDER BY created_at_ms DESC LIMIT 1", sessionId, target.path, tag);
      if (!liveTagMatches && !positionStable) {
        if (!snapshot) throw new FailedPreconditionError("EDIT_TAG_UNKNOWN");
        const snapshotBytes = Buffer.from(snapshot.content as Uint8Array);
        const snapshotText = decodeText(snapshotBytes).text;
        const offset = recoverLineOffset(snapshotText, text, anchors);
        if (offset === null) throw new FailedPreconditionError("EDIT_TAG_MISMATCH");
        parsed = parsed.map((op) => {
          if (op.kind !== "put" && op.kind !== "cut" || !op.locator.start || op.locator.mode === "end") return op;
          return { ...op, locator: { ...op.locator, start: op.locator.start + offset, ...(op.locator.end ? { end: op.locator.end + offset } : {}) } };
        });
        notice = "Edit recovered against an external file change.";
      } else if (!liveTagMatches && positionStable) notice = "Edit applied at a position-stable head or tail after file changes.";
      if (liveTagMatches && !legacy && !snapshot) throw new FailedPreconditionError("EDIT_TAG_UNKNOWN");
      if (liveTagMatches && snapshot) {
        if (decodeText(Buffer.from(snapshot.content as Uint8Array)).text !== text) throw new FailedPreconditionError("EDIT_TAG_MISMATCH");
        const seen = new Set<number>(JSON.parse(readString(snapshot, "seen_lines_json", "[]")) as number[]);
        if (anchors.some((line) => !seen.has(line))) throw new PermissionDeniedError("EDIT_LINES_UNSEEN");
      }
      const priorRegisters = editRegisters.get(sessionId) ?? new Map<string, string[]>();
      const staged = new Map([...priorRegisters].map(([name, lines]) => [name, [...lines]]));
      stagedRegisters = staged;
      const applied = applyOperations(text, parsed, staged);
      const updated = applied.text;
      const destination = applied.move ? pathFor(store, root, applied.move) : undefined;
      if (destination && lstatSync(destination.path, { throwIfNoEntry: false })) throw new FailedPreconditionError("EDIT_CONFLICT");
      destinationPath = destination?.path ?? "";
      removeTarget = applied.remove;
      data = encodeText(updated, decoded.encoding, decoded.bom, decoded.ending);
      if (data.length > MAX_EDIT_BYTES) throw new InvalidArgumentError("Edit output exceeds 256 KB");
      const outputTag = tagOf(data);
      seenLines = Array.from({ length: linesOf(updated).lines.length }, (_, index) => index + 1);
      metadata = { ...(applied.remove ? { deleted: true } : { tag: outputTag, header: "[" + (destination?.relativePath ?? target.relativePath) + "#" + outputTag + "]" }), path: destination?.relativePath ?? target.relativePath, ops, sha256: createHash("sha256").update(data).digest("hex"), size: data.length, ...(destination ? { movedFrom: target.relativePath } : {}), ...(notice ? { notice } : {}) };
    }
    store.writeIdempotentResult(idempotencyKey, requestHash, unknown, sessionId);
    store.appendEvent("audit." + tool.toLowerCase(), sessionId, {
      toolName: tool, decision: "allowed", outcome: "unknown_outcome", principal: readStringField(request, "principal"),
      capability, capabilityClass: "workspace." + capability, toolCallId, requestHash,
    });
    return null;
  });
  if (admission) return admission;

  let output: Record<string, unknown> = unknown;
  try {
    if (tool === "Edit" && expectedLive && !readRegularFileNoFollow(targetPath, MAX_EDIT_BYTES)?.equals(expectedLive)) throw new Error("EDIT_CONFLICT");
    if (tool === "Edit" && removeTarget) unlinkSync(targetPath);
    else if (tool === "Edit" && destinationPath) {
      const tempPath = join(resolve(destinationPath, ".."), `.tmp-move-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
      let fd: number | null = null;
      try {
        fd = openSync(tempPath, "wx", targetMode);
        writeFileSync(fd, data);
        fchmodSync(fd, targetMode ?? 0o600);
        fsyncSync(fd);
        closeSync(fd);
        fd = null;
        linkSync(tempPath, destinationPath);
        unlinkSync(tempPath);
        const destinationDirectoryFd = openSync(resolve(destinationPath, ".."), "r");
        try { fsyncSync(destinationDirectoryFd); } finally { closeSync(destinationDirectoryFd); }
      } finally {
        if (fd !== null) closeSync(fd);
        try { unlinkSync(tempPath); } catch { /* temporary file may already be linked and removed */ }
      }
      unlinkSync(targetPath);
      const sourceDirectoryFd = openSync(resolve(targetPath, ".."), "r");
      try { fsyncSync(sourceDirectoryFd); } finally { closeSync(sourceDirectoryFd); }
    } else writeFileAtomicNoFollow(targetPath, data, targetMode);
    const completedOutput = result(tool + " completed.");
    Object.assign(completedOutput, metadata);
    completedOutput.content = [
      { kind: "text", text: tool + " completed." },
      { kind: "json", json: canonicalJsonStringify(metadata) },
    ];
    output = store.withImmediateTransaction(() => {
      if (!removeTarget) saveSnapshot(store, sessionId, destinationPath || targetPath, data, seenLines);
      const eventRevision = store.appendEvent("audit." + tool.toLowerCase(), sessionId, {
        toolName: tool, decision: "allowed", outcome: "succeeded", principal: readStringField(request, "principal"),
        capability, capabilityClass: "workspace." + capability, toolCallId, requestHash,
        resultHash: createHash("sha256").update(data).digest("hex"), size: data.length,
      });
      const completed = { ...completedOutput, eventRevision };
      store.db.prepare("UPDATE idempotency SET result_json = ? WHERE session_id = ? AND idempotency_key = ? AND request_hash = ?")
        .run(canonicalJsonStringify(completed), sessionId, idempotencyKey, requestHash);
      return completed;
    });
    if (stagedRegisters) editRegisters.set(sessionId, stagedRegisters);
  } catch {
    output = unknown;
  }
  return output;
}

export const registerWorkspaceMutationModule: HostControlModule = (registry) => {
  registry.registerCapability("workspace.write");
  registry.registerCapability("workspace.edit");
  for (const tool of ["Write", "Edit"] as const) {
    registry.registerTool(tool, (request, context) => {
      try {
        return executeMutation(context.store, request, tool);
      } catch (error) {
        const sessionId = readStringField(request, "sessionId");
        if (sessionId && context.store.queryOne("SELECT 1 FROM sessions WHERE id = ?", sessionId)) {
          const capability = tool === "Write" ? "write" : "edit";
          context.store.withImmediateTransaction(() => context.store.appendEvent("audit." + tool.toLowerCase(), sessionId, {
            toolName: tool,
            decision: "denied",
            outcome: "denied",
            reason: error instanceof Error ? error.message.slice(0, 128) : "operation_failed",
            principal: readStringField(request, "principal"),
            capability,
            capabilityClass: "workspace." + capability,
            toolCallId: readStringField(request, "toolCallId"),
          }));
        }
        throw error;
      }
    });
  }
};

export function clearWorkspaceEditRegisters(sessionId: string): void {
  editRegisters.delete(sessionId);
}
