import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { FailedPreconditionError, InvalidArgumentError, PermissionDeniedError } from "./errors.js";
import { canonicalJsonStringify, parseStrictJson } from "./json.js";
import { isWithinDir, readRegularFileNoFollow } from "./path-safety.js";
import { resolveRipgrepBinary } from "./ripgrep.js";
import { readNumberField, readStringField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { readString, type NodeHostStore } from "./store.js";
import { verifyTurnLeaseLocked } from "./turn-leases.js";
import {
  IGNORED_DIRS,
  disposeWorkspaceSearchIndex,
  getIndexedWorkspaceEntries,
  invalidateWorkspaceSearchIndex,
  isDefaultIgnoredRelPath,
  isSensitivePath,
  peekIndexedWorkspaceEntries,
  type IndexedWorkspaceFile,
} from "./workspace-search-index.js";
import {
  buildRepoMap,
  disposeRepoMapIndex,
  getOrBuildRepoMapIndex,
  invalidateRepoMapIndex,
  searchSymbols,
} from "./repo-map-index.js";

export {
  disposeRepoMapIndex,
  disposeWorkspaceSearchIndex,
  invalidateRepoMapIndex,
  invalidateWorkspaceSearchIndex,
  isSensitivePath,
};

const SEARCH_TIMEOUT_MS = 10_000;
const GLOB_DEFAULT_LIMIT = 100;
const GLOB_MAX_LIMIT = 1_000;
const GREP_MAX_MATCHES = 4_000;
const GREP_MAX_LINE_LENGTH = 16_384;
const GREP_MAX_SCANNED_BYTES = 16 * 1024 * 1024;
const GREP_MAX_FILE_BYTES = 4 * 1024 * 1024;
const GREP_MAX_SCANNED_LINES = 200_000;
export const SMALL_REPO_GREP_MAX_FILES = 150;
export const SMALL_REPO_GREP_MAX_BYTES = 2 * 1024 * 1024;

type GrepMatch = { path: string; line: number; text: string };
type GlobMatcher = { expression: RegExp; matchesBasename: boolean };

export type WorkspaceSearchOptions = {
  /** Override the ripgrep executable name/path (useful for fallback testing). */
  rgBinary?: string;
  /** Force skipping the ripgrep fast path and use async indexed traversal. */
  disableRipgrep?: boolean;
  signal?: AbortSignal;
};

function matcher(pattern: string): RegExp {
  if (pattern.length > 4096) throw new InvalidArgumentError("pattern exceeds 4096 characters");
  let source = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i]!;
    if (c === "*" && pattern[i + 1] === "*") {
      source += pattern[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += pattern[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") source += "[^/]*";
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
    pending.push(
      ...choices.map((choice) => candidate.slice(0, opening) + choice + candidate.slice(closing + 1)),
    );
  }
  return expanded;
}

function compileGlob(pattern: string): GlobMatcher[] {
  return alternatives(pattern).map((alternative) => ({
    expression: matcher(alternative),
    matchesBasename: !alternative.includes("/"),
  }));
}

function globMatches(patterns: GlobMatcher[], path: string): boolean {
  const basename = path.split("/").at(-1) || path;
  return patterns.some(
    ({ expression, matchesBasename }) =>
      expression.test(path) || (matchesBasename && expression.test(basename)),
  );
}

function authorize(store: NodeHostStore, request: unknown): string {
  const sessionId = readStringField(request, "sessionId");
  const session = store.queryOne(
    "SELECT project_root, mode FROM sessions WHERE id = ? AND status = 'active'",
    sessionId,
  );
  if (!session) throw new FailedPreconditionError("SESSION_NOT_ACTIVE");
  if (
    (readStringField(request, "principal") || "agent-runtime") !== "agent-runtime" ||
    readString(session, "mode") !== "agent"
  ) {
    throw new PermissionDeniedError("invalid tool principal");
  }
  store.withImmediateTransaction(() => {
    const lease = verifyTurnLeaseLocked(store, {
      sessionId,
      turnId: readStringField(request, "turnId"),
      runtimeGeneration: readNumberField(request, "runtimeGeneration"),
      owner: readStringField(request, "owner"),
      leaseToken: readStringField(request, "leaseToken"),
      forbidTaskTurn: true,
    });
    if (!lease.ok) throw lease.error;
    if (
      !store.queryOne(
        "SELECT 1 FROM capability_grants WHERE session_id = ? AND capability = 'read' AND capability_class = 'workspace.read' AND revoked = 0 LIMIT 1",
        sessionId,
      )
    ) {
      throw new PermissionDeniedError("workspace.read capability is not granted");
    }
  });
  return readString(session, "project_root");
}

function stripTrailingNewline(value: string): string {
  if (value.endsWith("\r\n")) return value.slice(0, -2);
  if (value.endsWith("\n") || value.endsWith("\r")) return value.slice(0, -1);
  return value;
}

type RgJsonEvent = {
  type?: string;
  data?: {
    path?: { text?: string };
    line_number?: number;
    lines?: { text?: string };
  };
};

async function tryRipgrepSearch(params: {
  canonicalRoot: string;
  canonicalStart: string;
  pattern: string;
  caseInsensitive: boolean;
  ignoreDefaults: boolean;
  include: GlobMatcher[] | null;
  deadline: number;
  rgBinary: string;
  signal?: AbortSignal;
}): Promise<{ matches: GrepMatch[]; truncated: boolean } | null> {
  if (Date.now() > params.deadline || params.signal?.aborted) return null;

  const args = [
    "--json",
    "--no-follow",
    "--no-messages",
    "--hidden",
    "--max-columns",
    String(GREP_MAX_LINE_LENGTH),
    "--max-columns-preview",
  ];
  if (params.caseInsensitive) args.push("-i");
  if (params.ignoreDefaults) {
    for (const ignoredDir of IGNORED_DIRS) {
      args.push("--glob", `!${ignoredDir}/**`);
    }
    args.push("--glob", "!*.log");
  } else {
    args.push("--no-ignore");
  }
  args.push("-e", params.pattern, "--", params.canonicalStart);

  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(params.rgBinary, args, {
        cwd: params.canonicalStart,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      resolvePromise(null);
      return;
    }

    const matches: GrepMatch[] = [];
    const verifiedRegularFiles = new Map<string, boolean>();
    let truncated = false;
    let failed = false;
    let settled = false;
    let remainder = "";
    let pendingChecks: Promise<void> = Promise.resolve();
    let killedForLimit = false;

    const finish = (result: { matches: GrepMatch[]; truncated: boolean } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      resolvePromise(result);
    };

    const killChild = () => {
      try {
        child.stdout.pause();
        child.stdout.removeAllListeners("data");
      } catch {
        // ignore
      }
      if (child.pid && process.platform !== "win32") {
        try {
          process.kill(-child.pid, "SIGTERM");
          return;
        } catch {
          // fall through to direct kill
        }
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    };

    const remainingMs = Math.max(1, params.deadline - Date.now());
    const timer = setTimeout(() => {
      failed = true;
      killChild();
      finish(null);
    }, remainingMs);
    timer.unref?.();

    const onAbort = () => {
      failed = true;
      killChild();
      finish(null);
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });

    const processLine = async (rawLine: string): Promise<void> => {
      if (!rawLine || failed || killedForLimit) return;
      let event: RgJsonEvent;
      try {
        event = parseStrictJson(rawLine) as RgJsonEvent;
      } catch {
        failed = true;
        killChild();
        return;
      }
      if (event.type !== "match") return;
      const rawPath = event.data?.path?.text;
      const lineNumber = event.data?.line_number;
      const rawText = event.data?.lines?.text;
      if (typeof rawPath !== "string" || typeof lineNumber !== "number" || typeof rawText !== "string") {
        return;
      }
      const absPath = resolve(params.canonicalStart, rawPath);
      if (!isWithinDir(params.canonicalRoot, absPath)) return;
      if (isSensitivePath(absPath)) return;
      const relToRoot = relative(params.canonicalRoot, absPath).split(sep).join("/");
      if (params.ignoreDefaults && isDefaultIgnoredRelPath(relToRoot)) return;
      if (params.include) {
        const relToStart = relative(params.canonicalStart, absPath).split(sep).join("/");
        if (!globMatches(params.include, relToStart)) return;
      }

      let isRegular = verifiedRegularFiles.get(absPath);
      if (isRegular === undefined) {
        try {
          const info = await lstat(absPath);
          isRegular = !info.isSymbolicLink() && info.isFile();
        } catch {
          isRegular = false;
        }
        verifiedRegularFiles.set(absPath, isRegular);
      }
      if (!isRegular) return;

      if (matches.length >= GREP_MAX_MATCHES) {
        truncated = true;
        killedForLimit = true;
        killChild();
        return;
      }
      matches.push({
        path: relToRoot,
        line: lineNumber,
        text: stripTrailingNewline(rawText).slice(0, GREP_MAX_LINE_LENGTH),
      });
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (failed || killedForLimit) return;
      const combined = remainder + chunk;
      const lines = combined.split("\n");
      remainder = lines.pop() ?? "";
      for (const line of lines) {
        pendingChecks = pendingChecks.then(() => processLine(line));
      }
    });

    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (remainder && !failed && !killedForLimit) {
        const tail = remainder;
        remainder = "";
        pendingChecks = pendingChecks.then(() => processLine(tail));
      }
      void pendingChecks.then(() => {
        if (failed) {
          finish(null);
          return;
        }
        if (killedForLimit || code === 0 || code === 1) {
          finish({ matches, truncated });
          return;
        }
        // Exit code >= 2 (e.g., regex syntax difference or I/O error): fall back cleanly.
        finish(null);
      });
    });
  });
}

