const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringList(value) {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry) => typeof entry === "string");
}

function mcpImportId(key, index) {
  const cleaned = String(key ?? "").trim().replace(/[^a-zA-Z0-9_-]/g, "-").replace(/^-+/, "");
  const id = cleaned.slice(0, 64);
  return /^[a-zA-Z]/.test(id) ? id : `server-${index + 1}`;
}

function stringMap(value) {
  if (!isRecord(value)) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
    else if (typeof v === "number" || typeof v === "boolean") out[k] = String(v);
  }
  return out;
}

async function readText(filePath) {
  try {
    return { text: await fs.readFile(filePath, "utf8") };
  } catch (err) {
    const code = err?.code;
    if (code === "ENOENT") return { text: null };
    return { text: null, error: `${code ?? "ERR"}: ${err?.message ?? String(err)}` };
  }
}

function toCandidate(source, sourcePath, rawKey, index, raw) {
  const warnings = [];
  const id = mcpImportId(rawKey, index);
  const label =
    typeof raw.label === "string" && raw.label.trim()
      ? raw.label.trim()
      : typeof raw.name === "string" && raw.name.trim()
        ? raw.name.trim()
        : id;
  const description =
    typeof raw.description === "string" && raw.description.trim() ? raw.description.trim() : undefined;

  const url = typeof raw.url === "string" ? raw.url.trim() : "";
  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  const declared =
    typeof raw.type === "string"
      ? raw.type.toLowerCase()
      : typeof raw.transport === "string"
        ? raw.transport.toLowerCase()
        : "";
  const declaredSse = declared.includes("sse");
  if (declaredSse) warnings.push("declared sse mapped to http");
  const wantsHttp = url ? true : declared.includes("http") || declaredSse;
  const disabled = raw.disabled === true || raw.enabled === false ? true : undefined;

  if (wantsHttp) {
    if (!url) warnings.push("http server missing url");
    else if (!/^https?:\/\//i.test(url)) warnings.push("url is not http(s)");
    return {
      source,
      sourcePath,
      id,
      rawKey,
      label,
      description,
      transport: "http",
      url: url || undefined,
      headers: stringMap(raw.headers),
      disabled,
      warnings,
    };
  }

  if (!command) warnings.push("stdio server missing command");
  return {
    source,
    sourcePath,
    id,
    rawKey,
    label,
    description,
    transport: "stdio",
    command: command || undefined,
    args: stringList(raw.args) ?? [],
    env: stringMap(raw.env) ?? {},
    disabled,
    warnings,
  };
}

function dedupeById(candidates) {
  const seen = new Set();
  const out = [];
  for (const cand of candidates) {
    if (seen.has(cand.id)) continue;
    seen.add(cand.id);
    out.push(cand);
  }
  return out;
}

function scanServerMap(source, sourcePath, map) {
  const collected = [];
  let index = 0;
  for (const [key, value] of Object.entries(map)) {
    if (!isRecord(value)) continue;
    collected.push(toCandidate(source, sourcePath, key, index, value));
    index += 1;
  }
  const deduped = dedupeById(collected);
  return { candidates: deduped, count: deduped.length };
}

function parseJson(text) {
  try {
    return { value: JSON.parse(text) };
  } catch (err) {
    return { value: null, error: `invalid json: ${err.message}` };
  }
}

async function scanJsonMcpServers(source, filePath, container) {
  const report = { kind: source, path: filePath, exists: false, count: 0 };
  const { text, error } = await readText(filePath);
  if (error) {
    report.error = error;
    return { report, candidates: [] };
  }
  if (text == null) return { report, candidates: [] };
  report.exists = true;
  const { value, error: parseErr } = parseJson(text);
  if (parseErr) {
    report.error = parseErr;
    return { report, candidates: [] };
  }
  if (!isRecord(value)) {
    report.error = "root is not an object";
    return { report, candidates: [] };
  }
  const map = container(value);
  if (!map) return { report, candidates: [] };
  const { candidates, count } = scanServerMap(source, filePath, map);
  report.count = count;
  return { report, candidates };
}

function claudeDesktopConfigPath(home, platform, env) {
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  }
  if (platform === "win32") {
    const appdata = env.APPDATA && env.APPDATA.trim() ? env.APPDATA : path.join(home, "AppData", "Roaming");
    return path.join(appdata, "Claude", "claude_desktop_config.json");
  }
  const xdg = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim() ? env.XDG_CONFIG_HOME : path.join(home, ".config");
  return path.join(xdg, "Claude", "claude_desktop_config.json");
}

