import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PythonHostClient } = await import("../electron/main/python-host-client.ts");
const { PythonHostAgent } = await import("../electron/main/python-host-agent.ts");
const { PythonReadTurn } = await import("../electron/main/python-read-turn.ts");

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const pythonBin = join(repoRoot, "apps/python-host/.venv/bin/python");
const protoPath = join(repoRoot, "packages/host-protocol/proto/agent_host/v1/host.proto");
const pythonCwd = join(repoRoot, "apps/python-host");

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

function messageText(msg) {
  if (typeof msg?.content === "string") return msg.content;
  if (Array.isArray(msg?.content)) {
    return msg.content.map((c) => (typeof c === "string" ? c : c?.text ?? "")).join("");
  }
  return "";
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
    writeChunk({ choices: [{ index: 0, delta: { role: "assistant", content: `Echo ${requests.length}: OK` }, finish_reason: null }] });
    writeChunk({
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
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

test("Python host conversation continuation, compaction persistence, model context recovery across restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "ph-continue-context-"));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  const fixture = await startProviderFixture();
  let host = await startHost(root);

  try {
    const { client } = host;
    const providerConfig = {
      id: "fixture-continue",
      name: "Fixture Provider",
      modelId: "fixture-model",
      baseUrl: fixture.baseUrl,
      authKind: "none",
      hasSecret: false,
      apiStyle: "openai-chat",
      supportsReasoning: false,
      supportedThinkingLevels: ["off"],
    };

    const session = await client.createSession(project, "Context Continuation Session");
    const agent = new PythonHostAgent({ client });

    // 1. Run Turn 1
    const turn1 = await agent.runTurn({
      sessionId: session.id,
      projectPath: project,
      content: "Hello from turn 1",
      provider: providerConfig,
      userMessageId: "user-msg-turn-1",
    });

    assert.equal(turn1.result.status, "completed");
    assert.equal(fixture.requests.length, 1);
    const req1Messages = fixture.requests[0].body.messages;
    assert.ok(req1Messages.some((m) => m.role === "user" && m.content.includes("Hello from turn 1")));

    // Durable turn 1 messages
    const snap1 = await client.getSnapshot(session.id);
    const snap1Messages = snap1.session.messagesJson?.map((j) => JSON.parse(j)) ?? [];
    assert.ok(snap1Messages.length >= 2);
    const asst1 = snap1Messages.find((m) => m.role === "assistant");
    assert.ok(asst1, "Assistant message committed");
    assert.ok(asst1.turnUsage, "Turn usage persisted durably");

    // 2. Append compaction checkpoint summarizing turn 1
    const compactionRecord = await client.appendCompaction(session.id, {
      id: "compaction-checkpoint-1",
      summary: "Compacted summary of turn 1 conversation",
      throughMessageId: asst1.id,
      tokensBefore: 500,
      retainedTail: [
        { role: "user", content: "Retained user preference" },
      ],
      details: { generation: 1, retainedTailShape: "recent_window" },
    });

    assert.equal(compactionRecord.id, "compaction-checkpoint-1");
    assert.equal(compactionRecord.throughMessageId, asst1.id);

    // Verify session now has compaction in protobuf projection
    const snapWithCompaction = await client.getSnapshot(session.id);
    assert.ok(snapWithCompaction.session.compactionsJson?.length === 1);
    const readBackCompaction = JSON.parse(snapWithCompaction.session.compactionsJson[0]);
    assert.equal(readBackCompaction.id, "compaction-checkpoint-1");
    assert.equal(readBackCompaction.summary, "Compacted summary of turn 1 conversation");

    // 3. Run Turn 2: continuation
    const turn2 = await agent.runTurn({
      sessionId: session.id,
      projectPath: project,
      content: "Continuation turn 2 query",
      provider: providerConfig,
      userMessageId: "user-msg-turn-2",
    });

    assert.equal(turn2.result.status, "completed");
    assert.equal(fixture.requests.length, 2);

    // Context assembly check: Turn 2 request context uses compaction checkpoint
    const req2Messages = fixture.requests[1].body.messages;
    const summaryMsg = req2Messages.find((m) => messageText(m).includes("Compacted summary of turn 1"));
    assert.ok(summaryMsg, "Compacted summary present in model context assembly");
    assert.ok(req2Messages.some((m) => messageText(m).includes("Continuation turn 2 query")), "New query present");

    // Visible transcript check: Full visible messages are kept intact, not truncated
    const snap2 = await client.getSnapshot(session.id);
    const snap2Messages = snap2.session.messagesJson?.map((j) => JSON.parse(j)) ?? [];
    const userMsgIds = snap2Messages.filter((m) => m.role === "user").map((m) => m.id);
    assert.deepEqual(userMsgIds, ["user-msg-turn-1", "user-msg-turn-2"]);
    assert.equal(new Set(snap2Messages.map((m) => m.id)).size, snap2Messages.length, "No duplicate messages");

    // 4. Test restart recovery: restart Python host and continue
    await host.stop();
    host = await startHost(root);

    const client2 = host.client;
    const sessionRestored = await client2.getSession(session.id);
    assert.ok(sessionRestored.compactionsJson?.length === 1);
    const restoredCompaction = JSON.parse(sessionRestored.compactionsJson[0]);
    assert.equal(restoredCompaction.id, "compaction-checkpoint-1");

    // PythonReadTurn desktop route projection
    const readTurn = new PythonReadTurn({
      client: client2,
      provider: providerConfig,
      emit: () => {},
    });

    const readTurnDetail = await readTurn.getSession(session.id);
    assert.equal(readTurnDetail.session.id, session.id);
    assert.equal(readTurnDetail.session.compaction?.id, "compaction-checkpoint-1");
    assert.equal(readTurnDetail.session.compactions?.length, 1);
    assert.equal(readTurnDetail.session.messages.length, snap2Messages.length);

    // 5. Run Turn 3 on restored session
    const agent2 = new PythonHostAgent({ client: client2 });
    const turn3 = await agent2.runTurn({
      sessionId: session.id,
      projectPath: project,
      content: "Continuation turn 3 after restart",
      provider: providerConfig,
      userMessageId: "user-msg-turn-3",
    });

    assert.equal(turn3.result.status, "completed");
    assert.equal(fixture.requests.length, 3);
    const req3Messages = fixture.requests[2].body.messages;
    assert.ok(req3Messages.some((m) => messageText(m).includes("Continuation turn 3 after restart")));

    const finalSnap = await client2.getSnapshot(session.id);
    const finalMessages = finalSnap.session.messagesJson?.map((j) => JSON.parse(j)) ?? [];
    const finalUserIds = finalMessages.filter((m) => m.role === "user").map((m) => m.id);
    assert.deepEqual(finalUserIds, ["user-msg-turn-1", "user-msg-turn-2", "user-msg-turn-3"]);
    assert.equal(new Set(finalMessages.map((m) => m.id)).size, finalMessages.length, "No duplicate messages after restart");

    // 6. Compaction failure recovery: invalid compaction rejects safely
    await assert.rejects(
      client2.appendCompaction(session.id, {
        id: "",
        summary: "Invalid",
        throughMessageId: "m1",
        tokensBefore: -10,
      }),
      /INVALID_ARGUMENT|invalid compaction record/i,
    );

    // Verify session state remains intact after rejection
    const afterFailedCompaction = await client2.getSession(session.id);
    assert.equal(afterFailedCompaction.messagesJson?.length, finalMessages.length);
  } finally {
    await fixture.close();
    await host.stop();
    await rm(root, { recursive: true, force: true });
  }
});