function isSimpleCompatibleRegex(pattern: string): boolean {
  // Reject syntax where JavaScript RegExp and ripgrep (Rust regex) diverge:
  // backreferences (\1-\9), lookarounds, inline flags, and Unicode property escapes.
  let escaped = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (escaped) {
      if ((ch >= "1" && ch <= "9") || ch === "p" || ch === "P") return false;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "(" && pattern[i + 1] === "?") {
      const next = pattern[i + 2];
      // Allow non-capturing groups (?:...) only; reject lookarounds and inline flags.
      if (next !== ":") return false;
    }
  }
  return true;
}

function scanFileBuffer(
  fileRel: string,
  bytes: Buffer,
  expression: RegExp,
  matches: GrepMatch[],
  scannedLinesRef: { count: number },
): boolean {
  if (bytes.includes(0)) return false;
  let truncated = false;
  const text = bytes.toString("utf8");
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines.at(-1) === "" && text.endsWith("\n")) {
    lines.pop();
  }
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (scannedLinesRef.count >= GREP_MAX_SCANNED_LINES) {
      truncated = true;
      break;
    }
    scannedLinesRef.count += 1;
    expression.lastIndex = 0;
    if (expression.test(line)) {
      if (matches.length < GREP_MAX_MATCHES) {
        matches.push({ path: fileRel, line: index + 1, text: line.slice(0, GREP_MAX_LINE_LENGTH) });
      } else {
        truncated = true;
        break;
      }
    }
  }
  return truncated;
}

