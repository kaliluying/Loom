const { createReadStream } = require("node:fs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { readNdjsonLines } = require("./ndjson.js");
const { redactValue } = require("./redact.js");

const CODEX_SCAN_FULL_PARSE_MAX_BYTES = 5 * 1024 * 1024;
const CODEX_SCAN_MAX_FILES = 250;
const CODEX_SCAN_HEAD_BYTES = 1024 * 1024;
const CODEX_SCAN_TAIL_BYTES = 256 * 1024;
const MAX_MESSAGES_PER_SESSION = 2000;
const MAX_CONTENT_BYTES = 512 * 1024;
const MAX_TOOL_VALUE_BYTES = 256 * 1024;
const MAX_TITLE_CHARS = 200;
const MAX_EXTERNAL_ID_CHARS = 256;

const CODEX_SYNTHETIC_USER_PREFIXES = [
  "<",
  "# AGENTS.md",
  "# Context from my IDE setup",
  "# In app browser:",
  "# Browser comments:",
  "# Files mentioned by the user:",
  "# Diff comments:",
  "# Selected text:",
  "# Review findings:",
  "You are Codex",
];

function importerContentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

function toIso(value, fallback) {
  if (value !== undefined && value !== null) {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
    console.warn(
      `[agent-migration] ${JSON.stringify({
        event: "session.import.invalid_timestamp",
        data: redactValue({
          fallback: fallback ? "provided" : "import-time",
          value: String(value),
        }),
      })}`,
    );
  }
  return fallback ?? new Date().toISOString();
}

function truncateTitle(text, max = 48) {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!t) return "";
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function clipUtf8(text, maxBytes) {
  const raw = String(text ?? "");
  const encoder = new TextEncoder();
  if (encoder.encode(raw).byteLength <= maxBytes) return raw;
  // Slice conservatively by chars then trim until under byte limit.
  let end = Math.min(raw.length, maxBytes);
  while (end > 0 && encoder.encode(raw.slice(0, end)).byteLength > maxBytes) {
    end = Math.floor(end * 0.85);
  }
  return `${raw.slice(0, Math.max(0, end - 3))}...`;
}

function clampToolJson(value) {
  if (value === undefined) return undefined;
  const trimDepth = (v, depth) => {
    if (depth >= 7) return typeof v === "string" ? clipUtf8(v, 1024) : "[truncated]";
    if (Array.isArray(v)) return v.slice(0, 64).map((entry) => trimDepth(entry, depth + 1));
    if (v && typeof v === "object") {
      const out = {};
      for (const [k, val] of Object.entries(v).slice(0, 64)) {
        out[k] = trimDepth(val, depth + 1);
      }
      return out;
    }
    return v;
  };
  const shaped = trimDepth(value, 1);
  try {
    const serialized = JSON.stringify(shaped);
    if (serialized !== undefined && Buffer.byteLength(serialized, "utf8") <= MAX_TOOL_VALUE_BYTES) {
      return shaped;
    }
    return clipUtf8(serialized ?? String(shaped), MAX_TOOL_VALUE_BYTES - 64);
  } catch {
    return clipUtf8(String(value), MAX_TOOL_VALUE_BYTES - 64);
  }
}

/**
 * Normalize converted session fields to satisfy the Plugin SDK
 * `pi.session.import` contract (monotonic RFC3339 timestamps, bounded message
 * sizes, and valid tool message fields).
 */
function normalizeConvertedSession({ source, externalId, title, projectPath, modelId, providerId, createdAt, updatedAt, messages }) {
  let prevMs = Date.parse(createdAt);
  if (Number.isNaN(prevMs)) prevMs = Date.now();
  const normalizedCreatedAt = new Date(prevMs).toISOString();
  const normalizedMessages = [];

  for (const msg of (messages ?? []).slice(0, MAX_MESSAGES_PER_SESSION)) {
    if (!msg || !["user", "assistant", "tool"].includes(msg.role)) continue;
    let msgMs = Date.parse(msg.createdAt ?? "");
    if (Number.isNaN(msgMs) || msgMs < prevMs) msgMs = prevMs;
    prevMs = msgMs;
    const iso = new Date(msgMs).toISOString();
    const content = clipUtf8(msg.content ?? "", MAX_CONTENT_BYTES);

    if (msg.role === "tool") {
      normalizedMessages.push({
        role: "tool",
        content,
        createdAt: iso,
        toolName: String(msg.toolName || "tool").slice(0, 128),
        toolCallId: String(msg.toolCallId || `call-${normalizedMessages.length + 1}`).slice(0, 128),
        toolStatus: msg.toolStatus === "error" ? "error" : "success",
        ...(msg.toolArgs !== undefined ? { toolArgs: clampToolJson(msg.toolArgs) } : {}),
        ...(msg.toolResult !== undefined ? { toolResult: clampToolJson(msg.toolResult) } : {}),
      });
    } else if (msg.role === "assistant") {
      normalizedMessages.push({
        role: "assistant",
        content,
        createdAt: iso,
        ...(modelId ? { modelId } : {}),
        ...(providerId ? { providerId } : {}),
      });
    } else {
      normalizedMessages.push({
        role: "user",
        content,
        createdAt: iso,
      });
    }
  }

  let updatedMs = Date.parse(updatedAt ?? "");
  if (Number.isNaN(updatedMs) || updatedMs < prevMs) updatedMs = prevMs;
  const safeExternalId = [...String(externalId || "session")].slice(0, MAX_EXTERNAL_ID_CHARS).join("");
  const safeTitle = [...String(title || safeExternalId || "Imported Session")].slice(0, MAX_TITLE_CHARS).join("");

  return {
    source,
    externalId: safeExternalId,
    title: safeTitle,
    projectPath: projectPath ?? null,
    modelId: modelId ?? null,
    providerId: providerId ?? null,
    createdAt: normalizedCreatedAt,
    updatedAt: new Date(updatedMs).toISOString(),
    messages: normalizedMessages,
  };
}

// ---------- Claude Code ----------

async function readClaudeLines(filePath) {
  const raw = await fs.readFile(filePath, "utf8");
  const out = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // skip malformed lines
    }
  }
  return out;
}

