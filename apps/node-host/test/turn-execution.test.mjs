import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { PythonHostAgent } from "../../desktop/electron/main/python-host-agent.ts";
import { PythonHostBridge } from "../../desktop/electron/main/python-host-bridge.ts";
import { PythonHostClient } from "../../desktop/electron/main/python-host-client.ts";
import { startNodeHostServer } from "../dist/index.js";

const PROTO_PATH = resolve(
  import.meta.dirname,
  "../../../packages/host-protocol/proto/agent_host/v1/host.proto",
);
const PYTHON_BIN = resolve(import.meta.dirname, "../../python-host/.venv/bin/python");
const PYTHON_REPO_ROOT = resolve(import.meta.dirname, "../../python-host");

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

function createRawHostClient(socketPath) {
  const pkgDef = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const loaded = grpc.loadPackageDefinition(pkgDef);
  const HostControl = loaded.agent_host.v1.HostControl;
  return new HostControl(`unix://${socketPath}`, grpc.credentials.createInsecure());
}

function authMeta(token) {
  const meta = new grpc.Metadata();
  meta.set("x-pi-host-token", token);
  return meta;
}

function callRpc(client, method, req, metadata) {
  return new Promise((resolvePromise, rejectPromise) => {
    const fn = client[method].bind(client);
    const cb = (err, res) => (err ? rejectPromise(err) : resolvePromise(res));
    if (metadata) {
      fn(req, metadata, cb);
    } else {
      fn(req, cb);
    }
  });
}

async function desktopRpc(client, method, params, meta) {
  const res = await callRpc(
    client,
    "ExecuteDesktopRpc",
    { method, paramsJson: JSON.stringify(params) },
    meta,
  );
  return JSON.parse(res.resultJson);
}

async function startPythonHost(socketPath, dbPath, authToken) {
  const child = spawn(PYTHON_BIN, ["-m", "pi_host.server", "--socket", socketPath, "--db", dbPath], {
    cwd: PYTHON_REPO_ROOT,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.write(`${authToken}\n`);
  child.stdin.end();

  await new Promise((resolveReady, rejectReady) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      rejectReady(new Error(`Python Host readiness timeout: stderr=${stderr}`));
    }, 10_000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (stdout.includes("READY")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("exit", (code, sig) => {
      clearTimeout(timer);
      rejectReady(new Error(`Python Host exited early (${code ?? sig}): ${stderr}`));
    });
  });

  return {
    stop: () =>
      new Promise((resolveStop) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolveStop();
          return;
        }
        child.once("exit", () => resolveStop());
        child.kill("SIGTERM");
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
        }, 3_000).unref();
      }),
  };
}

