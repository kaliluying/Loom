import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { validateManifest } from "@pi-desktop/plugin-sdk";
import { check } from "@pi-desktop/plugin-devkit";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = join(here, "../resources/plugins/loom.agent-migration");
const manifestPath = join(pluginDir, "manifest.json");
const mainPath = join(pluginDir, "main.js");

const { scanAllSessions, scanCodexSessionsResult, convertSession, CODEX_SCAN_MAX_FILES } = require(
  join(pluginDir, "lib/sessions.js"),
);
const { scanModelConfigs, publicModelConfigCandidate } = require(
  join(pluginDir, "lib/model-configs.js"),
);
const { scanExternalMcp } = require(join(pluginDir, "lib/mcp.js"));
const { scanExternalSkills } = require(join(pluginDir, "lib/skills.js"));

function loadMigrationPlugin({
  granted = true,
  workspacePath = null,
  locale = "en",
} = {}) {
  const registeredCommands = new Map();
  const importedSessions = [];
  const createdProjects = [];
  const consentRequests = [];
  const providerImports = [];
  const mcpImports = [];
  const skillImports = [];

  globalThis.pi = {
    app: {
      getLocale: async () => locale,
    },
    workspace: {
      get: async () => (workspacePath ? { path: workspacePath, name: "ws" } : null),
    },
    commands: {
      register: async (command) => {
        registeredCommands.set(command.id, command);
      },
      unregister: async (id) => {
        registeredCommands.delete(id);
      },
    },
    ui: {
      openPanel: async () => undefined,
    },
    project: {
      create: async (input) => {
        createdProjects.push(input);
        return { projectId: 42, path: input.path, name: "proj" };
      },
    },
    session: {
      import: async (input) => {
        importedSessions.push(input);
        return { sessionId: `imp-${importedSessions.length}`, imported: true, skipped: false };
      },
    },
    migration: {
      requestExternalScanConsent: async (input) => {
        consentRequests.push(input);
        return { granted };
      },
      importProviders: async (input) => {
        providerImports.push(input);
        return {
          imported: input.providers.length,
          skipped: 0,
          failed: 0,
          results: input.providers.map((_, index) => ({ index, status: "imported" })),
        };
      },
      importMcpServers: async (input) => {
        mcpImports.push(input);
        return {
          imported: input.servers.length,
          skipped: 0,
          failed: 0,
          results: input.servers.map((_, index) => ({ index, status: "imported" })),
        };
      },
      importSkills: async (input) => {
        skillImports.push(input);
        return {
          imported: input.skills.length,
          skipped: 0,
          failed: 0,
          results: input.skills.map((_, index) => ({ index, status: "imported" })),
        };
      },
    },
  };

  delete require.cache[mainPath];
  const plugin = require(mainPath);
  return {
    plugin,
    registeredCommands,
    importedSessions,
    createdProjects,
    consentRequests,
    providerImports,
    mcpImports,
    skillImports,
  };
}

test("agent-migration manifest validates and passes plugin-devkit check with zero errors", async () => {
  const raw = JSON.parse(await readFile(manifestPath, "utf8"));
  const validated = validateManifest(raw);
  assert.equal(validated.ok, true, validated.error);
  assert.equal(validated.manifest.id, "loom.agent-migration");
  assert.equal(validated.manifest.enabledByDefault, false);
  assert.deepEqual(validated.manifest.permissions, [
    "ui.panel",
    "session.import",
    "project.create",
    "config.import",
  ]);
  assert.equal(validated.manifest.permissions.includes("net.fetch"), false);

  const checkResult = await check(pluginDir);
  assert.equal(checkResult.ok, true, JSON.stringify(checkResult.errors));
  assert.equal(checkResult.errors.length, 0);
});