function isClaudeConversationLine(line) {
  return (line.type === "user" || line.type === "assistant") && line.isSidechain !== true && !!line.message;
}

function isClaudeSyntheticUserText(text) {
  return text.startsWith("<");
}

async function scanClaudeSessions(homeDir = os.homedir()) {
  const projectsDir = path.join(homeDir, ".claude", "projects");
  let projectDirs = [];
  try {
    projectDirs = await fs.readdir(projectsDir);
  } catch {
    return [];
  }
  const summaries = [];
  for (const dir of projectDirs) {
    const dirPath = path.join(projectsDir, dir);
    let files = [];
    try {
      files = (await fs.readdir(dirPath)).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const file of files) {
      const filePath = path.join(dirPath, file);
      try {
        const lines = await readClaudeLines(filePath);
        const convo = lines.filter(isClaudeConversationLine);
        if (convo.length === 0) continue;
        const firstUser = convo.find((l) => {
          if (l.type !== "user") return false;
          const text = importerContentText(l.message?.content);
          return !!text && !isClaudeSyntheticUserText(text);
        });
        const model = convo.find((l) => l.type === "assistant" && l.message?.model)?.message?.model ?? null;
        summaries.push({
          source: "claude-code",
          externalId: path.basename(file, ".jsonl"),
          title: truncateTitle(importerContentText(firstUser?.message?.content) || "") || path.basename(file, ".jsonl"),
          projectPath: convo[0]?.cwd ?? null,
          model,
          createdAt: toIso(convo[0]?.timestamp),
          updatedAt: toIso(convo[convo.length - 1]?.timestamp),
          messageCount: convo.length,
          filePath,
        });
      } catch {
        // skip unreadable file
      }
    }
  }
  return summaries;
}