async function startStreamingProviderFixture() {
  let behavior = {
    mode: "stream",
    chunks: ["Hello ", "from ", "Node Host!"],
    usage: { prompt_tokens: 14, completion_tokens: 6, total_tokens: 20 },
  };
  const requests = [];

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (part) => chunks.push(part));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      try {
        requests.push(JSON.parse(bodyText));
      } catch {
        requests.push(bodyText);
      }

      if (behavior.mode === "http-error") {
        res.writeHead(behavior.statusCode ?? 400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: behavior.message ?? "fixture provider failure",
              type: "invalid_request_error",
              code: behavior.errorCode ?? "fixture_error",
            },
          }),
        );
        return;
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });

      const parts = behavior.chunks;
      let idx = 0;
      const sendNext = () => {
        if (idx < parts.length) {
          const delta = idx === 0 ? { role: "assistant", content: parts[idx] } : { content: parts[idx] };
          const payload = {
            id: "chatcmpl-fixture",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "fixture-model",
            choices: [{ index: 0, delta, finish_reason: null }],
          };
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
          idx += 1;
          setTimeout(sendNext, 15);
          return;
        }
        const finalPayload = {
          id: "chatcmpl-fixture",
          object: "chat.completion.chunk",
          created: 1_700_000_000,
          model: "fixture-model",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: behavior.usage,
        };
        res.write(`data: ${JSON.stringify(finalPayload)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      };
      sendNext();
    });
  });

  await new Promise((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  return {
    baseUrl,
    requests,
    setBehavior(next) {
      behavior = next;
    },
    close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
  };
}

test(
  "Real Agent Runtime turn streaming, SaveInflightMessage, AppendMessage, RecordUsage, CommitTurnResult replay & conflict",
  async () => {
    const dir = makeTempDir("nh-turn-runtime-");
    const socketPath = join(dir, "host.sock");
    const dbPath = join(dir, "host.sqlite");
    const workspace = join(dir, "workspace");
    mkdirSync(workspace, { recursive: true });
    const canonicalWorkspace = realpathSync(workspace);
    const token = randomBytes(32).toString("hex");

    let providerFixture = null;
    let host = null;
    let client = null;
    let bridge = null;
    let agent = null;
    let checkpointPromise = null;
    const streamingChunks = [];
    let liveTurnId = "";
    const events = [];

    try {
      providerFixture = await startStreamingProviderFixture();
      host = await startNodeHostServer({
        socketPath,
        dbPath,
        authToken: token,
        protoPath: PROTO_PATH,
      });
      client = new PythonHostClient({ socketPath, authToken: token, protoPath: PROTO_PATH });
      await client.connect();
      bridge = new PythonHostBridge(dir, client, { onExit: () => () => {} });
      agent = new PythonHostAgent({
        client,
        onEvent: (evt) => {
          events.push(evt);
          if (
            !checkpointPromise &&
            evt.event?.type === "message_update" &&
            evt.event.message?.role === "assistant" &&
            evt.turnId
          ) {
            checkpointPromise = bridge.call("session.saveInflightMessage", {
              sessionId: evt.sessionId,
              turnId: evt.turnId,
              message: {
                id: String(evt.event.message.id || `stream-${evt.turnId}`),
                role: "assistant",
                content: "Hello ",
                status: "streaming",
              },
            });
          }
        },
      });
      const created = await client.createSession(workspace, "Runtime Turn Test");
      assert.equal(created.projectRoot, canonicalWorkspace);

      const configured = await bridge.call("session.configure", {
        id: created.id,
        mode: "agent",
        permissionMode: "auto",
        thinkingLevel: "low",
        providerId: "fixture-openai",
        modelId: "fixture-model",
        fastMode: true,
      });
      assert.equal(configured.session.mode, "agent");
      assert.equal(configured.session.permissionMode, "auto");
      assert.equal(configured.session.thinkingLevel, "low");
      assert.equal(configured.session.fastMode, true);

      let capturedProposal = null;
      const originalCommit = client.commitTurnResult.bind(client);
      client.commitTurnResult = async (proposal) => {
        if (!capturedProposal && proposal.status === "completed") {
          capturedProposal = structuredClone(proposal);
        }
        return originalCommit(proposal);
      };

      const turnRun = await agent.runTurn({
        sessionId: created.id,
        projectPath: workspace,
        content: "Say hello from Node Host!",
        provider: {
          id: "fixture-openai",
          name: "Fixture OpenAI",
          vendorKey: "custom",
          baseUrl: providerFixture.baseUrl,
          apiStyle: "openai-completions",
          authKind: "none",
          enabled: true,
          modelId: "fixture-model",
          models: [
            {
              id: "fixture-model",
              name: "Fixture Model",
              enabled: true,
              contextWindow: 128_000,
              maxTokens: 4_096,
            },
          ],
        },
        onAccepted: (admission) => {
          liveTurnId = admission.turnId;
        },
      });

      assert.equal(turnRun.admission.found, true);
      assert.equal(turnRun.admission.status, "running");
      assert.equal(turnRun.result.status, "completed");
      assert.ok(liveTurnId.startsWith("turn_"));
      const inflightSavedDuringRun = await checkpointPromise;
      assert.deepEqual(inflightSavedDuringRun, { ok: true, saved: true });

      for (const item of events) {
        if (item.event?.type === "message_start" && item.event.message?.role === "assistant") {
          if (typeof item.event.message.content === "string" && item.event.message.content.length > 0) {
            streamingChunks.push(item.event.message.content);
          }
        } else if (item.event?.type === "message_update") {
          if (typeof item.event.deltaText === "string" && item.event.deltaText.length > 0) {
            streamingChunks.push(item.event.deltaText);
          }
        }
      }
      assert.ok(streamingChunks.length >= 2, `expected multiple streaming deltas, got: ${JSON.stringify(streamingChunks)}`);
      assert.equal(streamingChunks.join(""), "Hello from Node Host!");

      // Verify durable commit state in Node Host (AgentRuntime also persists system journal via AppendMessage)
      const committedMessages = turnRun.result.messagesJson.map((raw) => JSON.parse(raw));
      const userMsg = committedMessages.find((m) => m.role === "user");
      const systemMsg = committedMessages.find((m) => m.role === "system");
      const assistantMsg = committedMessages.find((m) => m.role === "assistant");
      assert.ok(userMsg);
      assert.ok(systemMsg, "expected AgentRuntime systemJournal to persist system message via AppendMessage");
      assert.ok(assistantMsg);
      assert.equal(assistantMsg.content, "Hello from Node Host!");
      assert.equal(assistantMsg.status, "complete");

      const turnLookup = await client.getTurn(turnRun.admission.turnId);
      assert.equal(turnLookup.status, "completed");
      assert.equal(turnLookup.resultHash, turnRun.result.resultHash);
      assert.equal(turnLookup.eventRevision, turnRun.result.eventRevision);
      assert.ok(turnLookup.eventRevision >= 2);
      assert.equal(JSON.parse(turnLookup.notificationJson).status, "completed");

      const sessionAfter = await client.getSession(created.id);
      assert.equal(sessionAfter.messagesJson.length, committedMessages.length);
      const storedAssistant = sessionAfter.messagesJson
        .map((raw) => JSON.parse(raw))
        .find((m) => m.role === "assistant");
      assert.equal(storedAssistant?.content, "Hello from Node Host!");

      const notifications = await client.listNotifications();
      assert.equal(notifications.unreadCount, 1);
      assert.equal(notifications.notifications[0].turnId, turnRun.admission.turnId);
      assert.equal(notifications.notifications[0].kind, "task.completed");

      // Retry exact same Turn Result Proposal (simulating lost CommitTurnResult response)
      assert.ok(capturedProposal, "expected PythonHostAgent to send CommitTurnResult proposal");
      const replay = await client.commitTurnResult(capturedProposal);
      assert.equal(replay.resultHash, turnRun.result.resultHash);
      assert.equal(replay.eventRevision, turnRun.result.eventRevision);
      assert.equal((await client.getSession(created.id)).messagesJson.length, committedMessages.length);

      // Conflicting CommitTurnResult proposal for same turn must fail with ALREADY_EXISTS
      await assert.rejects(
        client.commitTurnResult({
          ...capturedProposal,
          messages: [
            userMsg,
            { ...assistantMsg, content: "Tampered response!" },
          ],
        }),
        (err) => err.code === grpc.status.ALREADY_EXISTS && String(err.details).includes("IDEMPOTENCY_CONFLICT"),
      );

      // Second turn: exercise mid-turn SaveInflightMessage, AppendMessage dedup, RecordUsage physical op dedup,
      // and CommitTurnResult retry deduplication together.
      const user2 = {
        id: `usr_${randomUUID()}`,
        role: "user",
        content: "Second turn prompt",
        status: "complete",
        createdAt: new Date().toISOString(),
      };
      const adm2 = await client.beginTurn(created.id, 1, "electron-main", "", "idem-turn-2", {
        userMessage: user2,
      });
      const adm2Replay = await client.beginTurn(created.id, 1, "electron-main", "", "idem-turn-2", {
        userMessage: user2,
      });
      assert.equal(adm2Replay.turnId, adm2.turnId);
      assert.equal(adm2Replay.leaseToken, adm2.leaseToken);

      const streamingId = `asst_${randomUUID()}`;
      const savedEmpty = await bridge.call("session.saveInflightMessage", {
        sessionId: created.id,
        turnId: adm2.turnId,
        message: { id: streamingId, role: "assistant", content: "   ", thinking: "", status: "streaming" },
      });
      assert.deepEqual(savedEmpty, { ok: true, saved: false });

      const savedPartial = await bridge.call("session.saveInflightMessage", {
        sessionId: created.id,
        turnId: adm2.turnId,
        message: { id: streamingId, role: "assistant", content: "Streaming delta...", status: "streaming" },
      });
      assert.deepEqual(savedPartial, { ok: true, saved: true });

      const append1 = await bridge.call("session.appendMessage", {
        sessionId: created.id,
        turnId: adm2.turnId,
        message: { id: `sys_${adm2.turnId}`, role: "system", content: "checkpoint note", status: "complete" },
      });
      assert.deepEqual(append1, { ok: true, duplicate: false });
      const appendDup = await bridge.call("session.appendMessage", {
        sessionId: created.id,
        turnId: adm2.turnId,
        message: { id: `sys_${adm2.turnId}`, role: "system", content: "checkpoint note", status: "complete" },
      });
      assert.deepEqual(appendDup, { ok: true, duplicate: true });

      // Cross-turn duplicate user message ID returns duplicate: true without overwriting turn 1
      const crossTurnDup = await bridge.call("session.appendMessage", {
        sessionId: created.id,
        turnId: adm2.turnId,
        message: userMsg,
      });
      assert.deepEqual(crossTurnDup, { ok: true, duplicate: true });

      // Record physical request usage with retries + cost upgrade
      const op1 = {
        operationId: "phys_req_1",
        inputTokens: 100,
        outputTokens: 25,
        totalTokens: 125,
        cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
        costStatus: "estimated",
      };
      assert.deepEqual(await bridge.call("session.recordUsage", { sessionId: created.id, turnId: adm2.turnId, usage: op1 }), { ok: true });
      // Same physical operation retried with reported cost updates cost cleanly without double-counting tokens
      assert.deepEqual(
        await bridge.call("session.recordUsage", {
          sessionId: created.id,
          turnId: adm2.turnId,
          usage: { ...op1, costStatus: "reported" },
        }),
        { ok: true },
      );

      const finalAssistant2 = {
        id: streamingId,
        role: "assistant",
        content: "Final complete reply",
        status: "complete",
        createdAt: new Date().toISOString(),
      };
      const commit2 = await client.commitTurnResult({
        turnId: adm2.turnId,
        sessionId: created.id,
        runtimeGeneration: adm2.runtimeGeneration,
        owner: adm2.owner,
        leaseToken: adm2.leaseToken,
        status: "completed",
        messages: [user2, finalAssistant2],
        usage: {
          operations: [
            op1,
            {
              operationId: "phys_req_2",
              inputTokens: 50,
              outputTokens: 15,
              totalTokens: 65,
              cost: { input: 0.0005, output: 0.0015, cacheRead: 0, cacheWrite: 0, total: 0.002 },
              costStatus: "reported",
            },
          ],
        },
        notification: { kind: "turn", turnId: adm2.turnId, status: "completed" },
      });

      const mergedUsage2 = JSON.parse(commit2.usageJson);
      assert.equal(mergedUsage2.inputTokens, 150);
      assert.equal(mergedUsage2.outputTokens, 40);
      assert.equal(mergedUsage2.totalTokens, 190);
      assert.equal(mergedUsage2.operations.length, 2);
      assert.equal(mergedUsage2.costStatus, "reported");
      assert.ok(Math.abs(mergedUsage2.cost.total - 0.005) < 1e-9);

      // Inflight checkpoint was cleared by terminal assistant message commit
      const inflightAfter = withDb(
        dbPath,
        (checkDb) =>
          checkDb.prepare("SELECT value_json FROM kv WHERE ns = 'session_inflight' AND key = ?").get(created.id),
        { readOnly: true },
      );
      assert.equal(inflightAfter, undefined);

      // Provider HTTP 400 failure through real PythonHostAgent persists failed turn & notification
      providerFixture.setBehavior({
        mode: "http-error",
        statusCode: 400,
        errorCode: "invalid_prompt_fixture",
        message: "fixture HTTP 400",
      });
      const failedRun = await agent.runTurn({
        sessionId: created.id,
        projectPath: workspace,
        content: "Trigger provider error",
        provider: {
          id: "fixture-openai",
          name: "Fixture OpenAI",
          vendorKey: "custom",
          baseUrl: providerFixture.baseUrl,
          apiStyle: "openai-completions",
          authKind: "none",
          enabled: true,
          modelId: "fixture-model",
          models: [{ id: "fixture-model", name: "Fixture Model", enabled: true }],
        },
      });
      assert.equal(failedRun.result.status, "error");
      const notifsAfterErr = await client.listNotifications({ unreadOnly: true });
      assert.equal(notifsAfterErr.notifications[0].kind, "task.failed");
      assert.equal(notifsAfterErr.notifications[0].turnId, failedRun.admission.turnId);
    } finally {
      await agent?.dispose().catch(() => {});
      await bridge?.dispose().catch(() => {});
      client?.close();
      await host?.stop().catch(() => {});
      await providerFixture?.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "Inflight crash recovery across restart, desktop RPCs, search_text, collaboration bind/settle, and lease fencing",
  async () => {
    const dir = makeTempDir("nh-turn-recover-");
    const socketPath = join(dir, "host.sock");
    const dbPath = join(dir, "host.sqlite");
    const workspace = join(dir, "proj");
    mkdirSync(workspace, { recursive: true });
    const token1 = randomBytes(32).toString("hex");

    let sessionId = "";
    let crashedTurnId = "";

    // Phase 1: create session, start turn, save inflight checkpoint, stop host abruptly (uncommitted turn)
    let host1 = null;
    let client1 = null;
    const meta1 = authMeta(token1);
    try {
      host1 = await startNodeHostServer({ socketPath, dbPath, authToken: token1, protoPath: PROTO_PATH });
      client1 = createRawHostClient(socketPath);
      const sess = await callRpc(client1, "CreateSession", { projectRoot: workspace, title: "Crash Recovery" }, meta1);
      sessionId = sess.id;

      // Validate desktop session.configure + invalid patch + timestamp preservation
      const cfg1 = await desktopRpc(
        client1,
        "session.configure",
        { id: sessionId, mode: "plan", permissionMode: "accept-edits", thinkingLevel: "medium", fastMode: false },
        meta1,
      );
      assert.equal(cfg1.mode, "plan");
      assert.equal(cfg1.permissionMode, "accept-edits");
      assert.equal(cfg1.thinkingLevel, "medium");
      assert.equal(cfg1.fastMode, false);

      const cfgClear = await desktopRpc(
        client1,
        "session.configure",
        { id: sessionId, providerId: null, modelId: null },
        meta1,
      );
      assert.equal(cfgClear.providerId, null);
      assert.equal(cfgClear.modelId, null);

      await assert.rejects(
        desktopRpc(client1, "session.configure", { id: sessionId, thinkingLevel: "ultra" }, meta1),
        (err) => err.code === grpc.status.INVALID_ARGUMENT,
      );

      // BeginTurn + SaveInflightMessage (no CommitTurnResult before restart)
      const adm = await callRpc(
        client1,
        "BeginTurn",
        {
          sessionId,
          runtimeGeneration: 1,
          owner: "electron-main",
          userMessageJson: JSON.stringify({
            id: "u-crash-1",
            role: "user",
            content: "Please stream something long",
            status: "complete",
            createdAt: "2026-12-16T10:00:00+08:00",
          }),
        },
        meta1,
      );
      crashedTurnId = adm.turnId;

      const saveRes = await callRpc(
        client1,
        "SaveInflightMessage",
        {
          sessionId,
          turnId: crashedTurnId,
          messageJson: JSON.stringify({
            id: "a-crash-1",
            role: "assistant",
            content: "Partial quantum answer before crash",
            thinking: "internal reasoning step",
            status: "streaming",
            createdAt: "2026-12-16T10:00:01Z",
          }),
        },
        meta1,
      );
      assert.deepEqual(saveRes, { ok: true, saved: true });
    } finally {
      client1?.close();
      await host1?.stop().catch(() => {});
    }

    // Phase 2: restart Host, recover inflight message -> aborted, check SearchSessions & GetSnapshot parity
    const token2 = randomBytes(32).toString("hex");
    let host2 = null;
    let client2 = null;
    const meta2 = authMeta(token2);
    try {
      host2 = await startNodeHostServer({ socketPath, dbPath, authToken: token2, protoPath: PROTO_PATH });
      client2 = createRawHostClient(socketPath);
      const crashedTurn = await callRpc(client2, "GetTurn", { turnId: crashedTurnId }, meta2);
      assert.equal(crashedTurn.status, "interrupted");

      const rec1 = await callRpc(client2, "RecoverInflightMessages", {}, meta2);
      assert.deepEqual(rec1, { ok: true, count: 1 });
      const rec2 = await callRpc(client2, "RecoverInflightMessages", {}, meta2);
      assert.deepEqual(rec2, { ok: true, count: 0 });

      const sessAfter = await callRpc(client2, "GetSession", { sessionId }, meta2);
      assert.equal(sessAfter.messagesJson.length, 2);
      const recoveredAssistant = JSON.parse(sessAfter.messagesJson[1]);
      assert.equal(recoveredAssistant.id, "a-crash-1");
      assert.equal(recoveredAssistant.status, "aborted");
      assert.equal(recoveredAssistant.content, "Partial quantum answer before crash");

      // search_text populated via computeMessageSearchText
      const searchHit = await callRpc(client2, "SearchSessions", { query: "quantum answer" }, meta2);
      assert.equal(searchHit.hits.length, 1);
      assert.equal(searchHit.hits[0].session.id, sessionId);

      // Snapshot captures session.created plus turn.started and turn.interrupted from startup recovery
      const snap = await callRpc(client2, "GetSnapshot", { sessionId }, meta2);
      assert.deepEqual(
        snap.events.map((e) => e.type),
        ["session.created", "turn.started", "turn.interrupted"],
      );

      // Exercise session.beginTurn + session.endTurn desktop compatibility RPCs
      const compatBegun = await desktopRpc(client2, "session.beginTurn", { sessionId }, meta2);
      assert.ok(compatBegun.turnId.startsWith("turn_"));

      // Save another inflight message on compat turn & settle via session.endTurn(recoverInflight=true)
      await callRpc(
        client2,
        "SaveInflightMessage",
        {
          sessionId,
          turnId: compatBegun.turnId,
          messageJson: JSON.stringify({
            id: "a-compat-1",
            role: "assistant",
            content: "Compat recovered answer",
            status: "streaming",
          }),
        },
        meta2,
      );
      const compatEnd = await desktopRpc(
        client2,
        "session.endTurn",
        {
          turnId: compatBegun.turnId,
          status: "completed",
          usage: { operationId: "compat_op_1", inputTokens: 11, outputTokens: 7, totalTokens: 18 },
          createNotification: true,
          recoverInflight: true,
        },
        meta2,
      );
      assert.equal(compatEnd.ok, true);
      assert.equal(compatEnd.notification.kind, "task.completed");
      assert.equal(compatEnd.recovered.status, "complete");

      // Replay session.endTurn returns ok: false and merges additional usage idempotently
      const compatEndReplay = await desktopRpc(
        client2,
        "session.endTurn",
        {
          turnId: compatBegun.turnId,
          status: "cancelled",
          usage: { operationId: "compat_op_1", inputTokens: 11, outputTokens: 7, totalTokens: 18 },
        },
        meta2,
      );
      assert.equal(compatEndReplay.ok, false);

      // Verify lease fencing, task fencing, expired lease persistence, and validation rejections
      const admRun = await callRpc(
        client2,
        "BeginTurn",
        { sessionId, runtimeGeneration: 2, owner: "main-a" },
        meta2,
      );
      // Same generation concurrent BeginTurn -> ABORTED (TURN_BUSY)
      await assert.rejects(
        callRpc(client2, "BeginTurn", { sessionId, runtimeGeneration: 2, owner: "main-b" }, meta2),
        (err) => err.code === grpc.status.ABORTED && String(err.details).includes("TURN_BUSY"),
      );

      // Wrong owner / wrong gen / wrong lease / missing task / active task rejections
      await assert.rejects(
        callRpc(
          client2,
          "CommitTurnResult",
          {
            turnId: admRun.turnId,
            sessionId,
            runtimeGeneration: 2,
            owner: "wrong-owner",
            leaseToken: admRun.leaseToken,
            status: "completed",
            messagesJson: [JSON.stringify({ id: "m1", role: "assistant", content: "ok", status: "complete" })],
          },
          meta2,
        ),
        (err) => err.code === grpc.status.FAILED_PRECONDITION && String(err.details).includes("TURN_OWNER"),
      );
      await assert.rejects(
        callRpc(
          client2,
          "CommitTurnResult",
          {
            turnId: admRun.turnId,
            sessionId,
            runtimeGeneration: 2,
            owner: "main-a",
            leaseToken: "bad-lease",
            status: "completed",
            messagesJson: [JSON.stringify({ id: "m1", role: "assistant", content: "ok", status: "complete" })],
          },
          meta2,
        ),
        (err) => err.code === grpc.status.FAILED_PRECONDITION && String(err.details).includes("TURN_LEASE"),
      );

      // Active task blocks CommitTurnResult with TASKS_ACTIVE; generation bump fences turn + task
      withDb(dbPath, (dbDirect) => {
        dbDirect
          .prepare(
            `INSERT INTO tasks(id, session_id, turn_id, parent_tool_call_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status)
             VALUES ('task_fence_1', ?, ?, 'call_1', 2, 'main-a', 'tok', 9999999999999, 'running')`,
          )
          .run(sessionId, admRun.turnId);
      });

      await assert.rejects(
        callRpc(
          client2,
          "CommitTurnResult",
          {
            turnId: admRun.turnId,
            sessionId,
            runtimeGeneration: 2,
            owner: "main-a",
            leaseToken: admRun.leaseToken,
            status: "completed",
            messagesJson: [JSON.stringify({ id: "m1", role: "assistant", content: "ok", status: "complete" })],
          },
          meta2,
        ),
        (err) => err.code === grpc.status.FAILED_PRECONDITION && String(err.details).includes("TASKS_ACTIVE"),
      );

      // Runtime generation replacement interrupts admRun & task_fence_1 durably
      const admReplaced = await callRpc(
        client2,
        "BeginTurn",
        { sessionId, runtimeGeneration: 3, owner: "main-c" },
        meta2,
      );
      withDb(dbPath, (dbVerify) => {
        assert.equal(dbVerify.prepare("SELECT status, error_code FROM turns WHERE id = ?").get(admRun.turnId).status, "interrupted");
        assert.equal(dbVerify.prepare("SELECT status, error_code FROM tasks WHERE id = 'task_fence_1'").get().status, "interrupted");

        // Expired lease on CommitTurnResult MUST durably persist 'interrupted' BEFORE returning LEASE_EXPIRED
        dbVerify.prepare("UPDATE turns SET lease_expires_at_ms = 1 WHERE id = ?").run(admReplaced.turnId);
      });

      await assert.rejects(
        callRpc(
          client2,
          "CommitTurnResult",
          {
            turnId: admReplaced.turnId,
            sessionId,
            runtimeGeneration: 3,
            owner: "main-c",
            leaseToken: admReplaced.leaseToken,
            status: "completed",
            messagesJson: [JSON.stringify({ id: "m2", role: "assistant", content: "late", status: "complete" })],
          },
          meta2,
        ),
        (err) => err.code === grpc.status.FAILED_PRECONDITION && String(err.details).includes("LEASE_EXPIRED"),
      );
      const postExpireTurn = await callRpc(client2, "GetTurn", { turnId: admReplaced.turnId }, meta2);
      assert.equal(postExpireTurn.status, "interrupted");
      assert.equal(postExpireTurn.errorCode, "lease_expired");

      // Collaboration prompt bind + settle via session.beginTurn + session.endTurn
      const targetSess = await callRpc(client2, "CreateSession", { projectRoot: workspace, title: "Child" }, meta2);
      withDb(dbPath, (dbCollab) => {
        dbCollab
          .prepare(
            `INSERT INTO session_collaboration_messages(
               id, plugin_id, source_session_id, source_title, target_session_id, target_title,
               kind, content, status, notify_on_completion, idempotency_key, remaining_hops,
               permission_ceiling, created_at, updated_at
             )
             VALUES ('collab_1', 'plug_test', ?, 'Crash Recovery', ?, 'Child', 'task', 'Inspect files', 'queued', 0, 'collab_ik_1', 2, 'auto', 1000, 1000)`,
          )
          .run(sessionId, targetSess.id);
      });

      const collabTurn = await desktopRpc(
        client2,
        "session.beginTurn",
        { sessionId: targetSess.id, sessionMessageId: "collab_1" },
        meta2,
      );
      await desktopRpc(client2, "session.endTurn", { turnId: collabTurn.turnId, status: "completed" }, meta2);
      const collabRow = withDb(
        dbPath,
        (dbCollabVerify) =>
          dbCollabVerify.prepare("SELECT status, turn_id FROM session_collaboration_messages WHERE id = 'collab_1'").get(),
        { readOnly: true },
      );
      assert.equal(collabRow.status, "completed");
      assert.equal(collabRow.turn_id, collabTurn.turnId);

      // Input & auth validation checks
      await assert.rejects(
        callRpc(client2, "BeginTurn", { sessionId, runtimeGeneration: 3, owner: "m" }),
        (err) => err.code === grpc.status.UNAUTHENTICATED,
      );
      await assert.rejects(
        callRpc(
          client2,
          "BeginTurn",
          {
            sessionId,
            runtimeGeneration: 3,
            owner: "m",
            userMessageJson: JSON.stringify({
              id: "bad-tz",
              role: "user",
              content: "Naive time",
              status: "complete",
              createdAt: "2026-12-16T10:00:00",
            }),
          },
          meta2,
        ),
        (err) => err.code === grpc.status.INVALID_ARGUMENT,
      );
      await assert.rejects(
        callRpc(
          client2,
          "AppendMessage",
          {
            sessionId,
            turnId: compatBegun.turnId,
            messageJson: JSON.stringify({ id: "bad-tool", role: "user", content: "hi", toolName: "Bash" }),
          },
          meta2,
        ),
        (err) => err.code === grpc.status.INVALID_ARGUMENT,
      );
      assert.deepEqual(
        await callRpc(
          client2,
          "RecordUsage",
          {
            sessionId,
            turnId: "turn_nonexistent",
            usageJson: JSON.stringify({ operationId: "op-missing", inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
          },
          meta2,
        ),
        { ok: false },
      );
    } finally {
      client2?.close();
      await host2?.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "Bidirectional Node <-> Python Host shared DB interop & proposalHash / requestHash / parity",
  async (t) => {
    if (!existsSync(PYTHON_BIN)) {
      t.skip("apps/python-host/.venv not present");
      return;
    }

    const dir = makeTempDir("nh-turn-parity-");
    const socketPath = join(dir, "host.sock");
    const dbPath = join(dir, "host.sqlite");
    const workspace = join(dir, "proj");
    mkdirSync(workspace, { recursive: true });

    let sessionId = "";
    let nodeTurnId = "";
    let nodeReplayProposal = null;
    const nodeUserMsg = {
      id: "parity-user-1",
      role: "user",
      content: "Parity unicode check: 中文",
      status: "complete",
      createdAt: "2026-12-16T12:00:00Z",
    };

    try {
      // 1. Node Host creates session, admits + commits turn, leaves an inflight checkpoint, configures session
      const nToken = randomBytes(32).toString("hex");
      let nHost = null;
      let nClient = null;
      const nMeta = authMeta(nToken);
      try {
        nHost = await startNodeHostServer({ socketPath, dbPath, authToken: nToken, protoPath: PROTO_PATH });
        nClient = createRawHostClient(socketPath);
        const sess = await callRpc(nClient, "CreateSession", { projectRoot: workspace, title: "Parity" }, nMeta);
        sessionId = sess.id;

        const adm = await callRpc(
          nClient,
          "BeginTurn",
          {
            sessionId,
            runtimeGeneration: 1,
            owner: "electron-main",
            idempotencyKey: "parity-begin-node",
            userMessageJson: JSON.stringify(nodeUserMsg),
          },
          nMeta,
        );
        nodeTurnId = adm.turnId;

        const commitMsg = {
          id: "parity-asst-1",
          role: "assistant",
          content: "Parity reply with unicode: 🎉",
          status: "complete",
          createdAt: "2026-12-16T12:00:05Z",
        };
        const commitUsage = {
          operationId: "node-op-1",
          inputTokens: 20,
          outputTokens: 10,
          totalTokens: 30,
          cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
          costStatus: "reported",
        };
        const commitNotif = { kind: "turn", turnId: nodeTurnId, status: "completed" };
        await callRpc(
          nClient,
          "CommitTurnResult",
          {
            turnId: nodeTurnId,
            sessionId,
            runtimeGeneration: 1,
            owner: "electron-main",
            leaseToken: adm.leaseToken,
            status: "completed",
            messagesJson: [JSON.stringify(nodeUserMsg), JSON.stringify(commitMsg)],
            usageJson: JSON.stringify(commitUsage),
            notificationJson: JSON.stringify(commitNotif),
          },
          nMeta,
        );

        nodeReplayProposal = {
          turnId: nodeTurnId,
          sessionId,
          runtimeGeneration: 1,
          owner: "electron-main",
          leaseToken: adm.leaseToken,
          status: "completed",
          messagesJson: [JSON.stringify(nodeUserMsg), JSON.stringify(commitMsg)],
          usageJson: JSON.stringify(commitUsage),
          notificationJson: JSON.stringify(commitNotif),
        };
      } finally {
        nClient?.close();
        await nHost?.stop().catch(() => {});
      }

      // 2. Python Host reopens the Node-written SQLite DB, verifies byte-for-byte hash parity,
      //    then writes its own turn + uncommitted inflight checkpoint
      const pToken = randomBytes(32).toString("hex");
      let pHost = null;
      let pClient = null;
      const pMeta = authMeta(pToken);
      let pyReplayProposal = null;
      let pyBeginIdemAdm = null;
      const pyUserMsg = {
        id: "parity-user-2",
        role: "user",
        content: "From Python Host: こんにちは",
        status: "complete",
        createdAt: "2026-12-16T12:01:00Z",
      };
      let pyInflightTurnId = "";

      try {
        pHost = await startPythonHost(socketPath, dbPath, pToken);
        pClient = createRawHostClient(socketPath);
        // BeginTurn idempotency replay in Python matches Node's requestHash!
        const replayAdm = await callRpc(
          pClient,
          "BeginTurn",
          {
            sessionId,
            runtimeGeneration: 1,
            owner: "electron-main",
            idempotencyKey: "parity-begin-node",
            userMessageJson: JSON.stringify(nodeUserMsg),
          },
          pMeta,
        );
        assert.equal(replayAdm.turnId, nodeTurnId);

        // CommitTurnResult replay in Python matches Node's proposalHash!
        const pyReplay = await callRpc(pClient, "CommitTurnResult", nodeReplayProposal, pMeta);
        assert.equal(pyReplay.turnId, nodeTurnId);
        assert.equal(pyReplay.status, "completed");

        // Conflicting CommitTurnResult in Python raises ALREADY_EXISTS
        await assert.rejects(
          callRpc(
            pClient,
            "CommitTurnResult",
            {
              ...nodeReplayProposal,
              messagesJson: [JSON.stringify(nodeUserMsg), JSON.stringify({ id: "x", role: "assistant", content: "diff", status: "complete" })],
            },
            pMeta,
          ),
          (err) => err.code === grpc.status.ALREADY_EXISTS,
        );

        // Python reads Node's notifications and search index
        const pNotifs = await callRpc(pClient, "ListNotifications", {}, pMeta);
        assert.equal(pNotifs.notifications.some((n) => n.turnId === nodeTurnId), true);
        const pSearch = await callRpc(pClient, "SearchSessions", { query: "unicode" }, pMeta);
        assert.equal(pSearch.hits.length, 1);

        // Now Python runs a turn + commits + starts another with inflight checkpoint
        pyBeginIdemAdm = await callRpc(
          pClient,
          "BeginTurn",
          {
            sessionId,
            runtimeGeneration: 1,
            owner: "electron-main",
            idempotencyKey: "parity-begin-py",
            userMessageJson: JSON.stringify(pyUserMsg),
          },
          pMeta,
        );
        const pyAsst = {
          id: "parity-asst-2",
          role: "assistant",
          content: "Python committed reply 🚀",
          status: "complete",
          createdAt: "2026-12-16T12:01:05Z",
        };
        pyReplayProposal = {
          turnId: pyBeginIdemAdm.turnId,
          sessionId,
          runtimeGeneration: 1,
          owner: "electron-main",
          leaseToken: pyBeginIdemAdm.leaseToken,
          status: "completed",
          messagesJson: [JSON.stringify(pyUserMsg), JSON.stringify(pyAsst)],
          usageJson: JSON.stringify({ operationId: "py-op-1", inputTokens: 8, outputTokens: 4, totalTokens: 12 }),
        };
        await callRpc(pClient, "CommitTurnResult", pyReplayProposal, pMeta);

        const pyCompat = await desktopRpc(pClient, "session.beginTurn", { sessionId }, pMeta);
        pyInflightTurnId = pyCompat.turnId;
        await callRpc(
          pClient,
          "SaveInflightMessage",
          {
            sessionId,
            turnId: pyInflightTurnId,
            messageJson: JSON.stringify({
              id: "py-inflight-1",
              role: "assistant",
              content: "Python inflight recovered by Node",
              status: "streaming",
            }),
          },
          pMeta,
        );
      } finally {
        pClient?.close();
        await pHost?.stop().catch(() => {});
      }

      // 3. Reopen DB in Node Host, verify replay of Python's hashes & recovery of Python's inflight
      const n2Token = randomBytes(32).toString("hex");
      let n2Host = null;
      let n2Client = null;
      const n2Meta = authMeta(n2Token);
      try {
        n2Host = await startNodeHostServer({ socketPath, dbPath, authToken: n2Token, protoPath: PROTO_PATH });
        n2Client = createRawHostClient(socketPath);
        const admFromPy = await callRpc(
          n2Client,
          "BeginTurn",
          {
            sessionId,
            runtimeGeneration: 1,
            owner: "electron-main",
            idempotencyKey: "parity-begin-py",
            userMessageJson: JSON.stringify(pyUserMsg),
          },
          n2Meta,
        );
        assert.equal(admFromPy.turnId, pyBeginIdemAdm.turnId);

        const commitFromPy = await callRpc(n2Client, "CommitTurnResult", pyReplayProposal, n2Meta);
        assert.equal(commitFromPy.turnId, pyBeginIdemAdm.turnId);
        assert.equal(commitFromPy.status, "completed");

        const recovered = await callRpc(n2Client, "RecoverInflightMessages", {}, n2Meta);
        assert.deepEqual(recovered, { ok: true, count: 1 });

        const finalSess = await callRpc(n2Client, "GetSession", { sessionId }, n2Meta);
        assert.equal(finalSess.messagesJson.length, 5);
        assert.equal(JSON.parse(finalSess.messagesJson[4]).status, "aborted");
        assert.equal(JSON.parse(finalSess.messagesJson[4]).content, "Python inflight recovered by Node");
      } finally {
        n2Client?.close();
        await n2Host?.stop().catch(() => {});
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("Turn execution Spec & post-review parity: resultHash, mergeUsage, session.configure modes, interrupted events, collab completion, and endTurn edge cases", async () => {
  const dir = makeTempDir("nh-turn-spec-");
  const hosts = [];
  const pyAvailable = existsSync(PYTHON_BIN);

  try {
    const runSpecSuite = async (kind) => {
      const subDir = join(dir, kind);
      mkdirSync(subDir, { recursive: true, mode: 0o700 });
      chmodSync(subDir, 0o700);
      const ws = join(subDir, "ws");
      mkdirSync(ws, { recursive: true });
      const sock = join(subDir, "host.sock");
      const dbPath = join(subDir, "host.sqlite");
      const tok = randomBytes(32).toString("hex");
      const srv =
        kind === "node"
          ? await startNodeHostServer({ socketPath: sock, dbPath, authToken: tok, protoPath: PROTO_PATH })
          : await startPythonHost(sock, dbPath, tok);
      const cli = createRawHostClient(sock);
      hosts.push({ srv, cli });
      const meta = authMeta(tok);

      // 1. session.configure allows inherit, minimal/xhigh/max/omit, and empty providerId/modelId
      const srcSess = await callRpc(cli, "CreateSession", { projectRoot: ws, title: "Spec Main" }, meta);
      const dstSess = await callRpc(cli, "CreateSession", { projectRoot: ws, title: "Spec Child" }, meta);
      const cfgResults = [];
      for (const level of ["minimal", "xhigh", "max", "omit"]) {
        const cfg = await desktopRpc(
          cli,
          "session.configure",
          {
            id: srcSess.id,
            permissionMode: "inherit",
            thinkingLevel: level,
            providerId: "",
            modelId: "",
          },
          meta,
        );
        cfgResults.push({ perm: cfg.permissionMode, think: cfg.thinkingLevel });
      }

      // 2. CommitTurnResult / GetTurn / GetSnapshot resultHash parity + mergeUsage rules
      const adm1 = await callRpc(
        cli,
        "BeginTurn",
        {
          sessionId: srcSess.id,
          runtimeGeneration: 1,
          owner: "main",
          userMessageJson: JSON.stringify({
            id: "spec-u1",
            role: "user",
            content: "Usage & hash parity",
            status: "complete",
            createdAt: "2026-12-16T14:00:00Z",
          }),
        },
        meta,
      );
      await callRpc(
        cli,
        "RecordUsage",
        {
          sessionId: srcSess.id,
          turnId: adm1.turnId,
          usageJson: JSON.stringify({
            operationId: "op-u1",
            inputTokens: 10,
            outputTokens: 5,
            totalTokens: 15,
            costStatus: "unknown",
          }),
        },
        meta,
      );
      await callRpc(
        cli,
        "RecordUsage",
        {
          sessionId: srcSess.id,
          turnId: adm1.turnId,
          usageJson: JSON.stringify({
            operationId: "op-u1",
            inputTokens: 10,
            outputTokens: 5,
            totalTokens: 15,
            cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
            costStatus: "estimated",
          }),
        },
        meta,
      );
      await callRpc(
        cli,
        "RecordUsage",
        {
          sessionId: srcSess.id,
          turnId: adm1.turnId,
          usageJson: JSON.stringify({
            operationId: "op-u2",
            inputTokens: 20,
            outputTokens: 10,
            totalTokens: 30,
            cost: { input: 0.002, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.004 },
            costStatus: "reported",
          }),
        },
        meta,
      );
      await callRpc(
        cli,
        "RecordUsage",
        {
          sessionId: srcSess.id,
          turnId: adm1.turnId,
          usageJson: JSON.stringify({
            operationId: "op-u2",
            inputTokens: 20,
            outputTokens: 10,
            totalTokens: 30,
            cost: { input: 0.003, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.005 },
            costStatus: "reported",
          }),
        },
        meta,
      );
      const commit1 = await callRpc(
        cli,
        "CommitTurnResult",
        {
          turnId: adm1.turnId,
          sessionId: srcSess.id,
          runtimeGeneration: 1,
          owner: "main",
          leaseToken: adm1.leaseToken,
          status: "completed",
          messagesJson: [
            JSON.stringify({
              id: "spec-u1",
              role: "user",
              content: "Usage & hash parity",
              status: "complete",
              createdAt: "2026-12-16T14:00:00Z",
            }),
            JSON.stringify({
              id: "spec-a1",
              role: "assistant",
              content: "Done usage",
              status: "complete",
              createdAt: "2026-12-16T14:00:01Z",
            }),
          ],
          usageJson: JSON.stringify({
            inputTokens: 100,
            outputTokens: 20,
            totalTokens: 120,
            operations: [
              {
                operationId: "op-u3",
                inputTokens: 10,
                outputTokens: 5,
                totalTokens: 15,
                cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
                costStatus: "reported",
              },
            ],
          }),
        },
        meta,
      );
      const got1 = await callRpc(cli, "GetTurn", { turnId: adm1.turnId }, meta);
      const snap1 = await callRpc(cli, "GetSnapshot", { sessionId: srcSess.id, lastSeenRevision: 0, snapshotRevision: 0 }, meta);
      const snapTurn1 = snap1.turns.find((t) => t.turnId === adm1.turnId);
      const mergedUsage = JSON.parse(commit1.usageJson);
      assert.equal(commit1.resultHash.length, 64);
      assert.equal(got1.resultHash, commit1.resultHash);
      assert.equal(snapTurn1.resultHash, commit1.resultHash);
      assert.equal(Object.hasOwn(mergedUsage, "cacheReadTokens"), false);
      assert.equal(Object.hasOwn(mergedUsage, "cacheWriteTokens"), false);
      assert.equal(Object.hasOwn(mergedUsage, "reasoningTokens"), false);
      assert.equal(mergedUsage.costStatus, "unknown");
      assert.equal(Object.hasOwn(mergedUsage, "cost"), false);

      const nullTokErr = await callRpc(
        cli,
        "RecordUsage",
        {
          sessionId: srcSess.id,
          turnId: adm1.turnId,
          usageJson: JSON.stringify({ operationId: "op-null", inputTokens: null, outputTokens: 1, totalTokens: 1 }),
        },
        meta,
      ).then(
        () => 0,
        (e) => e.code,
      );
      const badOpsErr = await callRpc(
        cli,
        "RecordUsage",
        {
          sessionId: srcSess.id,
          turnId: adm1.turnId,
          usageJson: JSON.stringify({ operations: ["bad"] }),
        },
        meta,
      ).then(
        () => 0,
        (e) => e.code,
      );

      // 3. Collaboration settlement with notify_on_completion=1 + assistant result + completion callback
      withDb(dbPath, (db) => {
        db.prepare(
          `INSERT INTO session_collaboration_messages(
             id, plugin_id, source_session_id, source_title, target_session_id, target_title,
             kind, content, status, notify_on_completion, idempotency_key, remaining_hops,
             permission_ceiling, created_at, updated_at
           )
           VALUES ('col_notify_1', 'plug_c', ?, 'Spec Main', ?, 'Spec Child', 'task', 'Run subtask', 'queued', 1, 'ik_col_notify_1', 3, 'auto', 100, 100)`,
        ).run(srcSess.id, dstSess.id);
      });
      const colTurn = await desktopRpc(
        cli,
        "session.beginTurn",
        { sessionId: dstSess.id, sessionMessageId: "col_notify_1" },
        meta,
      );
      await callRpc(
        cli,
        "CommitTurnResult",
        {
          turnId: colTurn.turnId,
          sessionId: dstSess.id,
          runtimeGeneration: 1,
          owner: "electron-main",
          leaseToken: withDb(dbPath, (d) => d.prepare("SELECT lease_token FROM turns WHERE id = ?").get(colTurn.turnId).lease_token),
          status: "completed",
          messagesJson: [
            JSON.stringify({ id: "col-a1", role: "assistant", content: "Subtask final text", status: "complete" }),
          ],
        },
        meta,
      );
      const collabState = withDb(dbPath, (d) => {
        const msg = d.prepare("SELECT status, result FROM session_collaboration_messages WHERE id = 'col_notify_1'").get();
        const cb = d.prepare("SELECT kind, status, idempotency_key, content FROM session_collaboration_messages WHERE reply_to_message_id = 'col_notify_1'").get();
        return { msg, cb };
      });
      assert.equal(collabState.msg.status, "completed");
      assert.equal(collabState.msg.result, "Subtask final text");
      assert.equal(collabState.cb.kind, "completion");
      assert.equal(collabState.cb.status, "queued");
      assert.equal(collabState.cb.idempotency_key, "completion:col_notify_1");

      // 4. session.endTurn sessionTitle, duplicate suppression, late usage updated_at_ms, and recoverInflight on interrupted turn
      const endTurnAdm = await desktopRpc(cli, "session.beginTurn", { sessionId: dstSess.id }, meta);
      const firstEnd = await desktopRpc(
        cli,
        "session.endTurn",
        {
          turnId: endTurnAdm.turnId,
          status: "completed",
          usage: { operationId: "end-op-1", inputTokens: 4, outputTokens: 2, totalTokens: 6 },
        },
        meta,
      );
      assert.equal(firstEnd.ok, true);
      assert.equal(firstEnd.notification.sessionTitle, "Spec Child");
      const beforeLateUpdatedMs = withDb(dbPath, (d) => d.prepare("SELECT updated_at_ms FROM turns WHERE id = ?").get(endTurnAdm.turnId).updated_at_ms);
      await new Promise((r) => setTimeout(r, 10));
      const secondEnd = await desktopRpc(
        cli,
        "session.endTurn",
        {
          turnId: endTurnAdm.turnId,
          status: "completed",
          usage: { operationId: "end-op-2", inputTokens: 3, outputTokens: 1, totalTokens: 4 },
        },
        meta,
      );
      assert.equal(secondEnd.ok, false);
      assert.equal(Object.hasOwn(secondEnd, "notification"), false);
      const afterLateUpdatedMs = withDb(dbPath, (d) => d.prepare("SELECT updated_at_ms FROM turns WHERE id = ?").get(endTurnAdm.turnId).updated_at_ms);
      assert.ok(afterLateUpdatedMs > beforeLateUpdatedMs);

      // Interrupted turn + active task -> verify exact event payloads and recoverInflight status preservation
      const intAdm = await callRpc(cli, "BeginTurn", { sessionId: dstSess.id, runtimeGeneration: 1, owner: "main" }, meta);
      await callRpc(
        cli,
        "SaveInflightMessage",
        {
          sessionId: dstSess.id,
          turnId: intAdm.turnId,
          messageJson: JSON.stringify({ id: "int-inf-1", role: "assistant", content: "partial text", status: "streaming" }),
        },
        meta,
      );
      withDb(dbPath, (d) => {
        d.prepare(
          "INSERT INTO tasks(id, session_id, turn_id, parent_tool_call_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status) VALUES ('task_int_1', ?, ?, 'call_int', 1, 'main', 't_tok', 9999999999999, 'running')",
        ).run(dstSess.id, intAdm.turnId);
        d.prepare("UPDATE turns SET lease_expires_at_ms = 1 WHERE id = ?").run(intAdm.turnId);
      });
      await assert.rejects(
        callRpc(
          cli,
          "CommitTurnResult",
          {
            turnId: intAdm.turnId,
            sessionId: dstSess.id,
            runtimeGeneration: 1,
            owner: "main",
            leaseToken: intAdm.leaseToken,
            status: "completed",
            messagesJson: [JSON.stringify({ id: "int-a", role: "assistant", content: "ok", status: "complete" })],
          },
          meta,
        ),
      );
      const dstSnap = await callRpc(cli, "GetSnapshot", { sessionId: dstSess.id, lastSeenRevision: 0, snapshotRevision: 0 }, meta);
      const taskIntEvt = JSON.parse(dstSnap.events.find((e) => e.type === "task.interrupted").payloadJson);
      const turnIntEvt = JSON.parse(dstSnap.events.find((e) => e.type === "turn.interrupted").payloadJson);
      assert.equal(taskIntEvt.taskId, "task_int_1");
      assert.equal(taskIntEvt.parentToolCallId, "call_int");
      assert.equal(taskIntEvt.status, "interrupted");
      assert.equal(taskIntEvt.runtimeGeneration, 1);
      assert.equal(turnIntEvt.turnId, intAdm.turnId);
      assert.equal(turnIntEvt.status, "interrupted");
      assert.equal(turnIntEvt.reason, "lease_expired");
      assert.equal(turnIntEvt.runtimeGeneration, 1);

      const recInt = await desktopRpc(
        cli,
        "session.endTurn",
        { turnId: intAdm.turnId, status: "completed", recoverInflight: true },
        meta,
      );
      assert.equal(recInt.ok, false);
      assert.equal(recInt.recovered.status, "aborted");

      return {
        cfgResults,
        resultHash: commit1.resultHash,
        op2TotalCost: mergedUsage.operations.find((o) => o.operationId === "op-u2")?.cost?.total ?? null,
        nullTokErr,
        badOpsErr,
        cbStatus: collabState.cb.status,
        cbResult: JSON.parse(collabState.cb.content).result,
        taskIntEvt,
        turnIntEvt,
        recIntStatus: recInt.recovered.status,
      };
    };

    const nodeRes = await runSpecSuite("node");
    if (pyAvailable) {
      const pyRes = await runSpecSuite("python");
      assert.deepEqual(nodeRes.cfgResults, pyRes.cfgResults);
      assert.equal(nodeRes.op2TotalCost, pyRes.op2TotalCost);
      assert.equal(nodeRes.nullTokErr, pyRes.nullTokErr);
      assert.equal(nodeRes.badOpsErr, pyRes.badOpsErr);
      assert.equal(nodeRes.cbStatus, pyRes.cbStatus);
      assert.equal(nodeRes.cbResult, pyRes.cbResult);
      assert.equal(nodeRes.recIntStatus, pyRes.recIntStatus);
      assert.equal(nodeRes.taskIntEvt.parentToolCallId, pyRes.taskIntEvt.parentToolCallId);
      assert.equal(nodeRes.taskIntEvt.status, pyRes.taskIntEvt.status);
      assert.equal(nodeRes.turnIntEvt.reason, pyRes.turnIntEvt.reason);
      assert.equal(nodeRes.turnIntEvt.status, pyRes.turnIntEvt.status);
    }

    // Node-specific strict endTurn param validation and mid-commit DB rollback + retry
    const ndDir = join(dir, "node-rollback");
    mkdirSync(ndDir, { recursive: true, mode: 0o700 });
    chmodSync(ndDir, 0o700);
    const ndWs = join(ndDir, "ws");
    mkdirSync(ndWs, { recursive: true });
    const ndSock = join(ndDir, "host.sock");
    const ndDb = join(ndDir, "host.sqlite");
    const ndTok = randomBytes(32).toString("hex");
    let srvRb = null;
    let cliRb = null;
    try {
      srvRb = await startNodeHostServer({ socketPath: ndSock, dbPath: ndDb, authToken: ndTok, protoPath: PROTO_PATH });
      cliRb = createRawHostClient(ndSock);
      const mRb = authMeta(ndTok);
      const sRb = await callRpc(cliRb, "CreateSession", { projectRoot: ndWs, title: "Rollback" }, mRb);
      const admRb = await callRpc(cliRb, "BeginTurn", { sessionId: sRb.id, runtimeGeneration: 1, owner: "m" }, mRb);

      await assert.rejects(
        desktopRpc(cliRb, "session.endTurn", { turnId: admRb.turnId, createNotification: "false" }, mRb),
        (e) => e.code === grpc.status.INVALID_ARGUMENT,
      );
      await assert.rejects(
        desktopRpc(cliRb, "session.endTurn", { turnId: admRb.turnId, errorCode: 123 }, mRb),
        (e) => e.code === grpc.status.INVALID_ARGUMENT,
      );
      await assert.rejects(
        callRpc(
          cliRb,
          "CommitTurnResult",
          {
            turnId: admRb.turnId,
            sessionId: sRb.id,
            runtimeGeneration: 1,
            owner: "m",
            leaseToken: admRb.leaseToken,
            status: "completed",
            messagesJson: [JSON.stringify({ id: "rb-a1", role: "assistant", content: "hi", status: "complete" })],
            usageJson: JSON.stringify({ operations: ["bad"] }),
          },
          mRb,
        ),
        (e) => e.code === grpc.status.INVALID_ARGUMENT,
      );

      // Mid-commit SQLite failure rolls back turns/usage/messages cleanly and allows subsequent retry
      withDb(ndDb, (d) => {
        d.exec("CREATE TRIGGER abort_notif_once BEFORE INSERT ON turn_notifications BEGIN SELECT RAISE(ABORT, 'mid-commit abort'); END;");
      });
      await assert.rejects(
        callRpc(
          cliRb,
          "CommitTurnResult",
          {
            turnId: admRb.turnId,
            sessionId: sRb.id,
            runtimeGeneration: 1,
            owner: "m",
            leaseToken: admRb.leaseToken,
            status: "completed",
            messagesJson: [JSON.stringify({ id: "rb-a1", role: "assistant", content: "hi", status: "complete" })],
            notificationJson: JSON.stringify({ status: "completed" }),
          },
          mRb,
        ),
      );
      assert.equal((await callRpc(cliRb, "GetTurn", { turnId: admRb.turnId }, mRb)).status, "running");
      withDb(ndDb, (d) => {
        d.exec("DROP TRIGGER abort_notif_once;");
      });
      const retried = await callRpc(
        cliRb,
        "CommitTurnResult",
        {
          turnId: admRb.turnId,
          sessionId: sRb.id,
          runtimeGeneration: 1,
          owner: "m",
          leaseToken: admRb.leaseToken,
          status: "completed",
          messagesJson: [JSON.stringify({ id: "rb-a1", role: "assistant", content: "hi", status: "complete" })],
          notificationJson: JSON.stringify({ status: "completed" }),
        },
        mRb,
      );
      assert.equal(retried.status, "completed");
    } finally {
      cliRb?.close();
      await srvRb?.stop().catch(() => {});
    }
  } finally {
    for (const h of hosts) {
      h.cli?.close();
      await h.srv?.stop().catch(() => {});
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