function opencodeToCandidate(source, sourcePath, rawKey, index, raw) {
  const typeStr = typeof raw.type === "string" ? raw.type.toLowerCase() : "";
  const remote = typeStr === "remote" || typeof raw.url === "string";
  if (remote) {
    return toCandidate(source, sourcePath, rawKey, index, {
      ...raw,
      type: "http",
      url: typeof raw.url === "string" ? raw.url : "",
      headers: raw.headers,
    });
  }
  let command = "";
  let args = [];
  if (Array.isArray(raw.command)) {
    const parts = raw.command.filter((v) => typeof v === "string");
    command = parts[0] ?? "";
    args = parts.slice(1);
  } else if (typeof raw.command === "string") {
    command = raw.command;
    args = stringList(raw.args) ?? [];
  }
  return toCandidate(source, sourcePath, rawKey, index, {
    ...raw,
    type: "stdio",
    command,
    args,
  });
}

function stripInlineComment(value) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble) return value.slice(0, i).trim();
  }
  return value.trim();
}

function splitTopLevel(text) {
  const out = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "[" || ch === "{") depth += 1;
      else if (ch === "]" || ch === "}") depth -= 1;
      else if (ch === "," && depth === 0) {
        out.push(text.slice(start, i));
        start = i + 1;
      }
    }
  }
  const tail = text.slice(start);
  if (tail.trim() || out.length) out.push(tail);
  return out;
}