test("sessions scanner handles Claude Code, Codex (LF NDJSON & cap), OpenCode, and Pi", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "pi-mig-sessions-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  // Claude Code session
  const claudeProject = join(home, ".claude", "projects", "proj-a");
  await mkdir(claudeProject, { recursive: true });
  await writeFile(
    join(claudeProject, "claude-1.jsonl"),
    [
      JSON.stringify({
        type: "user",
        timestamp: "2026-01-01T00:00:00Z",
        cwd: home,
        message: { role: "user", content: "<system-reminder>skip</system-reminder>" },
      }),
      JSON.stringify({
        type: "user",
        timestamp: "2026-01-01T00:00:01Z",
        cwd: home,
        message: { role: "user", content: "Inspect README" },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-01-01T00:00:02Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4",
          content: [
            { type: "text", text: "Checking file" },
            { type: "tool_use", id: "t1", name: "read", input: { path: "README.md" } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        timestamp: "2026-01-01T00:00:03Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
        },
      }),
    ].join("\n"),
  );

  // Codex session with Unicode LS/PS separator inside payload
  const codexDir = join(home, ".codex", "sessions", "2026", "01", "01");
  await mkdir(codexDir, { recursive: true });
  await writeFile(
    join(codexDir, "codex-1.jsonl"),
    [
      JSON.stringify({
        type: "session_meta",
        timestamp: "2026-01-02T00:00:00Z",
        payload: { id: "codex-1", cwd: home, timestamp: "2026-01-02T00:00:00Z" },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-01-02T00:00:01Z",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "# AGENTS.md\nignore" }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-01-02T00:00:02Z",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Fix\u2028bug\u2029please" }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-01-02T00:00:03Z",
        payload: { type: "function_call", call_id: "c1", name: "shell", arguments: '{"cmd":"ls"}' },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-01-02T00:00:04Z",
        payload: { type: "function_call_output", call_id: "c1", output: "done" },
      }),
    ].join("\n"),
  );

  // Pi session
  const piDir = join(home, ".pi", "agent", "sessions", "proj-pi");
  await mkdir(piDir, { recursive: true });
  await writeFile(
    join(piDir, "pi-1.jsonl"),
    [
      JSON.stringify({ type: "session", id: "pi-1", cwd: home, timestamp: "2026-01-03T00:00:00Z" }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-01-03T00:00:01Z",
        message: { role: "user", content: "Hello Pi" },
      }),
    ].join("\n"),
  );

  const { sessions, truncated } = await scanAllSessions({ homeDir: home });
  assert.deepEqual(truncated, {});
  assert.deepEqual(
    sessions.map((s) => `${s.source}:${s.externalId}`),
    ["pi:pi-1", "codex:codex-1", "claude-code:claude-1"],
  );

  const codexConverted = await convertSession(sessions.find((s) => s.source === "codex"));
  assert.equal(codexConverted.title, "Fix bug please");
  assert.equal(codexConverted.messages[0].content, "Fix\u2028bug\u2029please");
  assert.equal(codexConverted.messages[1].role, "tool");
  assert.equal(codexConverted.messages[1].toolName, "shell");

  // Codex truncation flag
  assert.equal(CODEX_SCAN_MAX_FILES, 250);
  const truncRes = await scanCodexSessionsResult(join(home, ".codex", "sessions"), 0);
  assert.equal(truncRes.truncated, true);
});

