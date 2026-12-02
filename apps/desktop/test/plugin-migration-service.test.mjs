import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { mkdtempSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");
const hostProcessEntry = join(desktopRoot, "electron/main/plugin-host-process.mjs");

register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const {
  migrationConsentDialogOptions,
  migrationConsentGrantedFromResponse,
} = await import("../electron/main/plugin-migration-consent.ts");
const { createPluginMigrationService } = await import(
  "../electron/main/services/plugin-migration-service.ts"
);
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");

function forkPluginProcess({ entry }) {
  const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  return {
    postMessage: (message) => child.connected && child.send(message),
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    kill: () => child.kill(),
  };
}

function writeTestPlugin({ id, permissions, main }) {
  const dir = mkdtempSync(join(tmpdir(), "pi-migration-rt-"));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: id,
      version: "0.0.1",
      main: "main.js",
      permissions,
    }),
    "utf8",
  );
  writeFileSync(join(dir, "main.js"), main, "utf8");
  return dir;
}

test("migration consent dialog renders host-owned source descriptions and fails closed on dismiss", () => {
  const opts = migrationConsentDialogOptions(
    { pluginId: "loom.agent-migration", pluginName: "Agent Migration", sources: ["claude-code", "codex"] },
    "en",
  );
  assert.match(opts.message, /Agent Migration/);
  assert.match(opts.detail, /~\/\.claude/);
  assert.match(opts.detail, /~\/\.codex/);
  assert.equal(opts.defaultId, 0);
  assert.equal(opts.cancelId, 0);
  assert.equal(migrationConsentGrantedFromResponse(0), false);
  assert.equal(migrationConsentGrantedFromResponse(-1), false);
  assert.equal(migrationConsentGrantedFromResponse(1), true);
});

test("migration service validates sources, caches consent per session, and revokes on unload", async () => {
  let consentPrompts = 0;
  let grantNext = false;
  const service = createPluginMigrationService({
    callHost: async () => ({}),
    requestConsent: async () => {
      consentPrompts += 1;
      return grantNext;
    },
  });

  await assert.rejects(
    () => service.requestExternalScanConsent("p1", "P1", { sources: ["unknown-source"] }),
    (err) => err.code === "INVALID_ARGUMENT",
  );

  const denied = await service.requestExternalScanConsent("p1", "P1", { sources: ["claude-code"] });
  assert.equal(denied.granted, false);
  assert.equal(consentPrompts, 1);

  grantNext = true;
  const first = await service.requestExternalScanConsent("p1", "P1", { sources: ["claude-code"] });
  assert.equal(first.granted, true);
  assert.equal(consentPrompts, 2);

  // Already consented in this session -> no second prompt
  const cached = await service.requestExternalScanConsent("p1", "P1", { sources: ["claude-code"] });
  assert.equal(cached.granted, true);
  assert.equal(consentPrompts, 2);

  // Additional source prompts again
  const extra = await service.requestExternalScanConsent("p1", "P1", { sources: ["codex"] });
  assert.equal(extra.granted, true);
  assert.equal(consentPrompts, 3);

  // Revoking clears consent
  service.revokeConsent("p1");
  await service.requestExternalScanConsent("p1", "P1", { sources: ["claude-code"] });
  assert.equal(consentPrompts, 4);
});

test("importProviders keeps same-endpoint different-key profiles distinct without leaking existing secrets", async () => {
  const created = [];
  let settingsSetPayload = null;
  let providersEventCount = 0;

  const service = createPluginMigrationService({
    callHost: async (method, params) => {
      if (method === "providers.list") {
        return {
          providers: [
            {
              id: "existing-1",
              baseUrl: "https://relay.example/v1/",
              apiStyle: "anthropic_messages",
              vendorKey: "custom",
              hasSecret: true,
            },
          ],
        };
      }
      if (method === "providers.getSecret") {
        return { value: "sk-existing" };
      }
      if (method === "providers.create") {
        created.push(params);
        return { provider: { id: `new-${created.length}`, defaultModelId: params.defaultModelId } };
      }
      if (method === "settings.get") return {};
      if (method === "settings.set") {
        settingsSetPayload = params;
        return {};
      }
      throw new Error(`unexpected host call: ${method}`);
    },
    requestConsent: async () => true,
    onProvidersImported: () => {
      providersEventCount += 1;
    },
  });

  const outcome = await service.importProviders("loom.agent-migration", {
    providers: [
      {
        name: "Duplicate",
        baseUrl: "https://relay.example/v1",
        apiStyle: "anthropic_messages",
        vendorKey: "custom",
        defaultModelId: "claude-sonnet",
        secretValue: "sk-existing",
      },
      {
        name: "Second Profile",
        baseUrl: "https://relay.example/v1",
        apiStyle: "anthropic_messages",
        vendorKey: "custom",
        defaultModelId: "claude-haiku",
        secretValue: "sk-different",
      },
    ],
  });

  assert.equal(outcome.skipped, 1);
  assert.equal(outcome.imported, 1);
  assert.equal(outcome.failed, 0);
  assert.equal(JSON.stringify(outcome).includes("sk-existing"), false);
  assert.equal(JSON.stringify(outcome).includes("sk-different"), false);
  assert.equal(created.length, 1);
  assert.equal(created[0].name, "Second Profile");
  assert.equal(settingsSetPayload.defaultProviderId, "new-1");
  assert.equal(providersEventCount, 1);
});