async function convertClaudeSession(summary) {
  const lines = (await readClaudeLines(summary.filePath)).filter(isClaudeConversationLine);
  const messages = [];
  const pendingTools = new Map();

  for (const line of lines) {
    const createdAt = toIso(line.timestamp, summary.createdAt);
    const content = line.message?.content;
    const blocks = Array.isArray(content) ? content : null;
    if (line.type === "assistant") {
      const text = importerContentText(content);
      if (text) {
        messages.push({ role: "assistant", content: text, createdAt });
      }
      for (const b of blocks ?? []) {
        if (b && b.type === "tool_use" && b.id) {
          pendingTools.set(b.id, { name: b.name, args: b.input });
        }
      }
    } else if (line.type === "user") {
      const toolResults = (blocks ?? []).filter((b) => b && b.type === "tool_result");
      if (toolResults.length > 0) {
        for (const b of toolResults) {
          const pending = pendingTools.get(b.tool_use_id);
          pendingTools.delete(b.tool_use_id);
          const resultText = typeof b.content === "string" ? b.content : importerContentText(b.content);
          messages.push({
            role: "tool",
            content: resultText,
            createdAt,
            toolName: pending?.name ?? "tool",
            toolCallId: b.tool_use_id,
            toolStatus: b.is_error ? "error" : "success",
            toolArgs: pending?.args,
            toolResult: resultText,
          });
        }
      } else {
        const text = importerContentText(content);
        if (text && !isClaudeSyntheticUserText(text)) {
          messages.push({ role: "user", content: text, createdAt });
        }
      }
    }
  }

  return normalizeConvertedSession({
    source: "claude-code",
    externalId: summary.externalId,
    title: summary.title,
    projectPath: summary.projectPath,
    modelId: summary.model,
    providerId: null,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    messages,
  });
}

// ---------- OpenCode ----------

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function listJsonFiles(dir) {
  try {
    return (await fs.readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }
}

function openCodeStorageDir(homeDir = os.homedir()) {
  return path.join(homeDir, ".local", "share", "opencode", "storage");
}

async function scanOpenCodeSessions(homeDir = os.homedir()) {
  const storageDir = openCodeStorageDir(homeDir);
  const sessionRoot = path.join(storageDir, "session");
  let projectDirs = [];
  try {
    projectDirs = await fs.readdir(sessionRoot);
  } catch {
    return [];
  }
  const summaries = [];
  for (const dir of projectDirs) {
    const dirPath = path.join(sessionRoot, dir);
    let stat;
    try {
      stat = await fs.stat(dirPath);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    for (const file of await listJsonFiles(dirPath)) {
      const session = await readJsonSafe(path.join(dirPath, file));
      if (!session?.id) continue;
      let messageCount = 0;
      try {
        messageCount = (await fs.readdir(path.join(storageDir, "message", session.id))).filter((f) =>
          f.endsWith(".json"),
        ).length;
      } catch {
        continue;
      }
      if (messageCount === 0) continue;
      summaries.push({
        source: "opencode",
        externalId: session.id,
        title: truncateTitle(session.title ?? "") || session.id,
        projectPath: session.directory ?? null,
        model: null,
        createdAt: toIso(session.time?.created),
        updatedAt: toIso(session.time?.updated, toIso(session.time?.created)),
        messageCount,
        filePath: path.join(dirPath, file),
        storageDir,
      });
    }
  }
  return summaries;
}

async function convertOpenCodeSession(summary) {
  const storageDir = summary.storageDir ?? openCodeStorageDir();
  const msgDir = path.join(storageDir, "message", summary.externalId);
  const ocMessages = [];
  for (const file of await listJsonFiles(msgDir)) {
    const msg = await readJsonSafe(path.join(msgDir, file));
    if (msg) ocMessages.push(msg);
  }
  ocMessages.sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0));

  const messages = [];
  let modelId = null;
  let providerId = null;

  for (const msg of ocMessages) {
    if (msg.role === "assistant") {
      modelId = msg.modelID ?? modelId;
      providerId = msg.providerID ?? providerId;
    }
    const createdAt = toIso(msg.time?.created, summary.createdAt);
    const partDir = path.join(storageDir, "part", msg.id);
    const texts = [];
    const toolMessages = [];
    for (const file of await listJsonFiles(partDir)) {
      const part = await readJsonSafe(path.join(partDir, file));
      if (!part) continue;
      if (part.type === "text" && part.text && part.synthetic !== true) {
        texts.push(part.text);
      } else if (part.type === "tool") {
        const output = part.state?.output;
        const outputText = typeof output === "string" ? output : output ? JSON.stringify(output) : "";
        toolMessages.push({
          role: "tool",
          content: outputText,
          createdAt,
          toolName: part.tool ?? "tool",
          toolCallId: part.callID,
          toolStatus: part.state?.status === "error" ? "error" : "success",
          toolArgs: part.state?.input,
          toolResult: outputText,
        });
      }
    }
    const text = texts.join("\n").trim();
    if (text) {
      messages.push({
        role: msg.role === "user" ? "user" : "assistant",
        content: text,
        createdAt,
      });
    }
    messages.push(...toolMessages);
  }

  return normalizeConvertedSession({
    source: "opencode",
    externalId: summary.externalId,
    title: summary.title,
    projectPath: summary.projectPath,
    modelId,
    providerId,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    messages,
  });
}