function grepFromIndexedEntries(params: {
  canonicalRoot: string;
  canonicalStart: string;
  entries: IndexedWorkspaceFile[];
  include: GlobMatcher[] | null;
  expression: RegExp;
  deadline: number;
  signal?: AbortSignal;
}): { matches: GrepMatch[]; truncated: boolean } {
  const matches: GrepMatch[] = [];
  const scannedLinesRef = { count: 0 };
  let scannedBytes = 0;
  let truncated = false;

  for (const entry of params.entries) {
    if (params.signal?.aborted) throw new FailedPreconditionError("SEARCH_CANCELLED");
    if (Date.now() > params.deadline) throw new FailedPreconditionError("SEARCH_TIMEOUT");
    if (!isWithinDir(params.canonicalRoot, entry.full) || isSensitivePath(entry.full)) continue;
    if (params.include) {
      const relToStart = relative(params.canonicalStart, entry.full).split(sep).join("/");
      if (!globMatches(params.include, relToStart)) continue;
    }
    if (scannedBytes >= GREP_MAX_SCANNED_BYTES) {
      truncated = true;
      break;
    }
    const maxBytes = Math.min(GREP_MAX_FILE_BYTES, GREP_MAX_SCANNED_BYTES - scannedBytes);
    try {
      const bytes = readRegularFileNoFollow(entry.full, maxBytes);
      if (!bytes) continue;
      scannedBytes += bytes.length;
      if (scanFileBuffer(entry.rel, bytes, params.expression, matches, scannedLinesRef)) {
        truncated = true;
        break;
      }
    } catch {
      continue;
    }
  }
  return { matches, truncated };
}