test("importMcpServers and importSkills enforce consent, path bounds, disabled state, and failure isolation", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "pi-mig-svc-"));
  const claudeSkillDir = join(home, ".claude", "skills", "valid-skill");
  await mkdir(claudeSkillDir, { recursive: true });
  await writeFile(join(claudeSkillDir, "SKILL.md"), "---\nname: Valid\ndescription: d\n---\nBody\n");
  t.after(() => rm(home, { recursive: true, force: true }));

  const calls = [];
  let refreshed = 0;
  let mcpEvents = 0;
  let skillEvents = 0;

  const service = createPluginMigrationService({
    homeDir: home,
    env: {},
    callHost: async (method, params) => {
      calls.push([method, params]);
      if (method === "mcp.upsert" && params.server.id === "dup") {
        throw new Error("MCP server already exists");
      }
      if (method === "mcp.upsert" && params.server.id === "bad") {
        throw new Error("invalid command");
      }
      if (method === "skills.import" && params.id === "dup-skill") {
        throw new Error("Skill already exists");
      }
      return {};
    },
    requestConsent: async () => true,
    refreshUserMcp: async () => {
      refreshed += 1;
    },
    onMcpImported: () => {
      mcpEvents += 1;
    },
    onSkillsImported: () => {
      skillEvents += 1;
    },
  });

  // Skills import without prior scan consent is denied
  await assert.rejects(
    () =>
      service.importSkills("loom.agent-migration", {
        level: "global",
        skills: [
          {
            id: "valid-skill",
            name: "Valid",
            shape: "dir",
            sourcePath: join(claudeSkillDir, "SKILL.md"),
            rootDir: claudeSkillDir,
          },
        ],
      }),
    (err) => err.code === "PERMISSION_DENIED",
  );

  // Grant scan consent
  await service.requestExternalScanConsent("loom.agent-migration", "Agent Migration", {
    sources: ["claude-code"],
  });

  const mcpOutcome = await service.importMcpServers("loom.agent-migration", {
    level: "global",
    servers: [
      { id: "dup", transport: "stdio", command: "npx" },
      { id: "bad", transport: "stdio", command: "bad" },
      { id: "off-srv", transport: "http", url: "https://example.com/mcp", disabled: true },
    ],
  });
  assert.equal(mcpOutcome.skipped, 1);
  assert.equal(mcpOutcome.failed, 1);
  assert.equal(mcpOutcome.imported, 1);
  assert.equal(
    calls.some(([m, p]) => m === "mcp.setEnabled" && p.id === "off-srv" && p.enabled === false),
    true,
  );
  assert.equal(refreshed, 1);
  assert.equal(mcpEvents, 1);

  const skillOutcome = await service.importSkills("loom.agent-migration", {
    level: "global",
    mode: "link",
    skills: [
      {
        id: "escape-skill",
        name: "Escape",
        shape: "file",
        sourcePath: "/etc/passwd",
      },
      {
        id: "valid-skill",
        name: "Valid",
        shape: "dir",
        sourcePath: join(claudeSkillDir, "SKILL.md"),
        rootDir: claudeSkillDir,
      },
    ],
  });
  assert.equal(skillOutcome.failed, 1);
  assert.equal(skillOutcome.imported, 1);
  assert.equal(
    calls.some(([m, p]) => m === "skills.import" && p.path === claudeSkillDir && p.mode === "link"),
    true,
  );
  assert.equal(skillEvents, 1);
});

test("PluginRuntime enforces config.import permission and revokes scan consent on unload", async (t) => {
  let revoked = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    migration: {
      requestExternalScanConsent: async () => ({ granted: true }),
      importProviders: async () => ({ imported: 0, skipped: 0, failed: 0, results: [] }),
      importMcpServers: async () => ({ imported: 0, skipped: 0, failed: 0, results: [] }),
      importSkills: async () => ({ imported: 0, skipped: 0, failed: 0, results: [] }),
      revokeConsent: (pluginId) => {
        revoked.push(pluginId);
      },
    },
  });

  const dirs = [];
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  const unauthDir = writeTestPlugin({
    id: "demo.unauth",
    permissions: ["ui.panel"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "probe",
            title: "Probe",
            run: async () => {
              await pi.migration.requestExternalScanConsent({ sources: ["claude-code"] });
            }
          });
        }
      };
    `,
  });
  dirs.push(unauthDir);

  await runtime.loadFromPath(unauthDir, ["ui.panel"]);
  const cmd = runtime.getCommands().find((c) => c.id === "probe");
  await assert.rejects(() => cmd.run(), (err) => err.code === "PERMISSION_DENIED");
  await runtime.unload("demo.unauth");
  assert.equal(revoked.includes("demo.unauth"), true);
});