test("model config scanner covers CC Switch, Claude, OpenCode, Codex, and Pi", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "pi-mig-models-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  await mkdir(join(home, ".claude"), { recursive: true });
  await mkdir(join(home, ".config", "opencode"), { recursive: true });
  await mkdir(join(home, ".codex"), { recursive: true });
  await mkdir(join(home, ".pi", "agent"), { recursive: true });
  await mkdir(join(home, ".cc-switch"), { recursive: true });

  await writeFile(
    join(home, ".claude", "settings.json"),
    JSON.stringify({
      env: { ANTHROPIC_API_KEY: "sk-cc", ANTHROPIC_BASE_URL: "https://cc.example/v1" },
      model: "claude-sonnet",
    }),
  );
  await writeFile(
    join(home, ".config", "opencode", "opencode.jsonc"),
    `{
      // trailing comma JSONC
      "provider": {
        "ink": {
          "npm": "@ai-sdk/openai-compatible",
          "options": { "baseURL": "https://api.oj.ink/v1", "apiKey": "sk-oc" },
          "models": { "mimo": {}, },
        },
      },
    }`,
  );
  await writeFile(
    join(home, ".codex", "config.toml"),
    `model = "llama3"
[model_providers.local]
name = "Local"
base_url = "http://127.0.0.1:11434/v1"
api_key = "ollama"
wire_api = "chat"
`,
  );
  await writeFile(
    join(home, ".pi", "agent", "models.json"),
    JSON.stringify({
      providers: {
        custom: {
          baseUrl: "https://pi.example/v1",
          api: "openai-completions",
          models: [{ id: "pi-model" }],
        },
      },
    }),
  );
  await writeFile(
    join(home, ".pi", "agent", "auth.json"),
    JSON.stringify({ custom: { type: "api", key: "sk-pi-auth" } }),
  );

  // Two CC Switch profiles pointing to same endpoint with different keys
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(home, ".cc-switch", "cc-switch.db"));
  db.exec("CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT)");
  db.prepare("INSERT INTO providers VALUES (?, ?, ?, ?)").run(
    "packy",
    "claude",
    "Packy",
    JSON.stringify({
      env: { ANTHROPIC_API_KEY: "sk-cc", ANTHROPIC_BASE_URL: "https://cc.example/v1", ANTHROPIC_MODEL: "claude-sonnet" },
    }),
  );
  db.prepare("INSERT INTO providers VALUES (?, ?, ?, ?)").run(
    "other",
    "claude",
    "Other",
    JSON.stringify({
      env: { ANTHROPIC_API_KEY: "sk-other", ANTHROPIC_BASE_URL: "https://cc.example/v1", ANTHROPIC_MODEL: "claude-haiku" },
    }),
  );
  db.prepare("INSERT INTO providers VALUES (?, ?, ?, ?)").run(
    "pi-snap",
    "pi",
    "Stale Pi",
    JSON.stringify({ baseUrl: "https://pi.example/v1", models: [{ id: "old" }] }),
  );
  db.close();

  const drafts = await scanModelConfigs({ homeDir: home, env: {} });
  assert.deepEqual(
    drafts.map((d) => `${d.source}:${d.externalId}`).sort(),
    ["cc-switch:claude:other", "cc-switch:claude:packy", "codex:local", "opencode:ink", "pi:custom"].sort(),
  );
  assert.equal(drafts.find((d) => d.externalId === "custom")?.secretValue, "sk-pi-auth");
  const publicView = drafts.map(publicModelConfigCandidate);
  assert.equal(JSON.stringify(publicView).includes("sk-"), false);
});

test("MCP and skill scanners detect stdio/http/disabled servers and file/dir skills", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "pi-mig-caps-"));
  const project = join(home, "workspace");
  t.after(() => rm(home, { recursive: true, force: true }));

  await mkdir(join(home, ".claude", "skills", "dir-skill"), { recursive: true });
  await mkdir(join(home, ".cursor"), { recursive: true });
  await mkdir(join(project, ".agents", "skills"), { recursive: true });

  await writeFile(
    join(home, ".claude", "settings.json"),
    JSON.stringify({
      mcpServers: {
        fs: { command: "npx", args: ["-y", "mcp-fs"] },
        remote: { url: "https://mcp.example/sse", disabled: true },
      },
    }),
  );
  await writeFile(
    join(home, ".cursor", "mcp.json"),
    JSON.stringify({ mcpServers: { cursorSrv: { command: "node", args: ["srv.js"] } } }),
  );
  await writeFile(
    join(home, ".claude", "skills", "single.md"),
    "---\nname: Single Skill\ndescription: File skill\n---\n\nBody\n",
  );
  await writeFile(
    join(home, ".claude", "skills", "dir-skill", "SKILL.md"),
    "---\nname: Dir Skill\ndescription: Folder skill\n---\n\nBody\n",
  );

  const mcp = await scanExternalMcp({ homeDir: home, platform: "linux", env: {}, projectPath: project });
  assert.equal(mcp.candidates.some((c) => c.source === "claude-code" && c.id === "remote" && c.disabled === true), true);
  assert.equal(mcp.candidates.some((c) => c.source === "cursor-global" && c.id === "cursorSrv"), true);

  const skills = await scanExternalSkills({ homeDir: home, env: {}, projectPath: project });
  assert.equal(skills.candidates.some((c) => c.id === "single-skill" && c.shape === "file"), true);
  assert.equal(skills.candidates.some((c) => c.id === "dir-skill" && c.shape === "dir"), true);
});