function trySmallRepoIndexedGrep(params: {
  canonicalRoot: string;
  canonicalStart: string;
  ignoreDefaults: boolean;
  include: GlobMatcher[] | null;
  pattern: string;
  expression: RegExp;
  deadline: number;
  signal?: AbortSignal;
}): { matches: GrepMatch[]; truncated: boolean } | null {
  if (!isSimpleCompatibleRegex(params.pattern)) return null;
  const cached = peekIndexedWorkspaceEntries({
    canonicalRoot: params.canonicalRoot,
    scanRoot: params.canonicalStart,
    ignoreDefaults: params.ignoreDefaults,
  });
  if (!cached) return null;

  const candidates = params.include
    ? cached.filter((entry) =>
        globMatches(params.include!, relative(params.canonicalStart, entry.full).split(sep).join("/")),
      )
    : cached;
  if (candidates.length > SMALL_REPO_GREP_MAX_FILES) return null;

  let estimatedBytes = 0;
  for (const entry of candidates) {
    estimatedBytes += entry.size;
    if (estimatedBytes > SMALL_REPO_GREP_MAX_BYTES) return null;
  }

  return grepFromIndexedEntries({
    canonicalRoot: params.canonicalRoot,
    canonicalStart: params.canonicalStart,
    entries: candidates,
    include: null,
    expression: params.expression,
    deadline: params.deadline,
    signal: params.signal,
  });
}

async function grepWithAsyncIndex(params: {
  canonicalRoot: string;
  canonicalStart: string;
  ignoreDefaults: boolean;
  include: GlobMatcher[] | null;
  expression: RegExp;
  deadline: number;
  signal?: AbortSignal;
}): Promise<{ matches: GrepMatch[]; truncated: boolean }> {
  const entries = await getIndexedWorkspaceEntries({
    canonicalRoot: params.canonicalRoot,
    scanRoot: params.canonicalStart,
    ignoreDefaults: params.ignoreDefaults,
    deadline: params.deadline,
    signal: params.signal,
  });
  return grepFromIndexedEntries({
    canonicalRoot: params.canonicalRoot,
    canonicalStart: params.canonicalStart,
    entries,
    include: params.include,
    expression: params.expression,
    deadline: params.deadline,
    signal: params.signal,
  });
}

