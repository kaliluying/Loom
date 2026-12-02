/**
 * Official Agent Migration plugin (`loom.agent-migration`).
 *
 * Moves external AI-tool session, provider, MCP, and skill migration out of
 * desktop Core into an on-demand plugin governed by `session.import`,
 * `project.create`, and `config.import`.
 */
const fs = require("node:fs/promises");
const { scanAllSessions, convertSession } = require("./lib/sessions.js");
const { scanModelConfigs, publicModelConfigCandidate } = require("./lib/model-configs.js");
const { scanExternalMcp } = require("./lib/mcp.js");
const { scanExternalSkills } = require("./lib/skills.js");

const COMMAND_ID = "migration.open";
const MAX_IMPORT_BATCH = 64;

const SESSION_CONSENT_SOURCES = ["claude-code", "codex", "opencode", "pi"];
const MODEL_CONSENT_SOURCES = ["cc-switch", "claude-code", "opencode", "codex", "pi"];
const MCP_CONSENT_SOURCES = [
  "claude-desktop",
  "claude-code",
  "cursor",
  "codex",
  "opencode",
  "chatgpt-desktop",
];
const SKILL_CONSENT_SOURCES = ["claude-code", "pi"];

let scannedSessions = new Map();
let scannedModels = new Map();
let scannedMcp = new Map();
let scannedSkills = new Map();

function clearCaches() {
  scannedSessions = new Map();
  scannedModels = new Map();
  scannedMcp = new Map();
  scannedSkills = new Map();
}

function sessionKey(source, externalId) {
  return `${String(source ?? "")}:${String(externalId ?? "")}`;
}

function modelKey(source, externalId) {
  return `${String(source ?? "")}:${String(externalId ?? "")}`;
}

function itemKey(source, id) {
  return `${String(source ?? "")}:${String(id ?? "")}`;
}

