import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { validateManifest } from "@pi-desktop/plugin-sdk";

const require = createRequire(import.meta.url);
const manifestUrl = new URL("../resources/plugins/typesafe.jev-classifier/manifest.json", import.meta.url);
const mainPath = new URL("../resources/plugins/typesafe.jev-classifier/main.js", import.meta.url);

function loadJevPlugin(initialSettings = {}, fetchImpl) {
  let settings = { enabled: true, baseUrl: "", apiKey: "", ...initialSettings };
  const registeredTools = new Map();
  const eventHandlers = new Map();

  globalThis.pi = {
    plugin: {
      getId: () => "typesafe.jev-classifier",
      getSettings: async () => ({ ...settings }),
      setSettings: async (partial) => {
        settings = { ...settings, ...partial };
      },
    },
    events: {
      on: (event, handler) => {
        const set = eventHandlers.get(event) ?? new Set();
        set.add(handler);
        eventHandlers.set(event, set);
      },
      off: (event, handler) => {
        eventHandlers.get(event)?.delete(handler);
      },
    },
    agent: {
      registerTool: async (tool) => {
        registeredTools.set(tool.name, tool);
      },
      unregisterTool: async (name) => {
        registeredTools.delete(name);
      },
    },
    net: {
      fetch: fetchImpl ?? (async () => ({ status: 200, headers: {}, bodyText: "{}" })),
    },
  };

  delete require.cache[mainPath.pathname];
  const plugin = require(mainPath.pathname);
  return {
    plugin,
    registeredTools,
    getSettings: () => settings,
    emitSettingsChanged: async (partial) => {
      settings = { ...settings, ...partial };
      for (const handler of [...(eventHandlers.get("plugin:settingsChanged") ?? [])]) {
        await handler(settings);
      }
      await Promise.resolve();
    },
  };
}

test("Jev classifier manifest validates with strict plugin-sdk schema", async () => {
  const raw = JSON.parse(await readFile(manifestUrl, "utf8"));
  const result = validateManifest(raw);
  assert.equal(result.ok, true, result.error);
  const manifest = result.manifest;
  assert.equal(manifest.id, "typesafe.jev-classifier");
  assert.equal(manifest.enabledByDefault, false);
  assert.equal(manifest.ui, undefined);
  assert.deepEqual(manifest.net?.domains, ["api.typesafe.ai"]);
  assert.equal(manifest.permissions.includes("agent.tool.register"), true);
  assert.equal(manifest.permissions.includes("net.fetch"), true);
  assert.equal(manifest.permissions.includes("net.anyHost"), true);
  assert.equal(manifest.permissions.includes("ui.panel"), false);
  assert.deepEqual(
    manifest.contributes?.settings?.map((s) => s.key),
    ["enabled", "baseUrl", "apiKey"],
  );
});

test("Jev plugin registers JevClassify only when enabled with an API key", async () => {
  const noKey = loadJevPlugin({ enabled: true, apiKey: "" });
  await noKey.plugin.onLoad();
  assert.equal(noKey.registeredTools.has("JevClassify"), false);
  await noKey.emitSettingsChanged({ apiKey: "ts-live-secret" });
  assert.equal(noKey.registeredTools.has("JevClassify"), true);
  await noKey.emitSettingsChanged({ enabled: false });
  assert.equal(noKey.registeredTools.has("JevClassify"), false);
  await noKey.plugin.onUnload();

  const withKey = loadJevPlugin({ enabled: true, apiKey: "ts-live-secret" });
  await withKey.plugin.onLoad();
  assert.equal(withKey.registeredTools.has("JevClassify"), true);
  await withKey.plugin.onUnload();
  assert.equal(withKey.registeredTools.has("JevClassify"), false);
});

test("JevClassify resolves custom baseUrl, validates bounds, and redacts API keys", async () => {
  const requests = [];
  const runtime = loadJevPlugin(
    { enabled: true, baseUrl: "", apiKey: "ts-secret-123" },
    async (input) => {
      requests.push(input);
      const parsedBody = JSON.parse(input.body);
      if (parsedBody.context?.forceError) {
        return {
          status: 401,
          headers: {},
          bodyText: JSON.stringify({ error: { message: "Invalid key ts-secret-123 / Bearer ts-secret-123" } }),
        };
      }
      return {
        status: 200,
        headers: {},
        bodyText: JSON.stringify({
          model: "jev-latest",
          answers: [{ type: "bool", value: true, reason: "clear" }],
        }),
      };
    },
  );

  assert.equal(
    runtime.plugin.resolveSystemOneUrl(""),
    "https://api.typesafe.ai/v1/systemone",
  );
  assert.equal(
    runtime.plugin.resolveSystemOneUrl("https://proxy.example.com"),
    "https://proxy.example.com/v1/systemone",
  );
  assert.equal(
    runtime.plugin.resolveSystemOneUrl("https://proxy.example.com/v1/"),
    "https://proxy.example.com/v1/systemone",
  );
  assert.equal(
    runtime.plugin.resolveSystemOneUrl("https://proxy.example.com/custom/systemone"),
    "https://proxy.example.com/custom/systemone",
  );
  assert.throws(
    () => runtime.plugin.resolveSystemOneUrl("ftp://proxy.example.com"),
    (error) => error.code === "JEV_INVALID_ARGUMENT",
  );

  await runtime.plugin.onLoad();
  const tool = runtime.registeredTools.get("JevClassify");
  assert.ok(tool);

  await assert.rejects(
    () => tool.execute({ context: [], questions: [] }),
    (error) => error.code === "JEV_INVALID_ARGUMENT",
  );

  const oversized = "x".repeat(25 * 1024);
  await assert.rejects(
    () =>
      tool.execute({
        context: { blob: oversized },
        questions: [{ type: "bool", criteria: "is ok" }],
      }),
    (error) => error.code === "JEV_INVALID_ARGUMENT",
  );

  const result = await tool.execute({
    context: { status: "green" },
    questions: [{ type: "bool", criteria: "ready", reason: true }],
  });
  assert.equal(requests[0].url, "https://api.typesafe.ai/v1/systemone");
  assert.equal(requests[0].headers.Authorization, "Bearer ts-secret-123");
  assert.deepEqual(result.answers, [{ type: "bool", value: true, reason: "clear" }]);

  await runtime.emitSettingsChanged({ baseUrl: "https://relay.example.com/v1" });
  await tool.execute({
    context: { status: "amber" },
    questions: [{ type: "bool", criteria: "ready" }],
  });
  assert.equal(requests[1].url, "https://relay.example.com/v1/systemone");

  await assert.rejects(
    () =>
      tool.execute({
        context: { forceError: true },
        questions: [{ type: "bool", criteria: "fail" }],
      }),
    (error) =>
      error.code === "JEV_REQUEST_FAILED" &&
      !error.message.includes("ts-secret-123") &&
      error.message.includes("[redacted]"),
  );

  await runtime.plugin.onUnload();
});
