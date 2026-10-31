import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

function initRustV27Database(dbPath, sessionsDir, projectPath) {
  const setupScript = `
import sqlite3, sys
db_path = sys.argv[1]
proj_path = sys.argv[2]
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
CREATE TABLE plan_approvals (
    request_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    turn_id TEXT NOT NULL,
    tool_call_id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL DEFAULT 'plan',
    plan_json TEXT NOT NULL,
    title TEXT,
    question TEXT,
    status TEXT NOT NULL,
    action TEXT,
    target_permission_mode TEXT,
    feedback TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER,
    resolved_at INTEGER,
    error_code TEXT,
    version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE scheduled_tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    cadence TEXT NOT NULL DEFAULT 'manual',
    enabled INTEGER NOT NULL DEFAULT 1,
    project_id INTEGER,
    config_json TEXT NOT NULL DEFAULT '{}',
    last_run_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE task_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    session_id TEXT,
    status TEXT NOT NULL,
    error_code TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER
);
""")
conn.execute("INSERT INTO projects (id, path, name, created_at, last_opened_at, pinned) VALUES (?, ?, ?, ?, ?, ?)", (1, proj_path, 'Migrated Project', '2026-10-20T10:00:00Z', '2026-10-25T12:00:00Z', 1))
conn.execute("INSERT INTO sessions (id, project_id, title, created_at, updated_at, deleted_at, mode, permission_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ('migrated-session-1', 1, 'Migrated Session 1', '2026-10-20T10:05:00Z', '2026-10-25T12:30:00Z', None, 'agent', 'inherit'))
conn.execute("INSERT INTO turns (id, session_id, status, started_at, ended_at, error_code, usage_json) VALUES (?, ?, ?, ?, ?, ?, ?)", ('turn-old-1', 'migrated-session-1', 'completed', '2026-10-20T10:06:00Z', '2026-10-20T10:07:00Z', None, '{"total_tokens": 50}'))
conn.execute("INSERT INTO messages (id, session_id, turn_id, role, text, tool_name, is_error, seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ('msg-old-1', 'migrated-session-1', 'turn-old-1', 'user', 'Initial prompt from old rust host', None, 0, 1, '2026-10-20T10:06:01Z'))
conn.execute("INSERT INTO messages (id, session_id, turn_id, role, text, tool_name, is_error, seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ('msg-old-2', 'migrated-session-1', 'turn-old-1', 'assistant', 'Initial answer from old rust host', None, 0, 2, '2026-10-20T10:06:05Z'))
conn.commit()
conn.close()
`;
  execFileSync(pythonBin, ["-c", setupScript, dbPath, projectPath]);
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
    writeChunk({ choices: [{ index: 0, delta: { role: "assistant", content: "Echo: Continued from upgraded Rust session" }, finish_reason: null }] });
    writeChunk({
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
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
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolveClose, reject) => {
        server.close((error) => error ? reject(error) : resolveClose());
      });
    },
  };
}

test("upgrade Rust database and seamlessly continue conversation under Python Host", async () => {
  const root = await mkdtemp(join(tmpdir(), "ph-upgrade-rust-"));
  const dbPath = join(root, "host.sqlite");
  const sessionsDir = join(root, "sessions");
  const projectPath = join(root, "project");
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(projectPath, { recursive: true });

  // 1. Prepare Rust v27 fixture database
  initRustV27Database(dbPath, sessionsDir, projectPath);

  // Write session transcript jsonl
  const transcriptFile = join(sessionsDir, "migrated-session-1.jsonl");
  const line1 = JSON.stringify({
    type: "message",
    message: {
      id: "msg-old-1",
      role: "user",
      blocks: [{ type: "text", text: "Initial prompt from old rust host" }],
      created_at: "2026-10-20T10:06:01Z",
      meta: { turnId: "turn-old-1" },
    },
  });
  const line2 = JSON.stringify({
    type: "message",
    message: {
      id: "msg-old-2",
      role: "assistant",
      blocks: [{ type: "text", text: "Initial answer from old rust host" }],
      created_at: "2026-10-20T10:06:05Z",
      meta: { turnId: "turn-old-1" },
    },
  });
  const line3 = JSON.stringify({
    type: "compaction",
    compaction: {
      id: "comp-old-1",
      summary: "Summary of earlier messages",
      firstKeptMessageId: "msg-old-1",
      throughMessageId: "msg-old-1",
      tokensBefore: 200,
      createdAt: "2026-10-20T10:07:00Z",
      modelId: "gpt-4o",
      providerId: "openai",
    },
  });
  await writeFile(transcriptFile, `${line1}\n${line2}\n${line3}\n`, "utf8");

  const fixture = await startProviderFixture();
  const host = await startHost(root);

  try {
    const { client } = host;

    // 2. Verify upgraded session exists in Python Host
    const session = await client.getSession("migrated-session-1");
    assert.ok(session, "Session exists in Python Host");
    assert.equal(session.id, "migrated-session-1");
    assert.equal(session.title, "Migrated Session 1");
    assert.equal(session.status, "active");

    // Check session snapshot has messages and compactions
    const snap = await client.getSnapshot("migrated-session-1");
    assert.ok(snap.session.messagesJson?.length >= 2, "Transcript messages migrated");
    assert.equal(snap.session.compactionsJson?.length, 1, "Compaction migrated");

    // 3. Continue the conversation under Python Host
    const agent = new PythonHostAgent({ client });
    const providerConfig = {
      id: "fixture-upgrade",
      name: "Fixture Provider",
      modelId: "fixture-model",
      baseUrl: fixture.baseUrl,
      authKind: "none",
      hasSecret: false,
      apiStyle: "openai-chat",
      supportsReasoning: false,
      supportedThinkingLevels: ["off"],
    };

    const newTurn = await agent.runTurn({
      sessionId: "migrated-session-1",
      projectPath,
      content: "Continue conversation under Python host",
      provider: providerConfig,
      userMessageId: "msg-new-user-1",
    });

    assert.equal(newTurn.result.status, "completed");
    assert.equal(fixture.requests.length, 1);
    const reqMsgs = fixture.requests[0].body.messages;
    assert.ok(reqMsgs.some((m) => m.content.includes("Continue conversation under Python host")));

    // 4. Verify new turn messages persisted in snapshot
    const updatedSnap = await client.getSnapshot("migrated-session-1");
    const updatedMsgs = updatedSnap.session.messagesJson.map((j) => JSON.parse(j));
    assert.ok(updatedMsgs.some((m) => m.id === "msg-new-user-1"));
    assert.ok(updatedMsgs.some((m) => m.content && m.content.includes("Echo: Continued from upgraded Rust session")));
  } finally {
    await host.stop();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
});