async function isExistingDirectory(dirPath) {
  if (typeof dirPath !== "string" || !dirPath.trim()) return false;
  try {
    return (await fs.stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function resolveProjectId(projectPath, cache) {
  if (!projectPath || !(await isExistingDirectory(projectPath))) return undefined;
  if (cache.has(projectPath)) return cache.get(projectPath);
  try {
    const created = await pi.project.create({ path: projectPath });
    const id = typeof created?.projectId === "number" ? created.projectId : undefined;
    cache.set(projectPath, id);
    return id;
  } catch {
    cache.set(projectPath, undefined);
    return undefined;
  }
}

async function onLoad() {
  await pi.commands.register({
    id: COMMAND_ID,
    title: "Agent Migration: Open Importer",
    keywords: ["import", "migrate", "claude", "codex", "opencode", "pi", "cursor"],
    run: async () => {
      await pi.ui.openPanel();
    },
  });
}

async function onUnload() {
  clearCaches();
  await pi.commands.unregister(COMMAND_ID).catch(() => undefined);
}

async function handleScanSessions() {
  const consent = await pi.migration.requestExternalScanConsent({
    sources: SESSION_CONSENT_SOURCES,
  });
  if (!consent?.granted) {
    return { denied: true, sessions: [], truncated: {} };
  }
  const { sessions, truncated } = await scanAllSessions();
  scannedSessions = new Map(sessions.map((s) => [sessionKey(s.source, s.externalId), s]));
  return {
    denied: false,
    sessions: sessions.map(({ filePath: _filePath, storageDir: _storageDir, ...rest }) => rest),
    truncated,
  };
}

async function handleImportSessions(payload) {
  const items = Array.isArray(payload?.items) ? payload.items : [];
  let imported = 0;
  let skipped = 0;
  let failed = 0;
  const projectCache = new Map();

  for (const selection of items) {
    const summary = scannedSessions.get(sessionKey(selection?.source, selection?.externalId));
    if (!summary) {
      failed += 1;
      continue;
    }
    try {
      const converted = await convertSession(summary);
      const projectId = await resolveProjectId(converted.projectPath, projectCache);
      const result = await pi.session.import({
        ...converted,
        ...(projectId !== undefined ? { projectId } : {}),
      });
      if (result?.imported) imported += 1;
      else skipped += 1;
    } catch {
      failed += 1;
    }
  }
  return { imported, skipped, failed };
}

async function handleScanModels() {
  const consent = await pi.migration.requestExternalScanConsent({
    sources: MODEL_CONSENT_SOURCES,
  });
  if (!consent?.granted) {
    return { denied: true, providers: [] };
  }
  const drafts = await scanModelConfigs();
  scannedModels = new Map(drafts.map((d) => [modelKey(d.source, d.externalId), d]));
  return {
    denied: false,
    providers: drafts.map(publicModelConfigCandidate),
  };
}

async function handleImportModels(payload) {
  const items = Array.isArray(payload?.items) ? payload.items : [];
  let imported = 0;
  let skipped = 0;
  let failed = 0;
  const resolved = [];

  for (const selection of items) {
    const draft = scannedModels.get(modelKey(selection?.source, selection?.externalId));
    if (!draft) {
      failed += 1;
      continue;
    }
    resolved.push({
      name: draft.name,
      ...(draft.baseUrl ? { baseUrl: draft.baseUrl } : {}),
      apiStyle: draft.apiStyle,
      vendorKey: draft.vendorKey,
      defaultModelId: draft.models[0]?.id,
      models: draft.models.map((m) => ({
        id: m.id,
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        ...(m.maxTokens ? { maxTokens: m.maxTokens } : {}),
      })),
      ...(draft.secretValue ? { secretValue: draft.secretValue } : {}),
      ...(draft.supportsReasoning !== undefined
        ? { supportsReasoning: draft.supportsReasoning }
        : {}),
    });
  }

  for (let i = 0; i < resolved.length; i += MAX_IMPORT_BATCH) {
    const chunk = resolved.slice(i, i + MAX_IMPORT_BATCH);
    const outcome = await pi.migration.importProviders({ providers: chunk });
    imported += Number(outcome?.imported ?? 0);
    skipped += Number(outcome?.skipped ?? 0);
    failed += Number(outcome?.failed ?? 0);
  }

  return { imported, skipped, failed };
}

async function handleScanMcp(payload) {
  const consent = await pi.migration.requestExternalScanConsent({
    sources: MCP_CONSENT_SOURCES,
  });
  if (!consent?.granted) {
    return { denied: true, candidates: [], sources: [] };
  }
  const workspace = await pi.workspace.get().catch(() => null);
  const projectPath =
    typeof payload?.projectPath === "string" && payload.projectPath.trim()
      ? payload.projectPath.trim()
      : workspace?.path;
  const result = await scanExternalMcp({ projectPath });
  scannedMcp = new Map(result.candidates.map((c) => [itemKey(c.source, c.id), c]));
  return {
    denied: false,
    candidates: result.candidates,
    sources: result.sources,
  };
}

async function handleImportMcp(payload) {
  const level = payload?.level === "project" ? "project" : "global";
  const projectPath =
    level === "project" && typeof payload?.projectPath === "string"
      ? payload.projectPath
      : undefined;
  const items = Array.isArray(payload?.items) ? payload.items : [];
  let imported = 0;
  let skipped = 0;
  let failed = 0;
  const servers = [];

  for (const selection of items) {
    const cand = scannedMcp.get(itemKey(selection?.source, selection?.id));
    if (!cand) {
      failed += 1;
      continue;
    }
    servers.push({
      id: cand.id,
      ...(cand.label !== undefined ? { label: cand.label } : {}),
      ...(cand.description !== undefined ? { description: cand.description } : {}),
      transport: cand.transport,
      ...(cand.command !== undefined ? { command: cand.command } : {}),
      ...(cand.args !== undefined ? { args: cand.args } : {}),
      ...(cand.env !== undefined ? { env: cand.env } : {}),
      ...(cand.url !== undefined ? { url: cand.url } : {}),
      ...(cand.headers !== undefined ? { headers: cand.headers } : {}),
      ...(cand.disabled !== undefined ? { disabled: cand.disabled } : {}),
    });
  }

  for (let i = 0; i < servers.length; i += MAX_IMPORT_BATCH) {
    const chunk = servers.slice(i, i + MAX_IMPORT_BATCH);
    const outcome = await pi.migration.importMcpServers({
      level,
      ...(projectPath ? { projectPath } : {}),
      servers: chunk,
    });
    imported += Number(outcome?.imported ?? 0);
    skipped += Number(outcome?.skipped ?? 0);
    failed += Number(outcome?.failed ?? 0);
  }

  return { imported, skipped, failed };
}

async function handleScanSkills(payload) {
  const consent = await pi.migration.requestExternalScanConsent({
    sources: SKILL_CONSENT_SOURCES,
  });
  if (!consent?.granted) {
    return { denied: true, candidates: [], sources: [] };
  }
  const workspace = await pi.workspace.get().catch(() => null);
  const projectPath =
    typeof payload?.projectPath === "string" && payload.projectPath.trim()
      ? payload.projectPath.trim()
      : workspace?.path;
  const result = await scanExternalSkills({ projectPath });
  scannedSkills = new Map(result.candidates.map((c) => [itemKey(c.source, c.id), c]));
  return {
    denied: false,
    candidates: result.candidates,
    sources: result.sources,
  };
}

async function handleImportSkills(payload) {
  const level = payload?.level === "project" ? "project" : "global";
  const mode = payload?.mode === "link" ? "link" : "copy";
  const projectPath =
    level === "project" && typeof payload?.projectPath === "string"
      ? payload.projectPath
      : undefined;
  const items = Array.isArray(payload?.items) ? payload.items : [];
  let imported = 0;
  let skipped = 0;
  let failed = 0;
  const skills = [];

  for (const selection of items) {
    const cand = scannedSkills.get(itemKey(selection?.source, selection?.id));
    if (!cand) {
      failed += 1;
      continue;
    }
    skills.push({
      id: cand.id,
      name: cand.name,
      ...(cand.description ? { description: cand.description } : {}),
      sourcePath: cand.sourcePath,
      ...(cand.rootDir ? { rootDir: cand.rootDir } : {}),
      shape: cand.shape,
    });
  }

  for (let i = 0; i < skills.length; i += MAX_IMPORT_BATCH) {
    const chunk = skills.slice(i, i + MAX_IMPORT_BATCH);
    const outcome = await pi.migration.importSkills({
      level,
      mode,
      ...(projectPath ? { projectPath } : {}),
      skills: chunk,
    });
    imported += Number(outcome?.imported ?? 0);
    skipped += Number(outcome?.skipped ?? 0);
    failed += Number(outcome?.failed ?? 0);
  }

  return { imported, skipped, failed };
}

async function onPanelInvoke(channel, payload) {
  switch (channel) {
    case "migration.init": {
      const [locale, workspace] = await Promise.all([
        pi.app.getLocale().catch(() => "en"),
        pi.workspace.get().catch(() => null),
      ]);
      return { locale, workspace };
    }
    case "migration.scanSessions":
      return handleScanSessions();
    case "migration.importSessions":
      return handleImportSessions(payload);
    case "migration.scanModels":
      return handleScanModels();
    case "migration.importModels":
      return handleImportModels(payload);
    case "migration.scanMcp":
      return handleScanMcp(payload);
    case "migration.importMcp":
      return handleImportMcp(payload);
    case "migration.scanSkills":
      return handleScanSkills(payload);
    case "migration.importSkills":
      return handleImportSkills(payload);
    default:
      throw Object.assign(new Error(`Unknown migration channel: ${channel}`), {
        code: "INVALID_ARGUMENT",
      });
  }
}

module.exports = {
  onLoad,
  onUnload,
  onPanelInvoke,
};