export async function executeWorkspaceSearch(
  store: NodeHostStore,
  request: unknown,
  options: WorkspaceSearchOptions = {},
): Promise<Record<string, unknown>> {
  const root = resolve(authorize(store, request));
  const tool = readStringField(request, "toolName");
  const args = parseStrictJson(readStringField(request, "argsJson"));
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new InvalidArgumentError("tool arguments must be an object");
  }
  const input = args as Record<string, unknown>;
  if (input.path !== undefined && (typeof input.path !== "string" || !input.path || input.path.includes("\0"))) {
    throw new InvalidArgumentError("path must be a non-empty string");
  }
  const requestedStart = resolve(root, typeof input.path === "string" ? input.path : ".");
  const contained = relative(root, requestedStart);
  if (isAbsolute(contained) || contained === ".." || contained.startsWith(".." + sep)) {
    throw new PermissionDeniedError("search path escapes workspace");
  }
  const canonicalRoot = realpathSync(root);
  const canonicalStart = realpathSync(requestedStart);
  const canonicalRelative = relative(canonicalRoot, canonicalStart);
  if (isAbsolute(canonicalRelative) || canonicalRelative === ".." || canonicalRelative.startsWith(".." + sep)) {
    throw new PermissionDeniedError("search path escapes workspace");
  }
  const startStat = await lstat(canonicalStart);
  if (!startStat.isDirectory() && !(tool === "Grep" && startStat.isFile())) {
    throw new InvalidArgumentError("path must be a directory or file");
  }
  if (isSensitivePath(canonicalStart)) {
    throw new PermissionDeniedError("path is blocked by workspace policy");
  }

  const deadline = Date.now() + SEARCH_TIMEOUT_MS;
  const ignoreDefaults = input.path === undefined;

  if (tool === "Glob") {
    const pattern = typeof input.pattern === "string" && input.pattern ? input.pattern : "**/*";
    const patterns = compileGlob(pattern);
    const entries = await getIndexedWorkspaceEntries({
      canonicalRoot,
      scanRoot: canonicalStart,
      ignoreDefaults,
      deadline,
      signal: options.signal,
    });
    const found: string[] = [];
    for (const entry of entries) {
      const relToStart = relative(canonicalStart, entry.full).split(sep).join("/");
      if (globMatches(patterns, relToStart)) found.push(entry.rel);
    }
    const limit =
      Number.isInteger(input.limit) && Number(input.limit) > 0
        ? Math.min(GLOB_MAX_LIMIT, Number(input.limit))
        : GLOB_DEFAULT_LIMIT;
    const matches = found.slice(0, limit);
    return {
      status: "succeeded",
      matches,
      count: matches.length,
      truncated: found.length > matches.length,
      content: [{ kind: "text", text: matches.join("\n") }],
    };
  }

  if (tool === "RepoMap") {
    const index = await getOrBuildRepoMapIndex({
      canonicalRoot,
      ignoreDefaults: true,
      deadline,
      signal: options.signal,
    });
    const focusFiles = Array.isArray(input.focusFiles)
      ? input.focusFiles.filter((item): item is string => typeof item === "string" && item.length > 0)
      : undefined;
    const mapped = buildRepoMap(index, {
      canonicalRoot,
      canonicalStart,
      maxChars: typeof input.maxChars === "number" ? input.maxChars : undefined,
      maxTokens: typeof input.maxTokens === "number" ? input.maxTokens : undefined,
      focusFiles,
      query: typeof input.query === "string" ? input.query : undefined,
    });
    return {
      status: "succeeded",
      count: mapped.filesIncluded,
      symbolsIncluded: mapped.symbolsIncluded,
      totalIndexedFiles: mapped.totalIndexedFiles,
      totalIndexedSymbols: mapped.totalIndexedSymbols,
      truncated: mapped.truncated,
      content: [{ kind: "text", text: mapped.text }],
    };
  }

  if (tool === "SymbolSearch") {
    const query = typeof input.query === "string" ? input.query.trim() : "";
    if (!query) throw new InvalidArgumentError("query required");
    const index = await getOrBuildRepoMapIndex({
      canonicalRoot,
      ignoreDefaults: true,
      deadline,
      signal: options.signal,
    });
    const result = searchSymbols(index, {
      canonicalRoot,
      canonicalStart,
      query,
      kind: typeof input.kind === "string" ? input.kind : undefined,
      limit: typeof input.limit === "number" ? input.limit : undefined,
    });
    return {
      status: "succeeded",
      matches: result.matches,
      count: result.matches.length,
      totalMatches: result.totalMatches,
      truncated: result.truncated,
      content: [{ kind: "text", text: result.text }],
    };
  }

  if (tool !== "Grep") throw new FailedPreconditionError("unsupported workspace tool");
  const pattern = typeof input.pattern === "string" ? input.pattern : "";
  if (!pattern) throw new InvalidArgumentError("pattern required");
  const include = typeof input.include === "string" && input.include ? compileGlob(input.include) : null;
  const caseInsensitive = input.caseInsensitive === true;
  let expression: RegExp;
  try {
    expression = new RegExp(pattern, caseInsensitive ? "i" : "");
  } catch {
    throw new InvalidArgumentError("invalid regular expression");
  }

  if (startStat.isFile()) {
    const fileRel = relative(canonicalRoot, canonicalStart).split(sep).join("/");
    const matches: GrepMatch[] = [];
    let truncated = false;
    const bytes = readRegularFileNoFollow(canonicalStart, GREP_MAX_FILE_BYTES);
    if (bytes) {
      truncated = scanFileBuffer(fileRel, bytes, expression, matches, { count: 0 });
    }
    return {
      status: "succeeded",
      matches,
      count: matches.length,
      truncated,
      content: [{ kind: "text", text: matches.map((item) => `${item.path}:${item.line}:${item.text}`).join("\n") }],
    };
  }

  const smallRepoResult =
    !options.rgBinary
      ? trySmallRepoIndexedGrep({
          canonicalRoot,
          canonicalStart,
          ignoreDefaults,
          include,
          pattern,
          expression,
          deadline,
          signal: options.signal,
        })
      : null;

  if (smallRepoResult) {
    const { matches, truncated } = smallRepoResult;
    return {
      status: "succeeded",
      matches,
      count: matches.length,
      truncated,
      content: [{ kind: "text", text: matches.map((item) => `${item.path}:${item.line}:${item.text}`).join("\n") }],
    };
  }

  const rgResolution = resolveRipgrepBinary({
    disableRipgrep: options.disableRipgrep,
    explicitBinary: options.rgBinary,
  });

  const rgResult = rgResolution.path
    ? await tryRipgrepSearch({
        canonicalRoot,
        canonicalStart,
        pattern,
        caseInsensitive,
        ignoreDefaults,
        include,
        deadline,
        rgBinary: rgResolution.path,
        signal: options.signal,
      })
    : null;

  const { matches, truncated } =
    rgResult ??
    (await grepWithAsyncIndex({
      canonicalRoot,
      canonicalStart,
      ignoreDefaults,
      include,
      expression,
      deadline,
      signal: options.signal,
    }));

  return {
    status: "succeeded",
    matches,
    count: matches.length,
    truncated,
    content: [{ kind: "text", text: matches.map((item) => `${item.path}:${item.line}:${item.text}`).join("\n") }],
  };
}