// ---------- Pi ----------

async function parsePiFile(filePath) {
  let raw;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
  const lines = raw.split("\n").filter((l) => l.trim());
  if (lines.length === 0) return null;
  let header;
  try {
    header = JSON.parse(lines[0]);
  } catch {
    return null;
  }
  if (header.type !== "session" || !header.id) return null;
  const entries = [];
  for (const line of lines.slice(1)) {
    try {
      entries.push(JSON.parse(line));
    } catch {
      // skip malformed lines
    }
  }
  return { header, entries };
}

async function scanPiSessions(homeDir = os.homedir()) {
  const sessionsDir = path.join(homeDir, ".pi", "agent", "sessions");
  let dirs = [];
  try {
    dirs = await fs.readdir(sessionsDir);
  } catch {
    return [];
  }
  const summaries = [];
  for (const dir of dirs) {
    const dirPath = path.join(sessionsDir, dir);
    let files = [];
    try {
      files = (await fs.readdir(dirPath)).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const file of files) {
      const filePath = path.join(dirPath, file);
      const parsed = await parsePiFile(filePath);
      if (!parsed) continue;
      const messageEntries = parsed.entries.filter((e) => e.type === "message");
      if (messageEntries.length === 0) continue;
      const sessionName = parsed.entries
        .filter((e) => e.type === "session_info" && e.name)
        .map((e) => e.name)
        .pop();
      const firstUser = messageEntries.find(
        (e) => e.message?.role === "user" && importerContentText(e.message.content),
      );
      const lastTs = messageEntries[messageEntries.length - 1]?.timestamp ?? parsed.header.timestamp;
      summaries.push({
        source: "pi",
        externalId: parsed.header.id,
        title: truncateTitle(sessionName ?? importerContentText(firstUser?.message?.content) ?? "") || parsed.header.id,
        projectPath: parsed.header.cwd ?? null,
        model: messageEntries.find((e) => e.message?.role === "assistant")?.message?.model ?? null,
        createdAt: toIso(parsed.header.timestamp),
        updatedAt: toIso(lastTs, toIso(parsed.header.timestamp)),
        messageCount: messageEntries.length,
        filePath,
      });
    }
  }
  return summaries;
}

async function convertPiSession(summary) {
  const parsed = await parsePiFile(summary.filePath);
  const messages = [];
  const pendingCalls = new Map();
  let providerId = null;
  let modelId = null;

  for (const entry of parsed?.entries ?? []) {
    if (entry.type !== "message" || !entry.message) continue;
    const msg = entry.message;
    const createdAt = toIso(msg.timestamp ?? entry.timestamp, summary.createdAt);

    if (msg.role === "user") {
      const text = importerContentText(msg.content);
      if (text) {
        messages.push({ role: "user", content: text, createdAt });
      }
    } else if (msg.role === "assistant") {
      providerId = msg.provider ?? providerId;
      modelId = msg.model ?? modelId;
      const text = importerContentText(msg.content);
      if (text) {
        messages.push({ role: "assistant", content: text, createdAt });
      }
      for (const b of Array.isArray(msg.content) ? msg.content : []) {
        if (b && b.type === "toolCall" && b.id) {
          pendingCalls.set(b.id, { name: b.name, args: b.arguments });
        }
      }
    } else if (msg.role === "toolResult" && msg.toolCallId) {
      const pending = pendingCalls.get(msg.toolCallId);
      pendingCalls.delete(msg.toolCallId);
      const resultText = importerContentText(msg.content);
      messages.push({
        role: "tool",
        content: resultText,
        createdAt,
        toolName: msg.toolName ?? pending?.name ?? "tool",
        toolCallId: msg.toolCallId,
        toolStatus: msg.isError ? "error" : "success",
        toolArgs: pending?.args,
        toolResult: resultText,
      });
    }
  }

  return normalizeConvertedSession({
    source: "pi",
    externalId: summary.externalId,
    title: summary.title,
    projectPath: summary.projectPath,
    modelId,
    providerId,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    messages,
  });
}