test("main.js gates scans on consent, redacts secrets from panel UI, and cleans up on unload", async (t) => {
  const prevHome = process.env.HOME;
  const home = await mkdtemp(join(tmpdir(), "pi-mig-main-"));
  process.env.HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  await mkdir(join(home, ".claude"), { recursive: true });
  await mkdir(join(home, ".pi", "agent", "sessions", "proj"), { recursive: true });
  await writeFile(
    join(home, ".claude", "settings.json"),
    JSON.stringify({
      env: { ANTHROPIC_API_KEY: "sk-super-secret", ANTHROPIC_BASE_URL: "https://relay.example/v1" },
      model: "claude-sonnet",
    }),
  );
  await writeFile(
    join(home, ".pi", "agent", "sessions", "proj", "s1.jsonl"),
    [
      JSON.stringify({ type: "session", id: "s1", cwd: home, timestamp: "2026-01-01T00:00:00Z" }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-01-01T00:00:01Z",
        message: { role: "user", content: "Hi" },
      }),
    ].join("\n"),
  );

  // Denied consent never scans
  const denied = loadMigrationPlugin({ granted: false });
  await denied.plugin.onLoad();
  const deniedRes = await denied.plugin.onPanelInvoke("migration.scanModels");
  assert.equal(deniedRes.denied, true);
  assert.deepEqual(deniedRes.providers, []);
  await denied.plugin.onUnload();

  // Granted consent scans, redacts panel response, and forwards secret to host importProviders
  const granted = loadMigrationPlugin({ granted: true, workspacePath: home, locale: "zh-CN" });
  await granted.plugin.onLoad();
  assert.equal(granted.registeredCommands.has("migration.open"), true);

  const init = await granted.plugin.onPanelInvoke("migration.init");
  assert.equal(init.locale, "zh-CN");
  assert.equal(init.workspace.path, home);

  const scanModels = await granted.plugin.onPanelInvoke("migration.scanModels");
  assert.equal(scanModels.denied, false);
  assert.equal(scanModels.providers.length, 1);
  assert.equal(scanModels.providers[0].hasSecret, true);
  assert.equal("secretValue" in scanModels.providers[0], false);
  assert.equal(JSON.stringify(scanModels).includes("sk-super-secret"), false);

  const impModels = await granted.plugin.onPanelInvoke("migration.importModels", {
    items: [{ source: "claude-code", externalId: "default" }],
  });
  assert.equal(impModels.imported, 1);
  assert.equal(granted.providerImports[0].providers[0].secretValue, "sk-super-secret");

  const scanSess = await granted.plugin.onPanelInvoke("migration.scanSessions");
  assert.equal(scanSess.sessions.length, 1);
  assert.equal("filePath" in scanSess.sessions[0], false);
  const impSess = await granted.plugin.onPanelInvoke("migration.importSessions", {
    items: [{ source: "pi", externalId: "s1" }],
  });
  assert.equal(impSess.imported, 1);
  assert.equal(granted.createdProjects[0].path, home);
  assert.equal(granted.importedSessions[0].projectId, 42);

  await granted.plugin.onUnload();
  assert.equal(granted.registeredCommands.has("migration.open"), false);
  // Cached scan entries were cleared on unload
  const postUnload = await granted.plugin.onPanelInvoke("migration.importModels", {
    items: [{ source: "claude-code", externalId: "default" }],
  });
  assert.equal(postUnload.failed, 1);
});