function parseTomlValue(text) {
  if (!text.length) return "";
  const first = text[0];
  if (first === '"' || first === "'") {
    const end = text.lastIndexOf(first);
    return end > 0 ? text.slice(1, end) : text.slice(1);
  }
  if (first === "[") {
    const end = text.lastIndexOf("]");
    const inner = end > 0 ? text.slice(1, end) : text.slice(1);
    return splitTopLevel(inner).map((chunk) => parseTomlValue(chunk.trim()));
  }
  if (first === "{") {
    const end = text.lastIndexOf("}");
    const inner = end > 0 ? text.slice(1, end) : text.slice(1);
    const obj = {};
    for (const part of splitTopLevel(inner)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const k = trimmed.slice(0, eq).trim().replace(/^["']|["']$/g, "");
      obj[k] = parseTomlValue(trimmed.slice(eq + 1).trim());
    }
    return obj;
  }
  if (text === "true") return true;
  if (text === "false") return false;
  if (/^-?\d+$/.test(text)) return Number(text);
  return text;
}

function parseCodexMcpToml(text) {
  const result = {};
  const lines = text.split(/\r?\n/);
  let current = null;
  for (const raw of lines) {
    const line = raw.replace(/^\uFEFF/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section) {
      const match = /^mcp_servers\.(.+)$/.exec(section[1].trim());
      if (match) {
        const id = match[1].replace(/^["']|["']$/g, "").trim();
        current = {};
        result[id] = current;
      } else {
        current = null;
      }
      continue;
    }
    if (!current) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = stripInlineComment(line.slice(eq + 1).trim());
    current[key] = parseTomlValue(value);
  }
  return result;
}

async function scanExternalMcp(opts = {}) {
  const home = opts.homeDir ?? os.homedir();
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;

  const [claudeDesktop, claudeCode, cursorGlobal, opencode, codex] = await Promise.all([
    scanJsonMcpServers(
      "claude-desktop",
      claudeDesktopConfigPath(home, platform, env),
      (root) => (isRecord(root.mcpServers) ? root.mcpServers : null),
    ),
    (async () => {
      const legacyPath = path.join(home, ".claude.json");
      const settingsPath = path.join(home, ".claude", "settings.json");
      const [legacy, settings] = await Promise.all([
        scanJsonMcpServers("claude-code", legacyPath, (root) =>
          isRecord(root.mcpServers) ? root.mcpServers : null,
        ),
        scanJsonMcpServers("claude-code", settingsPath, (root) =>
          isRecord(root.mcpServers) ? root.mcpServers : null,
        ),
      ]);
      const merged = new Map();
      for (const cand of legacy.candidates) merged.set(cand.id, cand);
      for (const cand of settings.candidates) merged.set(cand.id, cand);
      return { reports: [legacy.report, settings.report], candidates: [...merged.values()] };
    })(),
    scanJsonMcpServers("cursor-global", path.join(home, ".cursor", "mcp.json"), (root) =>
      isRecord(root.mcpServers) ? root.mcpServers : null,
    ),
    (async () => {
      const xdg = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim() ? env.XDG_CONFIG_HOME : path.join(home, ".config");
      const primary = path.join(xdg, "opencode", "opencode.json");
      const fallback = path.join(home, ".opencode.json");
      const { text: primaryText, error: primaryErr } = await readText(primary);
      const chosenPath = primaryText != null || primaryErr ? primary : fallback;
      const report = { kind: "opencode", path: chosenPath, exists: false, count: 0 };
      let text = primaryText;
      let err = primaryErr;
      if (primaryText == null && !primaryErr) {
        const second = await readText(fallback);
        text = second.text;
        err = second.error;
      }
      if (err) {
        report.error = err;
        return { report, candidates: [] };
      }
      if (text == null) return { report, candidates: [] };
      report.exists = true;
      const { value, error: parseErr } = parseJson(text);
      if (parseErr) {
        report.error = parseErr;
        return { report, candidates: [] };
      }
      if (!isRecord(value)) {
        report.error = "root is not an object";
        return { report, candidates: [] };
      }
      const container = isRecord(value.mcp) ? value.mcp : null;
      if (!container) return { report, candidates: [] };
      const collected = [];
      let index = 0;
      for (const [key, raw] of Object.entries(container)) {
        if (!isRecord(raw)) continue;
        collected.push(opencodeToCandidate("opencode", chosenPath, key, index, raw));
        index += 1;
      }
      const deduped = dedupeById(collected);
      report.count = deduped.length;
      return { report, candidates: deduped };
    })(),
    (async () => {
      const filePath = path.join(home, ".codex", "config.toml");
      const report = { kind: "codex", path: filePath, exists: false, count: 0 };
      const { text, error } = await readText(filePath);
      if (error) {
        report.error = error;
        return { report, candidates: [] };
      }
      if (text == null) return { report, candidates: [] };
      report.exists = true;
      let parsed;
      try {
        parsed = parseCodexMcpToml(text);
      } catch (err) {
        report.error = `toml parse failed: ${err.message}`;
        return { report, candidates: [] };
      }
      const collected = [];
      let index = 0;
      for (const [key, raw] of Object.entries(parsed)) {
        collected.push(toCandidate("codex", filePath, key, index, raw));
        index += 1;
      }
      const deduped = dedupeById(collected);
      report.count = deduped.length;
      return { report, candidates: deduped };
    })(),
  ]);

  const chatgpt = {
    report: { kind: "chatgpt-desktop", path: "", exists: false, count: 0 },
    candidates: [],
  };

  const parts = [
    { reports: [claudeDesktop.report], candidates: claudeDesktop.candidates },
    { reports: claudeCode.reports, candidates: claudeCode.candidates },
    { reports: [cursorGlobal.report], candidates: cursorGlobal.candidates },
    { reports: [opencode.report], candidates: opencode.candidates },
    { reports: [codex.report], candidates: codex.candidates },
    { reports: [chatgpt.report], candidates: chatgpt.candidates },
  ];

  if (opts.projectPath) {
    const cursorProject = await scanJsonMcpServers(
      "cursor-project",
      path.join(opts.projectPath, ".cursor", "mcp.json"),
      (root) => (isRecord(root.mcpServers) ? root.mcpServers : null),
    );
    parts.push({ reports: [cursorProject.report], candidates: cursorProject.candidates });
  }

  return {
    candidates: parts.flatMap((p) => p.candidates),
    sources: parts.flatMap((p) => p.reports),
  };
}

module.exports = {
  parseCodexMcpToml,
  scanExternalMcp,
};
