import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import {
  NodeSecretStore,
  secretRefForProvider,
  secretRefForProviderOauth,
  startNodeHostServer,
} from "../dist/index.js";
import { PythonHostAgent } from "../../desktop/electron/main/python-host-agent.ts";
import { PythonHostClient } from "../../desktop/electron/main/python-host-client.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PROTO_PATH = resolve(REPO_ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");
const NODE_CLI_PATH = resolve(REPO_ROOT, "apps/node-host/dist/cli.js");
const PYTHON_BIN = resolve(REPO_ROOT, "apps/python-host/.venv/bin/python");
const PYTHON_HOST_DIR = resolve(REPO_ROOT, "apps/python-host");

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

function withDb(dbPath, fn, options) {
  const db = options ? new DatabaseSync(dbPath, options) : new DatabaseSync(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function authMeta(token) {
  const meta = new grpc.Metadata();
  meta.add("x-pi-host-token", token);
  return meta;
}

function createRawHostClient(socketPath) {
  const pkgDef = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const pkg = grpc.loadPackageDefinition(pkgDef);
  const HostControl = pkg.agent_host.v1.HostControl;
  return new HostControl(`unix://${socketPath}`, grpc.credentials.createInsecure());
}

function callRpc(client, method, request, token) {
  return new Promise((resolveCall, rejectCall) => {
    const deadline = new Date(Date.now() + 8_000);
    const meta = token ? authMeta(token) : new grpc.Metadata();
    client[method](request, meta, { deadline }, (error, response) => {
      if (error) rejectCall(error);
      else resolveCall(response);
    });
  });
}

function spawnHostChild(kind, { socketPath, dbPath, authToken }) {
  const cmd = kind === "python" ? PYTHON_BIN : process.execPath;
  const args =
    kind === "python"
      ? ["-m", "pi_host.server", "--socket", socketPath, "--db", dbPath]
      : [NODE_CLI_PATH, "--socket", socketPath, "--db", dbPath, "--proto", PROTO_PATH];
  const cwd = kind === "python" ? PYTHON_HOST_DIR : REPO_ROOT;

  const child = spawn(cmd, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  let settled = false;

  const exitPromise = new Promise((resolveExit) => {
    child.once("close", (code, signal) => resolveExit({ code, signal }));
  });

  const startPromise = new Promise((resolveStart) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      resolveStart({ kind, ok: false, reason: `startup timeout: ${stderr}`, stdout, stderr });
    }, 10_000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (!settled && stdout.includes("READY\n")) {
        settled = true;
        clearTimeout(timer);
        resolveStart({
          kind,
          ok: true,
          getLogs: () => ({ stdout, stderr }),
          stop: async (sig = "SIGTERM") => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill(sig);
            }
            const exitInfo = await exitPromise;
            return { ...exitInfo, stdout, stderr };
          },
        });
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveStart({ kind, ok: false, reason: error.message, stdout, stderr });
    });

    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveStart({
        kind,
        ok: false,
        code,
        signal,
        reason: stderr.trim() || `exited ${code}/${signal}`,
        stdout,
        stderr,
      });
    });
  });

  child.stdin.on("error", () => {});
  child.stdin.end(`${authToken}\n`);
  return { startPromise, exitPromise };
}

async function startStreamingProviderFixture(expectedTokensByModel) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let rawBody = "";
    for await (const chunk of req) rawBody += chunk;
    const payload = rawBody ? JSON.parse(rawBody) : {};
    const authHeader = req.headers.authorization ?? "";
    requests.push({ method: req.method, url: req.url, authHeader, payload });

    const expectedToken = expectedTokensByModel.get(String(payload.model ?? ""));
    if (expectedToken !== undefined && authHeader !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "unauthorized" } }));
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const model = String(payload.model ?? "fixture-model");
    res.write(
      `data: ${JSON.stringify({ model, choices: [{ index: 0, delta: { role: "assistant", content: "hello " }, finish_reason: null }] })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({ model, choices: [{ index: 0, delta: { content: "stream" }, finish_reason: "stop" }] })}\n\n`,
    );
    res.end("data: [DONE]\n\n");
  });

  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("streaming provider fixture did not bind");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      });
    },
  };
}

