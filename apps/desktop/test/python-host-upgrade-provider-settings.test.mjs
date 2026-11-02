import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PythonHostClient } = await import("../electron/main/python-host-client.ts");
const { PythonHostAgent } = await import("../electron/main/python-host-agent.ts");

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const pythonBin = join(repoRoot, "apps/python-host/.venv/bin/python");
const protoPath = join(repoRoot, "packages/host-protocol/proto/agent_host/v1/host.proto");
const pythonCwd = join(repoRoot, "apps/python-host");

function initRustV27Database(dbPath, projectPath, baseUrl, validSecret) {
  const setupScript = `
import sqlite3, sys
from pathlib import Path
from pi_host.secrets import SecretStore, secret_ref_for_provider

db_path = sys.argv[1]
proj_path = sys.argv[2]
base_url = sys.argv[3]
valid_secret = sys.argv[4]

data_dir = Path(db_path).parent
secrets = SecretStore(data_dir)

ref_valid = secret_ref_for_provider("prov_valid")
secrets.set(ref_valid, valid_secret)

conn = sqlite3.connect(db_path)
conn.executescript("""
PRAGMA user_version = 27;

CREATE TABLE projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_opened_at TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    project_id INTEGER REFERENCES projects(id),
    title TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    mode TEXT NOT NULL DEFAULT 'agent',
    permission_mode TEXT NOT NULL DEFAULT 'inherit'
);

CREATE TABLE turns (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    error_code TEXT,
    usage_json TEXT
);

CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    turn_id TEXT,
    role TEXT NOT NULL,
    text TEXT,
    tool_name TEXT,
    is_error INTEGER NOT NULL DEFAULT 0,
    seq INTEGER NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE kv (
    ns TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (ns, key)
);

CREATE TABLE providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    vendor_key TEXT NOT NULL DEFAULT 'custom',
    type TEXT NOT NULL DEFAULT 'openai_compatible',
    protocol TEXT NOT NULL DEFAULT 'openai_compatible',
    api_style TEXT,
    auth_kind TEXT NOT NULL DEFAULT 'api_key_and_base_url',
    base_url TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    secret_ref TEXT,
    default_model_id TEXT,
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE models (
    provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
    model_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'user',
    capabilities_json TEXT NOT NULL DEFAULT '[]',
    context_window INTEGER,
    max_output_tokens INTEGER,
    deprecated INTEGER NOT NULL DEFAULT 0,
    discovery_state TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (provider_id, model_id)
);

CREATE TABLE secrets_meta (
    secret_ref TEXT PRIMARY KEY,
    owner_kind TEXT NOT NULL DEFAULT 'provider',
    owner_id TEXT,
    kind TEXT NOT NULL DEFAULT 'api_key',
    backend TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
""")

conn.execute(
    "INSERT INTO projects (id, path, name, created_at, last_opened_at, pinned) VALUES (1, ?, 'Upgraded Project', '2026-10-20T10:00:00Z', '2026-10-25T12:00:00Z', 1)",
    (proj_path,)
)
conn.execute(
    "INSERT INTO sessions (id, project_id, title, created_at, updated_at, deleted_at, mode, permission_mode) VALUES ('sess-upgraded-1', 1, 'Upgraded Session', '2026-10-20T10:05:00Z', '2026-10-25T12:30:00Z', NULL, 'agent', 'inherit')"
)

# App settings and unrelated settings
conn.execute(
    "INSERT INTO kv (ns, key, value_json, updated_at) VALUES ('app', 'app', '{\\"theme\\": \\"dark\\", \\"language\\": \\"zh\\", \\"defaultProviderId\\": \\"prov_valid\\"}', 1700000000)"
)
conn.execute(
    "INSERT INTO kv (ns, key, value_json, updated_at) VALUES ('custom_plugin', 'settings', '{\\"unrelated_key\\": 999}', 1700000000)"
)

# Providers: one valid with secret, one missing secret
conn.execute(
    "INSERT INTO providers (id, name, vendor_key, api_style, auth_kind, base_url, enabled, secret_ref, default_model_id, config_json, created_at, updated_at) VALUES ('prov_valid', 'Valid Migrated Provider', 'custom', 'openai-chat', 'api_key', ?, 1, ?, 'fixture-model', '{}', 1700000000, 1700000000)",
    (base_url, ref_valid)
)
conn.execute(
    "INSERT INTO providers (id, name, vendor_key, api_style, auth_kind, base_url, enabled, secret_ref, default_model_id, config_json, created_at, updated_at) VALUES ('prov_missing', 'Missing Secret Provider', 'custom', 'openai-chat', 'api_key', ?, 1, 'secret:provider:prov_missing:api_key', 'fixture-model', '{}', 1700000000, 1700000000)",
    (base_url,)
)

# Models
conn.execute(
    "INSERT INTO models (provider_id, model_id, display_name, capabilities_json, context_window, max_output_tokens, updated_at) VALUES ('prov_valid', 'fixture-model', 'Fixture Model', '[]', 128000, 4096, 1700000000)"
)
conn.execute(
    "INSERT INTO models (provider_id, model_id, display_name, capabilities_json, context_window, max_output_tokens, updated_at) VALUES ('prov_missing', 'fixture-model', 'Fixture Model', '[]', 128000, 4096, 1700000000)"
)

conn.commit()
conn.close()
`;
  execFileSync(pythonBin, ["-c", setupScript, dbPath, projectPath, baseUrl, validSecret], {
    cwd: pythonCwd,
    env: { ...process.env, PYTHONPATH: pythonCwd },
  });
}