// ---------- Codex ----------

function readLfJsonl(stream, onLine) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let reader;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      reader?.close();
      stream.off("error", onError);
      stream.off("end", onEnd);
      if (error !== undefined) reject(error);
      else resolve();
    };
    const onError = (error) => finish(error);
    const onEnd = () => finish();
    reader = readNdjsonLines(stream, (line) => {
      try {
        if (onLine(line) === false) finish();
      } catch (error) {
        finish(error);
      }
    });
    stream.once("error", onError);
    stream.once("end", onEnd);
  });
}

function codexItemText(item) {
  if (!Array.isArray(item.content)) return "";
  return item.content
    .filter(
      (c) =>
        c &&
        (c.type === "input_text" || c.type === "output_text" || c.type === "text") &&
        typeof c.text === "string",
    )
    .map((c) => c.text)
    .join("\n")
    .trim();
}

function isCodexSyntheticUserText(text) {
  return CODEX_SYNTHETIC_USER_PREFIXES.some((prefix) => text.startsWith(prefix));
}

async function parseCodexFile(filePath) {
  let raw;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
  const parsed = { externalId: "", cwd: null, startedAt: null, lastAt: null, items: [] };
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (obj.type === "session_meta" && obj.payload) {
      parsed.externalId = obj.payload.id ?? parsed.externalId;
      parsed.cwd = obj.payload.cwd ?? parsed.cwd;
      parsed.startedAt = obj.payload.timestamp ?? obj.timestamp ?? parsed.startedAt;
      continue;
    }
    if (obj.type === "response_item" && obj.payload) {
      parsed.items.push({ item: obj.payload, timestamp: obj.timestamp ?? null });
      if (obj.timestamp) parsed.lastAt = obj.timestamp;
      continue;
    }
    if (!parsed.externalId && obj.id && obj.timestamp && !obj.type) {
      parsed.externalId = obj.id;
      parsed.startedAt = obj.timestamp;
      parsed.cwd = obj.cwd ?? null;
      continue;
    }
    if (obj.type === "message" || obj.type === "function_call" || obj.type === "function_call_output") {
      parsed.items.push({ item: obj, timestamp: obj.timestamp ?? null });
      if (obj.timestamp) parsed.lastAt = obj.timestamp;
    }
  }
  if (!parsed.externalId) parsed.externalId = path.basename(filePath, ".jsonl");
  return parsed.items.length > 0 ? parsed : null;
}

async function listCodexSessionFiles(dir, maxFiles = CODEX_SCAN_MAX_FILES) {
  const out = [];
  let truncated = false;
  const walk = async (currentDir, depth) => {
    let entries = [];
    try {
      entries = await fs.readdir(currentDir);
    } catch {
      return;
    }
    entries.sort().reverse();
    for (const entry of entries) {
      if (out.length >= maxFiles) {
        truncated = true;
        return;
      }
      const full = path.join(currentDir, entry);
      if (entry.endsWith(".jsonl")) {
        out.push(full);
      } else if (depth < 3) {
        await walk(full, depth + 1);
      }
    }
  };
  await walk(dir, 0);
  return { files: out, truncated };
}

function newCodexScanMeta() {
  return {
    externalId: "",
    cwd: null,
    startedAt: null,
    lastAt: null,
    mtimeMs: null,
    itemCount: 0,
    sawItem: false,
    firstUserText: null,
  };
}

