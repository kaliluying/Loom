const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const MAX_SKILL_BYTES = 128 * 1024;
const MAX_CANDIDATES_PER_SOURCE = 128;

function slugify(input) {
  const cleaned = String(input ?? "")
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  return cleaned.slice(0, 64) || "skill";
}

function findUnquotedHash(value) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble) return i;
  }
  return -1;
}

function readFrontmatter(text) {
  const stripped = String(text ?? "").replace(/^\uFEFF/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(stripped);
  if (!match) return { data: {}, body: stripped, ok: false };
  const data = {};
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*#.*$/, "").trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    const hash = findUnquotedHash(value);
    if (hash !== -1) value = value.slice(0, hash).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key) data[key] = value;
  }
  return { data, body: match[2] ?? "", ok: true };
}

async function statSafe(target) {
  try {
    return await fs.stat(target);
  } catch {
    return null;
  }
}

async function listDir(dir) {
  try {
    const entries = await fs.readdir(dir);
    return { entries, exists: true };
  } catch (err) {
    const code = err?.code;
    if (code === "ENOENT") return { entries: [], exists: false };
    return { entries: [], exists: false, error: `${code ?? "ERR"}: ${err?.message ?? String(err)}` };
  }
}

async function readSkillFile(filePath) {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return { text: null, bytes: 0 };
    if (stat.size > MAX_SKILL_BYTES) {
      return { text: null, bytes: stat.size, error: `skill exceeds ${MAX_SKILL_BYTES}B limit` };
    }
    const text = await fs.readFile(filePath, "utf8");
    return { text, bytes: stat.size };
  } catch (err) {
    const code = err?.code;
    if (code === "ENOENT") return { text: null, bytes: 0 };
    return { text: null, bytes: 0, error: `${code ?? "ERR"}: ${err?.message ?? String(err)}` };
  }
}

function extractCandidate(source, sourcePath, rootDir, shape, fallbackId, text, bytes) {
  const warnings = [];
  const parsed = readFrontmatter(text);
  if (!parsed.ok) warnings.push("missing frontmatter");
  if (!parsed.body.trim()) return null;
  const nameRaw = parsed.data.name?.trim() ?? "";
  const description = parsed.data.description?.trim() ?? "";
  if (!nameRaw) warnings.push("frontmatter missing name");
  if (!description) warnings.push("frontmatter missing description");
  const name = nameRaw || fallbackId;
  if (source === "pi-user" || source === "pi-project") {
    warnings.push("already in current registry");
  }
  return {
    source,
    sourcePath,
    rootDir,
    shape,
    id: slugify(nameRaw || fallbackId),
    name,
    description,
    bytes,
    warnings,
  };
}

async function scanDirectory(source, dir) {
  const report = { kind: source, path: dir, exists: false, count: 0 };
  const listing = await listDir(dir);
  if (listing.error) {
    report.error = listing.error;
    return { report, candidates: [] };
  }
  if (!listing.exists) return { report, candidates: [] };
  report.exists = true;

  const candidates = [];
  const errors = [];
  for (const entry of listing.entries.sort()) {
    if (candidates.length >= MAX_CANDIDATES_PER_SOURCE) break;
    const abs = path.join(dir, entry);
    const stat = await statSafe(abs);
    if (!stat) continue;
    if (stat.isFile() && entry.toLowerCase().endsWith(".md")) {
      const fallbackId = entry.replace(/\.md$/i, "");
      const { text, bytes, error } = await readSkillFile(abs);
      if (error) {
        errors.push(`${entry}: ${error}`);
        continue;
      }
      if (text == null) continue;
      const cand = extractCandidate(source, abs, undefined, "file", fallbackId, text, bytes);
      if (cand) candidates.push(cand);
      continue;
    }
    if (stat.isDirectory()) {
      const skillPath = path.join(abs, "SKILL.md");
      const { text, bytes, error } = await readSkillFile(skillPath);
      if (error) {
        errors.push(`${entry}: ${error}`);
        continue;
      }
      if (text == null) continue;
      const cand = extractCandidate(source, skillPath, abs, "dir", entry, text, bytes);
      if (cand) candidates.push(cand);
    }
  }

  const deduped = [];
  const seen = new Set();
  for (const cand of candidates) {
    if (seen.has(cand.id)) continue;
    seen.add(cand.id);
    deduped.push(cand);
  }
  report.count = deduped.length;
  if (errors.length) report.error = errors.join("; ");
  return { report, candidates: deduped };
}

function piUserDir(home, env) {
  const override = env.PI_DESKTOP_AGENTS_DIR;
  if (override && override.trim()) return path.join(override, "skills");
  return path.join(home, ".agents", "skills");
}

async function scanExternalSkills(opts = {}) {
  const home = opts.homeDir ?? os.homedir();
  const env = opts.env ?? process.env;
  const parts = [];

  parts.push(await scanDirectory("claude-user", path.join(home, ".claude", "skills")));
  if (opts.projectPath) {
    parts.push(await scanDirectory("claude-project", path.join(opts.projectPath, ".claude", "skills")));
  }
  parts.push(await scanDirectory("pi-user", piUserDir(home, env)));
  if (opts.projectPath) {
    parts.push(await scanDirectory("pi-project", path.join(opts.projectPath, ".agents", "skills")));
  }

  return {
    candidates: parts.flatMap((p) => p.candidates),
    sources: parts.map((p) => p.report),
  };
}

module.exports = {
  readFrontmatter,
  scanExternalSkills,
};