async function consumeStreamingCompletion(baseUrl, secretToken, model) {
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${secretToken}`,
    },
    body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "ping" }] }),
  });
  const text = await response.text();
  const chunks = [];
  for (const block of text.split("\n\n")) {
    const trimmed = block.trim();
    if (!trimmed.startsWith("data:")) continue;
    const data = trimmed.slice("data:".length).trim();
    if (data === "[DONE]") continue;
    const parsed = JSON.parse(data);
    chunks.push(parsed.choices?.[0]?.delta?.content ?? "");
  }
  return { status: response.status, content: chunks.join("") };
}

function normalizeProviderForParity(provider) {
  return {
    id: provider.id,
    name: provider.name,
    vendorKey: provider.vendorKey,
    baseUrl: provider.baseUrl,
    apiStyle: provider.apiStyle,
    authKind: provider.authKind,
    hasSecret: provider.hasSecret,
    modelsJson: provider.modelsJson,
    defaultModelId: provider.defaultModelId,
    configJson: provider.configJson,
    enabled: provider.enabled,
    ownerPluginId: provider.ownerPluginId,
    hasOauth: provider.hasOauth,
  };
}

test("Provider CRUD, account isolation, reordering, model cache, plugin sync, and restart persistence", async () => {
  const dir = makeTempDir("nh-prov-crud-");
  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");
  const token = randomBytes(32).toString("hex");

  let host = null;
  let client = null;
  try {
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    client = createRawHostClient(socketPath);
    // 1. Handshake capabilities and unauthenticated gating for all 11 RPCs.
    const hs = await callRpc(
      client,
      "Handshake",
      { protocolVersion: 1, clientName: "providers-test", principal: "electron-main" },
      token,
    );
    assert.ok(hs.capabilities.includes("providers"));
    assert.ok(hs.capabilities.includes("credentials.provider"));
    assert.ok(hs.capabilities.includes("provider.secret"));

    for (const [rpc, req] of [
      ["ListProviders", { includeDisabled: true }],
      ["GetProvider", { id: "p1" }],
      ["CreateProvider", { id: "p1", name: "P1" }],
      ["UpdateProvider", { id: "p1", name: "P1" }],
      ["DeleteProvider", { id: "p1" }],
      ["SetProviderSecret", { id: "p1", secretValue: "s" }],
      ["ResolveProviderSecret", { sessionId: "", providerId: "p1", principal: "electron-main" }],
      ["ReorderProviders", { id: "p1", targetId: "p2", placement: "before" }],
      ["SyncPluginProviders", { pluginId: "plug", providers: [] }],
      ["ListProviderModels", { providerId: "p1" }],
      ["CacheProviderModels", { providerId: "p1", modelsJson: "[]", complete: true }],
    ]) {
      await assert.rejects(
        callRpc(client, rpc, req),
        (err) => err.code === grpc.status.UNAUTHENTICATED,
      );
    }

    // 2. Validation and isolation across two accounts for the same vendor.
    await assert.rejects(
      callRpc(client, "CreateProvider", { name: "   " }, token),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callRpc(client, "CreateProvider", { id: "x".repeat(129), name: "Too Long" }, token),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );

    const acctA = await callRpc(
      client,
      "CreateProvider",
      {
        id: "acct-alpha",
        name: "Account Alpha",
        vendorKey: "openai",
        baseUrl: "https://alpha.example.test/v1",
        apiStyle: "chat_completions",
        authKind: "api_key_and_base_url",
        modelsJson: JSON.stringify([
          { id: "alpha-chat", name: "Alpha Chat", capabilities: ["tools"], contextWindow: 128000 },
        ]),
        defaultModelId: "alpha-chat",
        configJson: JSON.stringify({ headers: { "x-account": "alpha" }, supportsVision: true }),
        secretValue: "sk-alpha-111",
        enabled: true,
      },
      token,
    );
    assert.equal(acctA.found, true);
    assert.equal(acctA.provider.hasSecret, true);
    assert.equal(acctA.provider.secretRef, secretRefForProvider("acct-alpha"));
    assert.equal(JSON.stringify(acctA).includes("sk-alpha-111"), false);

    await assert.rejects(
      callRpc(client, "CreateProvider", { id: "acct-alpha", name: "Dup" }, token),
      (err) => err.code === grpc.status.ALREADY_EXISTS,
    );

    const acctB = await callRpc(
      client,
      "CreateProvider",
      {
        name: "Account Beta",
        vendorKey: "openai",
        baseUrl: "https://beta.example.test/v1",
        apiStyle: "responses",
        authKind: "api_key_and_base_url",
        modelsJson: JSON.stringify([{ id: "beta-reason", displayName: "Beta Reason" }]),
        defaultModelId: "beta-reason",
        secretValue: "sk-beta-222",
      },
      token,
    );
    assert.ok(acctB.provider.id.startsWith("provider_"));
    const betaId = acctB.provider.id;

    const acctDisabled = await callRpc(
      client,
      "CreateProvider",
      {
        id: "acct-disabled",
        name: "Disabled Local",
        authKind: "none",
        secretValue: "ignored-when-none",
        enabled: false,
      },
      token,
    );
    assert.equal(acctDisabled.provider.enabled, false);
    assert.equal(acctDisabled.provider.hasSecret, false);
    assert.equal(acctDisabled.provider.secretRef, "");

    assert.deepEqual(
      (await callRpc(client, "ListProviders", { includeDisabled: false }, token)).providers.map((p) => p.id),
      ["acct-alpha", betaId],
    );
    assert.deepEqual(
      (await callRpc(client, "ListProviders", { includeDisabled: true }, token)).providers.map((p) => p.id),
      ["acct-alpha", betaId, "acct-disabled"],
    );

    // 3. Reordering and persistence across newly added accounts.
    await assert.rejects(
      callRpc(client, "ReorderProviders", { id: betaId, targetId: "acct-alpha", placement: "middle" }, token),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    assert.equal(
      (await callRpc(client, "ReorderProviders", { id: "missing", targetId: "acct-alpha", placement: "before" }, token))
        .moved,
      false,
    );
    assert.equal(
      (await callRpc(client, "ReorderProviders", { id: betaId, targetId: "acct-alpha", placement: "before" }, token))
        .moved,
      true,
    );
    assert.deepEqual(
      (await callRpc(client, "ListProviders", { includeDisabled: true }, token)).providers.map((p) => p.id),
      [betaId, "acct-alpha", "acct-disabled"],
    );

    // Update acct-alpha metadata without wiping its secret (empty secretValue in UpdateProvider is a no-op).
    const updatedAlpha = await callRpc(
      client,
      "UpdateProvider",
      { id: "acct-alpha", name: "Account Alpha Renamed", secretValue: "" },
      token,
    );
    assert.equal(updatedAlpha.provider.name, "Account Alpha Renamed");
    assert.equal(updatedAlpha.provider.hasSecret, true);
    assert.equal(
      (await callRpc(client, "ResolveProviderSecret", { sessionId: "", providerId: "acct-alpha", principal: "electron-main" }, token))
        .secretValue,
      "sk-alpha-111",
    );
    // Account Beta remains isolated and untouched.
    assert.equal(
      (await callRpc(client, "ResolveProviderSecret", { sessionId: "", providerId: betaId, principal: "electron-main" }, token))
        .secretValue,
      "sk-beta-222",
    );

    // 4. Model discovery cache, staleness guards, and endpoint change invalidation.
    await assert.rejects(
      callRpc(client, "CacheProviderModels", { providerId: "missing", modelsJson: "[]", complete: true }, token),
      (err) => err.code === grpc.status.NOT_FOUND,
    );
    await assert.rejects(
      callRpc(client, "CacheProviderModels", { providerId: "acct-alpha", modelsJson: "{bad", complete: true }, token),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callRpc(client, "CacheProviderModels", { providerId: "acct-alpha", modelsJson: "{}", complete: true }, token),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );

    const cache1 = await callRpc(
      client,
      "CacheProviderModels",
      {
        providerId: "acct-alpha",
        modelsJson: JSON.stringify([
          { id: "alpha-chat", name: "Alpha Chat Published", capabilities: ["vision"], contextWindow: 128000 },
          { id: "alpha-temp", name: "Alpha Temp" },
        ]),
        complete: true,
        expectedBaseUrl: "https://alpha.example.test/v1",
        expectedApiStyle: "chat_completions",
      },
      token,
    );
    assert.equal(cache1.cached, 2);

    // Partial discovery merges without dropping existing entries.
    await callRpc(
      client,
      "CacheProviderModels",
      {
        providerId: "acct-alpha",
        modelsJson: JSON.stringify([{ modelId: "alpha-extra", displayName: "Alpha Extra" }]),
        complete: false,
      },
      token,
    );
    // Complete discovery without alpha-chat marks bound alpha-chat as unlisted and deletes unbound alpha-temp.
    await callRpc(
      client,
      "CacheProviderModels",
      {
        providerId: "acct-alpha",
        modelsJson: JSON.stringify([{ id: "alpha-extra", displayName: "Alpha Extra" }]),
        complete: true,
      },
      token,
    );

    const alphaModels = JSON.parse(
      (await callRpc(client, "ListProviderModels", { providerId: "acct-alpha" }, token)).modelsJson,
    );
    assert.deepEqual(
      alphaModels.map((m) => [m.modelId, m.source, m.discoveryState]),
      [
        ["alpha-chat", "user", null],
        ["alpha-chat", "discovered", "unlisted"],
        ["alpha-extra", "discovered", "published"],
      ],
    );

    // Mismatched expectedBaseUrl / expectedApiStyle is rejected without mutating cache.
    const staleCache = await callRpc(
      client,
      "CacheProviderModels",
      {
        providerId: "acct-alpha",
        modelsJson: JSON.stringify([{ id: "stale" }]),
        complete: true,
        expectedBaseUrl: "https://wrong.example.test/v1",
        expectedApiStyle: "chat_completions",
      },
      token,
    );
    assert.equal(staleCache.cached, 0);
    assert.equal(staleCache.modelsJson, "[]");

    // 5. Plugin provider synchronization and ownership enforcement.
    await assert.rejects(
      callRpc(client, "SyncPluginProviders", { pluginId: "   ", providers: [] }, token),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callRpc(
        client,
        "SyncPluginProviders",
        {
          pluginId: "demo.plug",
          providers: [{ id: "g".repeat(65), name: "GW", modelsJson: '[{"id":"m"}]' }],
          enabled: true,
        },
        token,
      ),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callRpc(
        client,
        "SyncPluginProviders",
        {
          pluginId: "demo.plug",
          providers: [{ id: "gw", name: "GW", modelsJson: "{invalid" }],
          enabled: true,
        },
        token,
      ),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callRpc(
        client,
        "SyncPluginProviders",
        {
          pluginId: "demo.plug",
          providers: [{ id: "gw", name: "GW", modelsJson: "[]" }],
          enabled: true,
        },
        token,
      ),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );

    const synced = await callRpc(
      client,
      "SyncPluginProviders",
      {
        pluginId: "demo.plug",
        providers: [
          {
            id: "gw",
            name: "Plugin Gateway",
            vendorKey: "demo",
            baseUrl: "https://plug.example.test/v1/",
            apiStyle: "responses",
            authKind: "oauth",
            modelsJson: JSON.stringify([{ id: "plug-model-1", name: "Plug Model 1", contextWindow: 64000 }]),
            defaultModelId: "plug-model-1",
            configJson: JSON.stringify({ scope: "plugin" }),
          },
          {
            id: "gw-2",
            name: "Plugin Gateway Two",
            baseUrl: "https://plug2.example.test/v1",
            apiStyle: "chat_completions",
            authKind: "none",
            modelsJson: JSON.stringify([{ id: "plug-model-2" }]),
          },
        ],
        enabled: true,
        deleteAll: false,
      },
      token,
    );
    assert.equal(synced.providers.length, 2);
    assert.equal(synced.providers[0].id, "plugin:demo.plug:gw");
    assert.equal(synced.providers[0].ownerPluginId, "demo.plug");
    assert.equal(synced.providers[0].hasOauth, false);

    // Bind OAuth credential and confirm SyncPluginProviders refresh preserves OAuth & model cache when endpoint stays same.
    const oauthRef = secretRefForProviderOauth("plugin:demo.plug:gw");
    await callRpc(
      client,
      "SetSecret",
      { secretRef: oauthRef, value: JSON.stringify({ accessToken: "oauth-tok-1" }) },
      token,
    );
    await callRpc(
      client,
      "CacheProviderModels",
      {
        providerId: "plugin:demo.plug:gw",
        modelsJson: JSON.stringify([{ id: "plug-cached", displayName: "Plug Cached" }]),
        complete: true,
        expectedBaseUrl: "https://plug.example.test/v1",
        expectedApiStyle: "responses",
      },
      token,
    );

    // Plugin-owned providers reject user Update/Delete/SetProviderSecret.
    await assert.rejects(
      callRpc(client, "UpdateProvider", { id: "plugin:demo.plug:gw", name: "Hijack" }, token),
      (err) => err.code === grpc.status.FAILED_PRECONDITION && /PROVIDER_OWNED_BY_PLUGIN/.test(err.details),
    );
    await assert.rejects(
      callRpc(client, "DeleteProvider", { id: "plugin:demo.plug:gw" }, token),
      (err) => err.code === grpc.status.FAILED_PRECONDITION && /PROVIDER_OWNED_BY_PLUGIN/.test(err.details),
    );
    await assert.rejects(
      callRpc(client, "SetProviderSecret", { id: "plugin:demo.plug:gw", secretValue: "x" }, token),
      (err) => err.code === grpc.status.FAILED_PRECONDITION && /PROVIDER_OWNED_BY_PLUGIN/.test(err.details),
    );

    // Removing gw-2 while refreshing gw deletes only gw-2 and preserves gw's OAuth and model cache.
    const resynced = await callRpc(
      client,
      "SyncPluginProviders",
      {
        pluginId: "demo.plug",
        providers: [
          {
            id: "gw",
            name: "Plugin Gateway v2",
            vendorKey: "demo",
            baseUrl: "https://plug.example.test/v1/",
            apiStyle: "responses",
            authKind: "oauth",
            modelsJson: JSON.stringify([{ id: "plug-model-1", name: "Plug Model 1", contextWindow: 64000 }]),
            defaultModelId: "plug-model-1",
            configJson: JSON.stringify({ scope: "plugin", v: 2 }),
          },
        ],
        enabled: true,
        deleteAll: false,
      },
      token,
    );
    assert.equal(resynced.providers.length, 1);
    assert.equal(resynced.providers[0].name, "Plugin Gateway v2");
    assert.equal(resynced.providers[0].hasOauth, true);
    assert.equal((await callRpc(client, "GetProvider", { id: "plugin:demo.plug:gw-2" }, token)).found, false);

    // 6. Restart Node Host and verify saved model choices, metadata, cache, OAuth status, and ordering survive reload.
    client.close();
    await host.stop();

    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    client = createRawHostClient(socketPath);

    const reloadedList = await callRpc(client, "ListProviders", { includeDisabled: true }, token);
    assert.deepEqual(
      reloadedList.providers.map((p) => p.id),
      [betaId, "acct-alpha", "acct-disabled", "plugin:demo.plug:gw"],
    );
    const reloadedPlugin = reloadedList.providers.find((p) => p.id === "plugin:demo.plug:gw");
    assert.equal(reloadedPlugin.hasOauth, true);
    assert.equal(reloadedPlugin.defaultModelId, "plug-model-1");
    assert.equal(reloadedPlugin.configJson, JSON.stringify({ scope: "plugin", v: 2 }));

    const allModelsAfterRestart = JSON.parse(
      (await callRpc(client, "ListProviderModels", { providerId: "" }, token)).modelsJson,
    );
    assert.deepEqual(
      allModelsAfterRestart.map((m) => [m.providerId, m.modelId, m.source, m.discoveryState]),
      [
        [betaId, "beta-reason", "user", null],
        ["acct-alpha", "alpha-chat", "user", null],
        ["acct-alpha", "alpha-chat", "discovered", "unlisted"],
        ["acct-alpha", "alpha-extra", "discovered", "published"],
        ["plugin:demo.plug:gw", "plug-model-1", "user", null],
        ["plugin:demo.plug:gw", "plug-cached", "discovered", "published"],
      ],
    );

    // Empty defaultModelId in UpdateProvider keeps existing defaultModelId, so alpha-chat stays bound;
    // switching modelsJson to [{"id":"alpha-extra"}] unbinds alpha-chat and prunes only its unlisted cache entry.
    await callRpc(client, "UpdateProvider", { id: "acct-alpha", modelsJson: "[]", defaultModelId: "" }, token);
    const stillBoundByDefault = JSON.parse(
      (await callRpc(client, "ListProviderModels", { providerId: "acct-alpha" }, token)).modelsJson,
    );
    assert.deepEqual(
      stillBoundByDefault.map((m) => [m.modelId, m.source, m.discoveryState]),
      [
        ["alpha-chat", "discovered", "unlisted"],
        ["alpha-extra", "discovered", "published"],
      ],
    );

    await callRpc(client, "UpdateProvider", { id: "acct-alpha", modelsJson: '[{"id":"alpha-extra"}]' }, token);
    const afterPrune = JSON.parse(
      (await callRpc(client, "ListProviderModels", { providerId: "acct-alpha" }, token)).modelsJson,
    );
    assert.deepEqual(
      afterPrune.map((m) => [m.modelId, m.source, m.discoveryState]),
      [
        ["alpha-extra", "user", null],
        ["alpha-extra", "discovered", "published"],
      ],
    );

    // Endpoint change on acct-alpha clears discovered cache while keeping user model bindings.
    await callRpc(
      client,
      "UpdateProvider",
      { id: "acct-alpha", modelsJson: '[{"id":"alpha-chat"}]', baseUrl: "https://alpha-v2.example.test/v1" },
      token,
    );
    const afterEndpointChange = JSON.parse(
      (await callRpc(client, "ListProviderModels", { providerId: "acct-alpha" }, token)).modelsJson,
    );
    assert.deepEqual(
      afterEndpointChange.map((m) => [m.modelId, m.source, m.discoveryState]),
      [["alpha-chat", "user", null]],
    );

    // Switching acct-alpha to authKind "none" deletes its API key secret and returns empty secret on resolve.
    const noneSwitched = await callRpc(
      client,
      "UpdateProvider",
      { id: "acct-alpha", authKind: "none" },
      token,
    );
    assert.equal(noneSwitched.provider.hasSecret, false);
    assert.equal(noneSwitched.provider.secretRef, "");
    assert.equal(
      (await callRpc(client, "HasSecret", { secretRef: secretRefForProvider("acct-alpha") }, token)).has,
      false,
    );
    const resolvedSwitchedNone = await callRpc(
      client,
      "ResolveProviderSecret",
      { sessionId: "", providerId: "acct-alpha", principal: "electron-main" },
      token,
    );
    assert.equal(resolvedSwitchedNone.secretValue, "");
    assert.equal(resolvedSwitchedNone.authKind, "none");

    // Delete acct-alpha and deleteAll plugin providers; confirm Account Beta remains isolated.
    assert.equal((await callRpc(client, "DeleteProvider", { id: "acct-alpha" }, token)).ok, true);
    assert.equal((await callRpc(client, "DeleteProvider", { id: "acct-alpha" }, token)).ok, false);
    assert.equal((await callRpc(client, "GetProvider", { id: "acct-alpha" }, token)).found, false);
    assert.equal(
      (await callRpc(client, "HasSecret", { secretRef: secretRefForProvider("acct-alpha") }, token)).has,
      false,
    );
    assert.equal(
      (await callRpc(client, "SyncPluginProviders", { pluginId: "demo.plug", providers: [], deleteAll: true }, token))
        .providers.length,
      0,
    );
    assert.equal((await callRpc(client, "HasSecret", { secretRef: oauthRef }, token)).has, false);
    assert.equal(
      (await callRpc(client, "ResolveProviderSecret", { sessionId: "", providerId: betaId, principal: "electron-main" }, token))
        .secretValue,
      "sk-beta-222",
    );
  } finally {
    client?.close();
    await host?.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Synthetic API key and OAuth credentials work with streaming HTTP provider, fail cleanly when missing/tombstoned, and redact secrets", async () => {
  const dir = makeTempDir("nh-prov-stream-");
  const workspace = join(dir, "workspace");
  mkdirSync(workspace, { mode: 0o700 });
  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");
  const token = randomBytes(32).toString("hex");

  const API_SECRET = "sk-synthetic-stream-secret-999";
  const OAUTH_SECRET = "oauth-synthetic-access-token-888";
  let fixture = null;
  let host = null;
  let client = null;
  try {
    fixture = await startStreamingProviderFixture(
      new Map([
        ["api-model", API_SECRET],
        ["oauth-model", OAUTH_SECRET],
      ]),
    );
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    client = createRawHostClient(socketPath);
    const sess = await callRpc(client, "CreateSession", { projectRoot: workspace, title: "Streaming" }, token);
    const sessionId = sess.id;

    // Create two accounts for the same local endpoint: API key account + OAuth plugin account + missing-secret account.
    await callRpc(
      client,
      "CreateProvider",
      {
        id: "api-acct",
        name: "Local API Account",
        vendorKey: "custom",
        baseUrl: fixture.baseUrl,
        apiStyle: "chat_completions",
        authKind: "api_key_and_base_url",
        modelsJson: JSON.stringify([{ id: "api-model" }]),
        defaultModelId: "api-model",
        secretValue: API_SECRET,
      },
      token,
    );
    await callRpc(
      client,
      "CreateProvider",
      {
        id: "missing-acct",
        name: "Missing Secret Account",
        baseUrl: fixture.baseUrl,
        apiStyle: "chat_completions",
        authKind: "api_key_and_base_url",
      },
      token,
    );
    await callRpc(
      client,
      "SyncPluginProviders",
      {
        pluginId: "stream.plugin",
        providers: [
          {
            id: "oauth-gw",
            name: "Local OAuth Account",
            vendorKey: "stream",
            baseUrl: fixture.baseUrl,
            apiStyle: "chat_completions",
            authKind: "oauth",
            modelsJson: JSON.stringify([{ id: "oauth-model" }]),
            defaultModelId: "oauth-model",
          },
        ],
        enabled: true,
      },
      token,
    );
    const oauthRef = secretRefForProviderOauth("plugin:stream.plugin:oauth-gw");
    await callRpc(
      client,
      "SetSecret",
      { secretRef: oauthRef, value: JSON.stringify({ accessToken: OAUTH_SECRET, accountLabel: "user@test" }) },
      token,
    );

    // Seed an active root turn lease for ResolveProviderSecret.
    withDb(dbPath, (db) => {
      db.exec(`
        INSERT INTO turns(id, session_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms)
        VALUES ('turn_stream_ok', '${sessionId}', 1, 'electron-main', 'lease_tok_ok', ${Date.now() + 60_000}, 'running', 100, 100);
      `);
    });

    // Resolve API key account with active lease and call deterministic local HTTP streaming endpoint.
    const resolvedApi = await callRpc(
      client,
      "ResolveProviderSecret",
      {
        sessionId,
        providerId: "api-acct",
        purpose: "model.completion",
        turnId: "turn_stream_ok",
        runtimeGeneration: 1,
        owner: "electron-main",
        leaseToken: "lease_tok_ok",
        principal: "agent-runtime",
      },
      token,
    );
    assert.equal(resolvedApi.secretValue, API_SECRET);
    assert.equal(resolvedApi.baseUrl, fixture.baseUrl);
    const apiStreamResult = await consumeStreamingCompletion(resolvedApi.baseUrl, resolvedApi.secretValue, "api-model");
    assert.deepEqual(apiStreamResult, { status: 200, content: "hello stream" });
    const rejectedStreamResult = await consumeStreamingCompletion(resolvedApi.baseUrl, "wrong-secret", "api-model");
    assert.equal(rejectedStreamResult.status, 401);

    // Verify OAuth provider row reports hasOauth and resolves token for local HTTP streaming endpoint.
    const oauthRow = await callRpc(client, "GetProvider", { id: "plugin:stream.plugin:oauth-gw" }, token);
    assert.equal(oauthRow.found, true);
    assert.equal(oauthRow.provider.hasOauth, true);
    const resolvedOauthRaw = await callRpc(client, "GetSecret", { secretRef: oauthRef }, token);
    assert.equal(resolvedOauthRaw.has, true);
    const oauthAccessToken = JSON.parse(resolvedOauthRaw.value).accessToken;
    const oauthStreamResult = await consumeStreamingCompletion(
      oauthRow.provider.baseUrl,
      oauthAccessToken,
      "oauth-model",
    );
    assert.deepEqual(oauthStreamResult, { status: 200, content: "hello stream" });

    // Missing secret produces FAILED_PRECONDITION PROVIDER_SECRET_MISSING and redacted audit event.
    await assert.rejects(
      callRpc(
        client,
        "ResolveProviderSecret",
        { sessionId, providerId: "missing-acct", principal: "electron-main" },
        token,
      ),
      (err) => err.code === grpc.status.FAILED_PRECONDITION && /PROVIDER_SECRET_MISSING/.test(err.details),
    );

    // Clearing via SetProviderSecret(id, "") causes subsequent ResolveProviderSecret to fail with PROVIDER_SECRET_MISSING.
    const cleared = await callRpc(client, "SetProviderSecret", { id: "api-acct", secretValue: "" }, token);
    assert.equal(cleared.provider.hasSecret, false);
    assert.equal(cleared.provider.secretRef, "");
    await assert.rejects(
      callRpc(
        client,
        "ResolveProviderSecret",
        { sessionId, providerId: "api-acct", principal: "electron-main" },
        token,
      ),
      (err) => err.code === grpc.status.FAILED_PRECONDITION && /PROVIDER_SECRET_MISSING/.test(err.details),
    );

    // Cleanup tombstone suppresses stale legacy secret and OAuth secret until Node Host restarts and sweeps it.
    const secretStore = new NodeSecretStore(dir);
    const staleLegacyRef = secretRefForProvider("missing-acct");
    secretStore.set(staleLegacyRef, "stale-retired-api-secret");
    secretStore.set(oauthRef, JSON.stringify({ accessToken: "stale-retired-oauth" }));
    withDb(dbPath, (tombstoneDb) => {
      tombstoneDb
        .prepare("INSERT OR REPLACE INTO kv(ns, key, value_json, updated_at) VALUES ('internal.provider_secret_cleanup', ?, 'true', 1)")
        .run(staleLegacyRef);
      tombstoneDb
        .prepare("INSERT OR REPLACE INTO kv(ns, key, value_json, updated_at) VALUES ('internal.provider_secret_cleanup', ?, 'true', 1)")
        .run(oauthRef);
    });

    await assert.rejects(
      callRpc(
        client,
        "ResolveProviderSecret",
        { sessionId, providerId: "missing-acct", principal: "electron-main" },
        token,
      ),
      (err) => err.code === grpc.status.FAILED_PRECONDITION && /PROVIDER_SECRET_MISSING/.test(err.details),
    );
    assert.equal((await callRpc(client, "HasSecret", { secretRef: oauthRef }, token)).has, false);
    assert.equal(
      (await callRpc(client, "GetProvider", { id: "plugin:stream.plugin:oauth-gw" }, token)).provider.hasOauth,
      false,
    );

    // Restart Node Host: startup cleanup sweeps the orphaned tombstones and deletes the unreferenced .bin files.
    client.close();
    await host.stop();
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    client = createRawHostClient(socketPath);
    assert.equal(secretStore.has(staleLegacyRef), false);
    assert.equal(secretStore.has(oauthRef), false);

    // SQLite write-failure rollback preserves previous credential and cleans staged orphan file.
    await callRpc(client, "SetProviderSecret", { id: "api-acct", secretValue: "keep-before-abort" }, token);
    const beforeAbort = await callRpc(client, "GetProvider", { id: "api-acct" }, token);
    withDb(dbPath, (trigDb) => {
      trigDb.exec(
        "CREATE TRIGGER reject_provider_update BEFORE UPDATE ON providers BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END;",
      );
    });
    await assert.rejects(
      callRpc(client, "SetProviderSecret", { id: "api-acct", secretValue: "aborted-rotation" }, token),
    );
    const afterAbort = await callRpc(client, "GetProvider", { id: "api-acct" }, token);
    assert.equal(afterAbort.provider.secretRef, beforeAbort.provider.secretRef);
    assert.equal(
      (await callRpc(client, "ResolveProviderSecret", { sessionId, providerId: "api-acct", principal: "electron-main" }, token))
        .secretValue,
      "keep-before-abort",
    );
    withDb(dbPath, (dropTrigDb) => {
      dropTrigDb.exec("DROP TRIGGER reject_provider_update;");
    });

    // Audit events contain hash + length and never expose any secret string.
    const snap = await callRpc(
      client,
      "GetSnapshot",
      { sessionId, lastSeenRevision: 0, snapshotRevision: 0 },
      token,
    );
    const auditEvents = snap.events.filter((e) => e.type === "audit.provider.secret");
    assert.ok(auditEvents.length >= 3);
    const allowedApiAudit = auditEvents
      .map((e) => JSON.parse(e.payloadJson))
      .find((p) => p.decision === "allowed" && p.secretHash === sha256Hex(API_SECRET));
    assert.ok(allowedApiAudit);
    assert.equal(allowedApiAudit.secretLength, [...API_SECRET].length);

    const { allEventsText, allProvidersText } = withDb(dbPath, (dumpDb) => ({
      allEventsText: JSON.stringify(dumpDb.prepare("SELECT * FROM events").all()),
      allProvidersText: JSON.stringify(dumpDb.prepare("SELECT * FROM providers").all()),
    }));
    for (const secretNeedle of [API_SECRET, OAUTH_SECRET, "stale-retired-api-secret", "keep-before-abort", "aborted-rotation"]) {
      assert.equal(allEventsText.includes(secretNeedle), false);
      assert.equal(allProvidersText.includes(secretNeedle), false);
    }
  } finally {
    client?.close();
    await host?.stop().catch(() => {});
    await fixture?.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Python-vs-Node dual-host parity across all 11 Provider RPCs, lease fencing, and Python->Node->Python DB interop", {
  skip: !existsSync(PYTHON_BIN),
}, async () => {
  const dir = makeTempDir("nh-prov-parity-");
  const ws = join(dir, "ws");
  mkdirSync(ws, { mode: 0o700 });

  try {
    // Part A: Run identical script against independent Python and Node hosts and compare outputs/error codes.
    const runParityScript = async (kind) => {
      const subDir = join(dir, `parity-${kind}`);
      mkdirSync(subDir, { mode: 0o700 });
      const sock = join(subDir, "host.sock");
      const dbPath = join(subDir, "host.sqlite");
      const tok = randomBytes(32).toString("hex");
      let srv = null;
      let cli = null;

      const errCode = (p) => p.then(() => 0, (e) => e.code);
      try {
        srv =
          kind === "node"
            ? await startNodeHostServer({ socketPath: sock, dbPath, authToken: tok, protoPath: PROTO_PATH })
            : await spawnHostChild("python", { socketPath: sock, dbPath, authToken: tok }).startPromise;
        if (kind === "python") assert.equal(srv.ok, true, srv.reason);
        cli = createRawHostClient(sock);
        const hs = await callRpc(cli, "Handshake", { protocolVersion: 1, principal: "electron-main" }, tok);
        const sess = await callRpc(cli, "CreateSession", { projectRoot: ws, title: "Parity" }, tok);

        const c1 = await callRpc(
          cli,
          "CreateProvider",
          {
            id: "p1",
            name: "One",
            vendorKey: "openai",
            baseUrl: "https://one.example.test/v1",
            apiStyle: "chat_completions",
            authKind: "api_key_and_base_url",
            modelsJson: JSON.stringify([{ id: "m1", name: "M1", contextWindow: 8192 }]),
            defaultModelId: "m1",
            configJson: JSON.stringify({ k: 1 }),
            secretValue: "sec-one-\u00e9",
          },
          tok,
        );
        const c2 = await callRpc(
          cli,
          "CreateProvider",
          { id: "p2", name: "Two", authKind: "none", enabled: false },
          tok,
        );
        const dupCode = await errCode(callRpc(cli, "CreateProvider", { id: "p1", name: "Dup" }, tok));
        const emptyNameCode = await errCode(callRpc(cli, "CreateProvider", { name: "   " }, tok));

        const reordered = await callRpc(
          cli,
          "ReorderProviders",
          { id: "p2", targetId: "p1", placement: "before" },
          tok,
        );
        const listActive = await callRpc(cli, "ListProviders", { includeDisabled: false }, tok);
        const listAll = await callRpc(cli, "ListProviders", { includeDisabled: true }, tok);

        const cached1 = await callRpc(
          cli,
          "CacheProviderModels",
          {
            providerId: "p1",
            modelsJson: JSON.stringify([{ id: "m1", capabilities: ["vision"] }, { id: "m2" }]),
            complete: true,
            expectedBaseUrl: "https://one.example.test/v1",
            expectedApiStyle: "chat_completions",
          },
          tok,
        );
        const cachedStale = await callRpc(
          cli,
          "CacheProviderModels",
          {
            providerId: "p1",
            modelsJson: JSON.stringify([{ id: "m3" }]),
            complete: true,
            expectedBaseUrl: "https://stale.example.test/v1",
          },
          tok,
        );
        const modelsP1 = await callRpc(cli, "ListProviderModels", { providerId: "p1" }, tok);

        const pluginSynced = await callRpc(
          cli,
          "SyncPluginProviders",
          {
            pluginId: "plug.a",
            providers: [
              {
                id: "gw",
                name: "GW",
                authKind: "oauth",
                baseUrl: "https://gw.example.test/v1",
                modelsJson: JSON.stringify([{ id: "gw-1" }]),
              },
            ],
            enabled: true,
          },
          tok,
        );
        const pluginUpdateCode = await errCode(
          callRpc(cli, "UpdateProvider", { id: "plugin:plug.a:gw", name: "X" }, tok),
        );
        const pluginDeleteCode = await errCode(
          callRpc(cli, "DeleteProvider", { id: "plugin:plug.a:gw" }, tok),
        );

        withDb(dbPath, (db) => {
          db.exec(`
            INSERT INTO turns(id, session_id, task_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms)
            VALUES
              ('t_ok', '${sess.id}', NULL, 3, 'agent-runtime', 'tok_ok', ${Date.now() + 60_000}, 'running', 100, 100),
              ('t_exp', '${sess.id}', NULL, 3, 'agent-runtime', 'tok_exp', 1, 'running', 101, 101),
              ('t_task', '${sess.id}', 'task_1', 3, 'agent-runtime', 'tok_task', ${Date.now() + 60_000}, 'running', 102, 102);
          `);
        });

        const resOk = await callRpc(
          cli,
          "ResolveProviderSecret",
          {
            sessionId: sess.id,
            providerId: "p1",
            purpose: "chat",
            turnId: "t_ok",
            runtimeGeneration: 3,
            owner: "agent-runtime",
            leaseToken: "tok_ok",
            principal: "agent-runtime",
          },
          tok,
        );
        const resNone = await callRpc(
          cli,
          "ResolveProviderSecret",
          { sessionId: sess.id, providerId: "p2", principal: "electron-main" },
          tok,
        );
        const resUntrusted = await errCode(
          callRpc(cli, "ResolveProviderSecret", { sessionId: sess.id, providerId: "p1", principal: "plugin:x" }, tok),
        );
        const resWrongLease = await errCode(
          callRpc(
            cli,
            "ResolveProviderSecret",
            {
              sessionId: sess.id,
              providerId: "p1",
              turnId: "t_ok",
              runtimeGeneration: 3,
              owner: "agent-runtime",
              leaseToken: "bad",
              principal: "agent-runtime",
            },
            tok,
          ),
        );
        const resExpired = await errCode(
          callRpc(
            cli,
            "ResolveProviderSecret",
            {
              sessionId: sess.id,
              providerId: "p1",
              turnId: "t_exp",
              runtimeGeneration: 3,
              owner: "agent-runtime",
              leaseToken: "tok_exp",
              principal: "agent-runtime",
            },
            tok,
          ),
        );
        const resTask = await errCode(
          callRpc(
            cli,
            "ResolveProviderSecret",
            {
              sessionId: sess.id,
              providerId: "p1",
              turnId: "t_task",
              runtimeGeneration: 3,
              owner: "agent-runtime",
              leaseToken: "tok_task",
              principal: "agent-runtime",
            },
            tok,
          ),
        );

        const cleared = await callRpc(cli, "SetProviderSecret", { id: "p1", secretValue: "" }, tok);
        const resMissing = await errCode(
          callRpc(cli, "ResolveProviderSecret", { sessionId: sess.id, providerId: "p1", principal: "electron-main" }, tok),
        );

        const delOk = await callRpc(cli, "DeleteProvider", { id: "p2" }, tok);
        const delMissing = await callRpc(cli, "DeleteProvider", { id: "p2" }, tok);

        const snap = await callRpc(
          cli,
          "GetSnapshot",
          { sessionId: sess.id, lastSeenRevision: 0, snapshotRevision: 0 },
          tok,
        );

        return {
          hasCaps: ["providers", "credentials.provider", "provider.secret"].every((c) =>
            hs.capabilities.includes(c),
          ),
          c1: normalizeProviderForParity(c1.provider),
          c2: normalizeProviderForParity(c2.provider),
          dupCode,
          emptyNameCode,
          reordered: reordered.moved,
          activeIds: listActive.providers.map((p) => p.id),
          allIds: listAll.providers.map((p) => p.id),
          cachedCount: cached1.cached,
          cachedStale,
          modelsP1: JSON.parse(modelsP1.modelsJson),
          pluginSynced: pluginSynced.providers.map(normalizeProviderForParity),
          pluginUpdateCode,
          pluginDeleteCode,
          resOk,
          resNone,
          resUntrusted,
          resWrongLease,
          resExpired,
          resTask,
          clearedHasSecret: cleared.provider.hasSecret,
          resMissing,
          delOk: delOk.ok,
          delMissing: delMissing.ok,
          auditDecisions: snap.events
            .filter((e) => e.type === "audit.provider.secret")
            .map((e) => {
              const p = JSON.parse(e.payloadJson);
              return { decision: p.decision, reason: p.reason ?? "", secretLength: p.secretLength };
            }),
          hasInterruptedTurnEvent: snap.events.some((e) => e.type === "turn.interrupted"),
        };
      } finally {
        cli?.close();
        await srv?.stop?.().catch(() => {});
      }
    };

    const nodeOut = await runParityScript("node");
    const pyOut = await runParityScript("python");
    assert.deepEqual(nodeOut, pyOut);

    // Part B: Shared-DB Python -> Node -> Python interop.
    const interopDir = join(dir, "interop");
    mkdirSync(interopDir, { mode: 0o700 });
    const sock = join(interopDir, "host.sock");
    const dbPath = join(interopDir, "host.sqlite");

    // 1. Python seeds providers, OAuth secret, ordering, and model cache.
    const pyTok1 = "1".repeat(64);
    let py1 = null;
    let pyCli1 = null;
    try {
      py1 = await spawnHostChild("python", { socketPath: sock, dbPath, authToken: pyTok1 }).startPromise;
      assert.equal(py1.ok, true, py1.reason);
      pyCli1 = createRawHostClient(sock);
      await callRpc(
        pyCli1,
        "CreateProvider",
        {
          id: "py-prov-1",
          name: "Python Seeded",
          baseUrl: "https://py.example.test/v1",
          apiStyle: "chat_completions",
          modelsJson: JSON.stringify([{ id: "py-m1", name: "Py M1" }]),
          defaultModelId: "py-m1",
          secretValue: "py-secret-\u4e2d\u6587",
        },
        pyTok1,
      );
      await callRpc(
        pyCli1,
        "CreateProvider",
        { id: "py-prov-2", name: "Python Second", authKind: "none" },
        pyTok1,
      );
      await callRpc(
        pyCli1,
        "ReorderProviders",
        { id: "py-prov-2", targetId: "py-prov-1", placement: "before" },
        pyTok1,
      );
      await callRpc(
        pyCli1,
        "CacheProviderModels",
        { providerId: "py-prov-1", modelsJson: JSON.stringify([{ id: "py-cached" }]), complete: true },
        pyTok1,
      );
      await callRpc(
        pyCli1,
        "SyncPluginProviders",
        {
          pluginId: "interop.plug",
          providers: [{ id: "oauth", name: "Interop OAuth", authKind: "oauth", modelsJson: '[{"id":"o1"}]' }],
          enabled: true,
        },
        pyTok1,
      );
      await callRpc(
        pyCli1,
        "SetSecret",
        { secretRef: secretRefForProviderOauth("plugin:interop.plug:oauth"), value: '{"accessToken":"py-oauth"}' },
        pyTok1,
      );
    } finally {
      pyCli1?.close();
      await py1?.stop?.("SIGTERM").catch(() => {});
    }

    // 2. Node opens the Python profile, reads/resolves everything, updates/rotates, and adds a Node provider.
    const nodeTok = "2".repeat(64);
    let nodeSrv = null;
    let nodeCli = null;
    try {
      nodeSrv = await startNodeHostServer({ socketPath: sock, dbPath, authToken: nodeTok, protoPath: PROTO_PATH });
      nodeCli = createRawHostClient(sock);
      const list = await callRpc(nodeCli, "ListProviders", { includeDisabled: true }, nodeTok);
      assert.deepEqual(
        list.providers.map((p) => p.id),
        ["py-prov-2", "py-prov-1", "plugin:interop.plug:oauth"],
      );
      assert.equal(list.providers[1].hasSecret, true);
      assert.equal(list.providers[2].hasOauth, true);
      assert.equal(
        (await callRpc(nodeCli, "ResolveProviderSecret", { sessionId: "", providerId: "py-prov-1", principal: "electron-main" }, nodeTok))
          .secretValue,
        "py-secret-\u4e2d\u6587",
      );

      await callRpc(nodeCli, "SetProviderSecret", { id: "py-prov-1", secretValue: "rotated-by-node" }, nodeTok);
      await callRpc(
        nodeCli,
        "CreateProvider",
        { id: "node-prov", name: "Node Added", secretValue: "node-secret-val" },
        nodeTok,
      );
      await callRpc(nodeCli, "DeleteProvider", { id: "py-prov-2" }, nodeTok);
    } finally {
      nodeCli?.close();
      await nodeSrv?.stop().catch(() => {});
    }

    // 3. Python reopens the shared profile and verifies Node mutations & secrets cleanly.
    const pyTok2 = "3".repeat(64);
    let py2 = null;
    let pyCli2 = null;
    try {
      py2 = await spawnHostChild("python", { socketPath: sock, dbPath, authToken: pyTok2 }).startPromise;
      assert.equal(py2.ok, true, py2.reason);
      pyCli2 = createRawHostClient(sock);
      const list = await callRpc(pyCli2, "ListProviders", { includeDisabled: true }, pyTok2);
      assert.deepEqual(
        list.providers.map((p) => p.id),
        ["py-prov-1", "plugin:interop.plug:oauth", "node-prov"],
      );
      assert.equal(
        (await callRpc(pyCli2, "ResolveProviderSecret", { sessionId: "", providerId: "py-prov-1", principal: "electron-main" }, pyTok2))
          .secretValue,
        "rotated-by-node",
      );
      assert.equal(
        (await callRpc(pyCli2, "ResolveProviderSecret", { sessionId: "", providerId: "node-prov", principal: "electron-main" }, pyTok2))
          .secretValue,
        "node-secret-val",
      );
      const models = JSON.parse(
        (await callRpc(pyCli2, "ListProviderModels", { providerId: "py-prov-1" }, pyTok2)).modelsJson,
      );
      assert.deepEqual(
        models.map((m) => m.modelId),
        ["py-m1", "py-cached"],
      );
    } finally {
      pyCli2?.close();
      await py2?.stop?.("SIGTERM").catch(() => {});
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Providers post-review gaps: real AgentRuntime api_key_and_base_url turn-lease resolution and SyncPluginProviders endpoint change cache clear", async () => {
  const dir = makeTempDir("nh-prov-gaps-");
  const workspace = join(dir, "workspace");
  mkdirSync(workspace, { mode: 0o700 });
  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");
  const token = randomBytes(32).toString("hex");

  const LIVE_SECRET = "sk-live-runtime-lease-secret-777";
  let server = null;
  let host = null;
  let rawClient = null;
  let client = null;
  let agent = null;

  try {
    const authHeadersSeen = [];
    server = createServer(async (req, res) => {
      let rawBody = "";
      for await (const chunk of req) rawBody += chunk;
      authHeadersSeen.push(req.headers.authorization ?? "");
      if (req.headers.authorization !== `Bearer ${LIVE_SECRET}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad auth" } }));
        return;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(
        `data: ${JSON.stringify({ id: "chatcmpl-live", object: "chat.completion.chunk", created: 1700000000, model: "live-auth-model", choices: [{ index: 0, delta: { role: "assistant", content: "Authed OK" }, finish_reason: null }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ id: "chatcmpl-live", object: "chat.completion.chunk", created: 1700000000, model: "live-auth-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    rawClient = createRawHostClient(socketPath);
    client = new PythonHostClient({ socketPath, authToken: token, protoPath: PROTO_PATH });
    await client.connect();
    agent = new PythonHostAgent({ client, onEvent: () => {} });

    const sess = await client.createSession(workspace, "Runtime Secret Turn");
    const createdProv = await callRpc(
      rawClient,
      "CreateProvider",
      {
        id: "live-auth-prov",
        name: "Live Auth",
        vendorKey: "custom",
        baseUrl,
        apiStyle: "openai-completions",
        authKind: "api_key_and_base_url",
        modelsJson: JSON.stringify([{ id: "live-auth-model", name: "Live Auth", enabled: true }]),
        defaultModelId: "live-auth-model",
        secretValue: LIVE_SECRET,
      },
      token,
    );
    assert.equal(createdProv.provider.hasSecret, true);

    const run = await agent.runTurn({
      sessionId: sess.id,
      projectPath: workspace,
      content: "Test live provider secret",
      provider: {
        id: "live-auth-prov",
        name: "Live Auth",
        vendorKey: "custom",
        baseUrl,
        apiStyle: "openai-completions",
        authKind: "api_key_and_base_url",
        hasSecret: true,
        enabled: true,
        modelId: "live-auth-model",
        models: [{ id: "live-auth-model", name: "Live Auth", enabled: true }],
      },
    });
    assert.equal(run.result.status, "completed");
    assert.deepEqual(authHeadersSeen, [`Bearer ${LIVE_SECRET}`]);
    const eventsText = withDb(dbPath, (db) => JSON.stringify(db.prepare("SELECT * FROM events WHERE session_id = ?").all(sess.id)));
    assert.equal(eventsText.includes(LIVE_SECRET), false);
    assert.ok(eventsText.includes("audit.provider.secret"));

    // SyncPluginProviders clears cached models when baseUrl or apiStyle changes
    await callRpc(
      rawClient,
      "SyncPluginProviders",
      {
        pluginId: "plug.cache",
        providers: [
          {
            id: "ep",
            name: "Plug Ep",
            vendorKey: "plug",
            baseUrl: "http://127.0.0.1:9001/v1",
            apiStyle: "openai-completions",
            authKind: "none",
            modelsJson: JSON.stringify([{ id: "plug-m1" }]),
          },
        ],
        enabled: true,
      },
      token,
    );
    const fullPlugId = "plugin:plug.cache:ep";
    await callRpc(
      rawClient,
      "CacheProviderModels",
      {
        providerId: fullPlugId,
        modelsJson: JSON.stringify([{ id: "plug-cached" }]),
        complete: true,
        expectedBaseUrl: "http://127.0.0.1:9001/v1",
        expectedApiStyle: "openai-completions",
      },
      token,
    );
    assert.equal(
      JSON.parse((await callRpc(rawClient, "ListProviderModels", { providerId: fullPlugId }, token)).modelsJson)
        .some((m) => m.modelId === "plug-cached"),
      true,
    );

    // Changing baseUrl clears cached models
    await callRpc(
      rawClient,
      "SyncPluginProviders",
      {
        pluginId: "plug.cache",
        providers: [
          {
            id: "ep",
            name: "Plug Ep",
            vendorKey: "plug",
            baseUrl: "http://127.0.0.1:9002/v1",
            apiStyle: "openai-completions",
            authKind: "none",
            modelsJson: JSON.stringify([{ id: "plug-m1" }]),
          },
        ],
        enabled: true,
      },
      token,
    );
    assert.equal(
      JSON.parse((await callRpc(rawClient, "ListProviderModels", { providerId: fullPlugId }, token)).modelsJson)
        .some((m) => m.modelId === "plug-cached"),
      false,
    );

    // Re-cache on new baseUrl, then change apiStyle -> cache clears again
    await callRpc(
      rawClient,
      "CacheProviderModels",
      {
        providerId: fullPlugId,
        modelsJson: JSON.stringify([{ id: "plug-cached-2" }]),
        complete: true,
        expectedBaseUrl: "http://127.0.0.1:9002/v1",
        expectedApiStyle: "openai-completions",
      },
      token,
    );
    await callRpc(
      rawClient,
      "SyncPluginProviders",
      {
        pluginId: "plug.cache",
        providers: [
          {
            id: "ep",
            name: "Plug Ep",
            vendorKey: "plug",
            baseUrl: "http://127.0.0.1:9002/v1",
            apiStyle: "anthropic-messages",
            authKind: "none",
            modelsJson: JSON.stringify([{ id: "plug-m1" }]),
          },
        ],
        enabled: true,
      },
      token,
    );
    assert.equal(
      JSON.parse((await callRpc(rawClient, "ListProviderModels", { providerId: fullPlugId }, token)).modelsJson)
        .some((m) => m.modelId === "plug-cached-2"),
      false,
    );
  } finally {
    await agent?.dispose().catch(() => {});
    client?.close();
    rawClient?.close();
    await host?.stop().catch(() => {});
    await new Promise((r) => (server ? server.close(r) : r()));
    rmSync(dir, { recursive: true, force: true });
  }
});