function applyCodexLine(line, meta) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (obj.type === "session_meta" && obj.payload) {
    meta.externalId = obj.payload.id ?? meta.externalId;
    meta.cwd = obj.payload.cwd ?? meta.cwd;
    meta.startedAt = obj.payload.timestamp ?? obj.timestamp ?? meta.startedAt;
    return;
  }
  if (obj.type === "response_item" && obj.payload) {
    if (meta.itemCount !== null) meta.itemCount += 1;
    meta.sawItem = true;
    if (obj.timestamp) meta.lastAt = obj.timestamp;
    if (meta.firstUserText === null) {
      const item = obj.payload;
      if (item.type === "message" && item.role === "user") {
        const text = codexItemText(item);
        if (text && !isCodexSyntheticUserText(text)) meta.firstUserText = text;
      }
    }
    return;
  }
  if (!meta.externalId && obj.id && obj.timestamp && !obj.type) {
    meta.externalId = obj.id;
    meta.startedAt = obj.timestamp;
    meta.cwd = obj.cwd ?? null;
    return;
  }
  if (obj.type === "message" || obj.type === "function_call" || obj.type === "function_call_output") {
    if (meta.itemCount !== null) meta.itemCount += 1;
    meta.sawItem = true;
    if (obj.timestamp) meta.lastAt = obj.timestamp;
    if (meta.firstUserText === null && obj.type === "message" && obj.role === "user") {
      const text = codexItemText(obj);
      if (text && !isCodexSyntheticUserText(text)) meta.firstUserText = text;
    }
  }
}

async function readCodexTailTimestamp(handle, size) {
  const start = Math.max(0, size - CODEX_SCAN_TAIL_BYTES);
  const length = size - start;
  const buf = Buffer.alloc(length);
  const read = await handle.read(buf, 0, length, start);
  let from = 0;
  if (start > 0) {
    const firstNewline = buf.indexOf(0x0a);
    if (firstNewline === -1) return null;
    from = firstNewline + 1;
  }
  const text = buf.toString("utf8", from, read.bytesRead);
  let last = null;
  for (const line of text.split("\n")) {
    try {
      const obj = JSON.parse(line);
      if (typeof obj.timestamp === "string" && obj.timestamp) last = obj.timestamp;
    } catch {
      // ignore partial boundary lines
    }
  }
  return last;
}

async function scanLargeCodexFile(filePath, size, handle) {
  const meta = newCodexScanMeta();
  meta.itemCount = null;
  const headLength = Math.min(CODEX_SCAN_HEAD_BYTES, size);
  const headBuf = Buffer.alloc(headLength);
  const head = await handle.read(headBuf, 0, headLength, 0);
  const headLastNewline = headBuf.lastIndexOf(0x0a, head.bytesRead - 1);
  const headBytes = headLastNewline === -1 ? head.bytesRead : headLastNewline + 1;
  for (const line of headBuf.toString("utf8", 0, headBytes).split("\n")) {
    applyCodexLine(line, meta);
  }
  if (meta.firstUserText === null) {
    const stream = createReadStream(filePath, {
      start: headLastNewline === -1 ? 0 : headBytes,
      encoding: "utf8",
    });
    try {
      await readLfJsonl(stream, (line) => {
        applyCodexLine(line, meta);
        if (meta.firstUserText !== null) return false;
      });
    } finally {
      stream.destroy();
    }
  }
  if (meta.startedAt !== null && headBytes < size) {
    const tail = await readCodexTailTimestamp(handle, size);
    if (tail !== null) meta.lastAt = tail;
  }
  if (!meta.sawItem) return null;
  if (!meta.externalId) meta.externalId = path.basename(filePath, ".jsonl");
  return meta;
}