export const registerWorkspaceSearchModule: HostControlModule = (registry, context) => {
  context.store.registerCloseHook(() => {
    disposeWorkspaceSearchIndex();
    disposeRepoMapIndex();
  });
  registry.registerCapability("workspace.read");
  for (const tool of ["Glob", "Grep", "RepoMap", "SymbolSearch"]) {
    registry.registerTool(tool, async (request, context, rpc) => {
      const result = await executeWorkspaceSearch(context.store, request, { signal: rpc?.signal });
      const sessionId = readStringField(request, "sessionId");
      const toolName = readStringField(request, "toolName");
      const eventRevision = context.store.withImmediateTransaction(() =>
        context.store.appendEvent("audit.read", sessionId, {
          toolName,
          decision: "allowed",
          outcome: "succeeded",
          principal: readStringField(request, "principal"),
          toolCallId: readStringField(request, "toolCallId"),
          count: result.count,
        }),
      );
      const content = result.content as Array<{ kind: string; text?: string }>;
      return {
        status: result.status,
        content: content.map((item) => ({ kind: item.kind, text: item.text || "", json: "" })),
        truncated: result.truncated,
        eventRevision,
        resultHash: createHash("sha256").update(canonicalJsonStringify(result)).digest("hex"),
        errorCode: "",
      };
    });
  }
};