async function startHost(root) {
  const authToken = randomBytes(32).toString("hex");
  const child = spawn(
    pythonBin,
    ["-m", "pi_host.server", "--socket", join(root, "host.sock"), "--db", join(root, "host.sqlite")],
    {
      cwd: pythonCwd,
      stdio: ["pipe", "ignore", "pipe"],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "en_US.UTF-8" },
    },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8_000); });
  child.stdin.on("error", (error) => {
    if (error.code !== "EPIPE") stderr += error.message;
  });
  const closed = new Promise((resolveExit) => {
    child.once("error", (error) => resolveExit({ code: null, error }));
    child.once("close", (code) => resolveExit({ code }));
  });
  child.stdin.end(`${authToken}\n`);
  const options = {
    socketPath: join(root, "host.sock"),
    authToken,
    protoPath,
  };
  const client = new PythonHostClient(options);
  const stop = async () => {
    client.close();
    const force = setTimeout(() => child.kill("SIGKILL"), 3_000);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    try {
      return await closed;
    } finally {
      clearTimeout(force);
    }
  };
  try {
    await Promise.race([
      client.connect(),
      closed.then(({ error }) => {
        throw new Error(`Python Host exited during startup: ${error?.message ?? stderr}`);
      }),
    ]);
    await client.handshake("electron-main");
    return { client, options, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function startProviderFixture() {
  const requests = [];
  let currentExpectedSecret = "";
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = body ? JSON.parse(body) : {};
    requests.push({
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: payload,
    });
    if (currentExpectedSecret) {
      const authHeader = request.headers.authorization;
      if (authHeader !== `Bearer ${currentExpectedSecret}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Invalid bearer authorization" } }));
        return;
      }
    }
    const base = {
      id: randomBytes(8).toString("hex"),
      object: "chat.completion.chunk",
      created: 1,
      model: String(payload.model ?? "fixture-model"),
    };
    response.writeHead(200, {
      "cache-control": "no-cache",
      "content-type": "text/event-stream",
      connection: "keep-alive",
    });
    const writeChunk = (chunk) => {
      response.write(`data: ${JSON.stringify({ ...base, ...chunk })}\n\n`);
    };
    writeChunk({ choices: [{ index: 0, delta: { role: "assistant", content: "Upgraded provider reply" }, finish_reason: null }] });
    writeChunk({
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
    });
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Provider fixture did not bind");
  return {
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    setExpectedSecret: (secret) => { currentExpectedSecret = secret; },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolveClose, reject) => {
        server.close((error) => error ? reject(error) : resolveClose());
      });
    },
  };
}

test("upgrade Rust database provider bindings, settings, secret resolution and turn execution", async () => {
  const root = await mkdtemp(join(tmpdir(), "ph-upgrade-prov-"));
  const dbPath = join(root, "host.sqlite");
  const projectPath = join(root, "project");
  await mkdir(projectPath, { recursive: true });

  const initialSecret = "sk-migrated-valid-secret-42";
  const fixture = await startProviderFixture();
  fixture.setExpectedSecret(initialSecret);

  // 1. Prepare Rust v27 fixture database
  initRustV27Database(dbPath, projectPath, fixture.baseUrl, initialSecret);

  const host = await startHost(root);

  try {
    const { client } = host;

    const migratedSettings = await client.getSettings();
    assert.equal(migratedSettings.theme, "dark");
    assert.equal(migratedSettings.defaultProviderId, "prov_valid");
    const updatedSettings = await client.setSettings({
      ...migratedSettings,
      theme: "light",
      rpcRoundTrip: true,
    });
    assert.equal(updatedSettings.theme, "light");
    assert.equal((await client.getSettings()).rpcRoundTrip, true);

    // 2. Verify providers migrated
    const listRes = await client.listProviders();
    const provValid = listRes.providers.find((p) => p.id === "prov_valid");
    assert.ok(provValid, "prov_valid migrated");
    assert.equal(provValid.hasSecret, true, "prov_valid retains secret");
    assert.equal(provValid.name, "Valid Migrated Provider");

    const provMissing = listRes.providers.find((p) => p.id === "prov_missing");
    assert.ok(provMissing, "prov_missing migrated");
    assert.equal(provMissing.hasSecret, false, "prov_missing hasSecret is false");

    // 3. Complete turn with upgraded provider without re-entering secret
    const agent = new PythonHostAgent({ client });
    const turn1 = await agent.runTurn({
      sessionId: "sess-upgraded-1",
      projectPath,
      content: "Hello from migrated provider session",
      provider: {
        id: "prov_valid",
        name: "Valid Migrated Provider",
        modelId: "fixture-model",
        baseUrl: fixture.baseUrl,
        authKind: "api_key",
        hasSecret: true,
        apiStyle: "openai-chat",
        supportsReasoning: false,
        supportedThinkingLevels: ["off"],
      },
      userMessageId: "msg-user-upgraded-1",
    });

    assert.equal(turn1.result.status, "completed");
    assert.equal(fixture.requests.length, 1);
    assert.equal(fixture.requests[0].headers.authorization, `Bearer ${initialSecret}`);

    // 4. Missing secret provider turn fails safely with recoverable explicit state
    const turnFail = await agent.runTurn({
      sessionId: "sess-upgraded-1",
      projectPath,
      content: "Trying missing secret",
      provider: {
        id: "prov_missing",
        name: "Missing Secret Provider",
        modelId: "fixture-model",
        baseUrl: fixture.baseUrl,
        authKind: "api_key",
        hasSecret: false,
        apiStyle: "openai-chat",
        supportsReasoning: false,
        supportedThinkingLevels: ["off"],
      },
      userMessageId: "msg-user-upgraded-2",
    });
    assert.equal(turnFail.result.status, "error");
    assert.equal(turnFail.result.errorCode, "PROVIDER_SECRET_MISSING");

    // 5. Recover missing secret by injecting new secret
    const newSecret = "sk-new-recovered-secret-99";
    const updateRes = await client.setProviderSecret("prov_missing", newSecret);
    assert.equal(updateRes.provider?.hasSecret, true);

    const gotUpdated = await client.getProvider("prov_missing");
    assert.equal(gotUpdated.provider?.hasSecret, true);

    // 6. Complete turn with recovered provider
    fixture.setExpectedSecret(newSecret);
    const turn2 = await agent.runTurn({
      sessionId: "sess-upgraded-1",
      projectPath,
      content: "Recovered provider turn",
      provider: {
        id: "prov_missing",
        name: "Missing Secret Provider",
        modelId: "fixture-model",
        baseUrl: fixture.baseUrl,
        authKind: "api_key",
        hasSecret: true,
        apiStyle: "openai-chat",
        supportsReasoning: false,
        supportedThinkingLevels: ["off"],
      },
      userMessageId: "msg-user-upgraded-3",
    });
    assert.equal(turn2.result.status, "completed");
    assert.equal(fixture.requests[fixture.requests.length - 1].headers.authorization, `Bearer ${newSecret}`);

    // 7. Verify settings in kv preserved
    const checkSettingsScript = `
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
app_row = conn.execute("SELECT value_json FROM kv WHERE ns = 'app' AND key = 'app'").fetchone()
assert app_row is not None, "app setting missing"
assert "prov_valid" in app_row[0], "defaultProviderId missing"
plugin_row = conn.execute("SELECT value_json FROM kv WHERE ns = 'custom_plugin' AND key = 'settings'").fetchone()
assert plugin_row is not None, "plugin setting missing"
assert "999" in plugin_row[0], "plugin setting value missing"
conn.close()
`;
    execFileSync(pythonBin, ["-c", checkSettingsScript, dbPath]);
  } finally {
    await host.stop();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
});