async function scanCodexFile(filePath) {
  let handle;
  let stats;
  try {
    handle = await fs.open(filePath, "r");
    stats = await handle.stat();
  } catch {
    return null;
  }
  try {
    if (stats.size <= CODEX_SCAN_FULL_PARSE_MAX_BYTES) {
      const meta = newCodexScanMeta();
      meta.mtimeMs = stats.mtimeMs;
      const stream = createReadStream(filePath, { encoding: "utf8" });
      try {
        await readLfJsonl(stream, (line) => {
          applyCodexLine(line, meta);
        });
      } finally {
        stream.destroy();
      }
      if (!meta.sawItem) return null;
      if (!meta.externalId) meta.externalId = path.basename(filePath, ".jsonl");
      return meta;
    }
    const meta = await scanLargeCodexFile(filePath, stats.size, handle);
    if (meta) meta.mtimeMs = stats.mtimeMs;
    return meta;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

async function scanCodexSessionsResult(
  dir = path.join(os.homedir(), ".codex", "sessions"),
  maxFiles = CODEX_SCAN_MAX_FILES,
) {
  const { files, truncated } = await listCodexSessionFiles(dir, maxFiles);
  const sessions = [];
  for (const filePath of files) {
    const meta = await scanCodexFile(filePath);
    if (!meta || meta.firstUserText === null) continue;
    const fileTime = toIso(meta.mtimeMs);
    sessions.push({
      source: "codex",
      externalId: meta.externalId,
      title: truncateTitle(meta.firstUserText) || meta.externalId,
      projectPath: meta.cwd,
      model: null,
      createdAt: toIso(meta.startedAt, fileTime),
      updatedAt: toIso(meta.lastAt, toIso(meta.startedAt, fileTime)),
      messageCount: meta.itemCount,
      filePath,
    });
  }
  return { sessions, truncated };
}

async function convertCodexSession(summary) {
  const parsed = await parseCodexFile(summary.filePath);
  const messages = [];
  const pendingCalls = new Map();

  for (const { item, timestamp } of parsed?.items ?? []) {
    const createdAt = toIso(timestamp, summary.createdAt);
    if (item.type === "message") {
      const text = codexItemText(item);
      if (!text || (item.role === "user" && isCodexSyntheticUserText(text))) continue;
      messages.push({
        role: item.role === "user" ? "user" : "assistant",
        content: text,
        createdAt,
      });
    } else if (item.type === "function_call" && item.call_id) {
      let args = item.arguments;
      try {
        args = JSON.parse(item.arguments ?? "");
      } catch {
        // keep raw string
      }
      pendingCalls.set(item.call_id, { name: item.name ?? "tool", args });
    } else if (item.type === "function_call_output" && item.call_id) {
      const pending = pendingCalls.get(item.call_id);
      pendingCalls.delete(item.call_id);
      const output = typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "");
      messages.push({
        role: "tool",
        content: output,
        createdAt,
        toolName: pending?.name ?? "tool",
        toolCallId: item.call_id,
        toolStatus: "success",
        toolArgs: pending?.args,
        toolResult: output,
      });
    }
  }

  return normalizeConvertedSession({
    source: "codex",
    externalId: summary.externalId,
    title: summary.title,
    projectPath: summary.projectPath,
    modelId: summary.model,
    providerId: null,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    messages,
  });
}

async function scanAllSessions({ homeDir = os.homedir(), codexMaxFiles = CODEX_SCAN_MAX_FILES } = {}) {
  const truncated = {};
  const [claude, opencode, codexResult, pi] = await Promise.all([
    scanClaudeSessions(homeDir).catch(() => []),
    scanOpenCodeSessions(homeDir).catch(() => []),
    scanCodexSessionsResult(path.join(homeDir, ".codex", "sessions"), codexMaxFiles).catch(() => ({
      sessions: [],
      truncated: false,
    })),
    scanPiSessions(homeDir).catch(() => []),
  ]);
  if (codexResult.truncated) truncated.codex = codexMaxFiles;
  const sessions = [...claude, ...opencode, ...codexResult.sessions, ...pi].sort((a, b) =>
    a.updatedAt < b.updatedAt ? 1 : -1,
  );
  return { sessions, truncated };
}

async function convertSession(summary) {
  switch (summary?.source) {
    case "claude-code":
      return convertClaudeSession(summary);
    case "opencode":
      return convertOpenCodeSession(summary);
    case "codex":
      return convertCodexSession(summary);
    case "pi":
      return convertPiSession(summary);
    default:
      throw new Error(`unknown import source: ${summary?.source}`);
  }
}

module.exports = {
  CODEX_SCAN_FULL_PARSE_MAX_BYTES,
  CODEX_SCAN_MAX_FILES,
  importerContentText,
  scanAllSessions,
  scanCodexSessionsResult,
  convertSession,
};
