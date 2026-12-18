import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import {
  startNodeHostServer,
} from "../dist/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PROTO_PATH = resolve(REPO_ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

function authMeta(token) {
  const metadata = new grpc.Metadata();
  metadata.set("x-pi-host-token", token);
  return metadata;
}

function createClient(socketPath) {
  const definition = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const packageDefinition = grpc.loadPackageDefinition(definition);
  const HostControl = packageDefinition.agent_host.v1.HostControl;
  return new HostControl("unix://" + socketPath, grpc.credentials.createInsecure());
}

function callRpc(client, method, request, metadata) {
  return new Promise((resolveCall, rejectCall) => {
    client[method](request, metadata, { deadline: new Date(Date.now() + 10_000) }, (error, response) => {
      if (error) rejectCall(error);
      else resolveCall(response);
    });
  });
}

async function desktopRpc(client, method, params, metadata) {
  const response = await callRpc(
    client,
    "ExecuteDesktopRpc",
    { method, paramsJson: JSON.stringify(params) },
    metadata,
  );
  return JSON.parse(response.resultJson);
}

async function startHost(dir, dbPath, token) {
  const socketPath = join(dir, "host.sock");
  const host = await startNodeHostServer({
    socketPath,
    dbPath,
    authToken: token,
    protoPath: PROTO_PATH,
  });
  const client = createClient(socketPath);
  const metadata = authMeta(token);
  return { host, client, metadata, socketPath };
}

function createSession(client, metadata, projectRoot, title) {
  return callRpc(client, "CreateSession", { projectRoot, title }, metadata);
}

function readDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function grpcCode(code) {
  return (error) => error?.code === code;
}

test("Task lease public RPCs fence concurrent owners and deduplicate terminal delivery", async () => {
  const dir = makeTempDir("nh-task-public-");
  const dbPath = join(dir, "host.sqlite");
  const projectRoot = join(dir, "project");
  mkdirSync(projectRoot, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  let running;
  try {
    running = await startHost(dir, dbPath, token);
    const { client, metadata } = running;
    const session = await createSession(client, metadata, projectRoot, "Task parent");
    const admission = await callRpc(
      client,
      "BeginTurn",
      { sessionId: session.id, runtimeGeneration: 1, owner: "electron-main" },
      metadata,
    );

    const attempts = await Promise.allSettled([
      callRpc(client, "BeginTask", {
        sessionId: session.id,
        turnId: admission.turnId,
        taskId: "task-a",
        parentToolCallId: "call-a",
        runtimeGeneration: 1,
        owner: "electron-main",
        leaseToken: admission.leaseToken,
      }, metadata),
      callRpc(client, "BeginTask", {
        sessionId: session.id,
        turnId: admission.turnId,
        taskId: "task-b",
        parentToolCallId: "call-b",
        runtimeGeneration: 1,
        owner: "electron-main",
        leaseToken: admission.leaseToken,
      }, metadata),
    ]);
    const successes = attempts.filter((result) => result.status === "fulfilled");
    const failures = attempts.filter((result) => result.status === "rejected");
    assert.equal(successes.length, 1);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].reason.code, grpc.status.RESOURCE_EXHAUSTED);
    const task = successes[0].value;

    const renewed = await callRpc(client, "RenewTaskLease", {
      sessionId: session.id,
      turnId: admission.turnId,
      taskId: task.taskId,
      runtimeGeneration: 1,
      owner: task.owner,
      leaseToken: task.leaseToken,
    }, metadata);
    assert.notEqual(renewed.leaseToken, task.leaseToken);
    await assert.rejects(
      callRpc(client, "CommitTaskResult", {
        lease: task,
        status: "completed",
        report: "stale owner",
      }, metadata),
      grpcCode(grpc.status.FAILED_PRECONDITION),
    );

    const resultRequest = {
      lease: renewed,
      status: "completed",
      report: "delegated work complete",
    };
    const completed = await callRpc(client, "CommitTaskResult", resultRequest, metadata);
    const replay = await callRpc(client, "CommitTaskResult", resultRequest, metadata);
    assert.deepEqual(replay, completed);
    await assert.rejects(
      callRpc(client, "CommitTaskResult", {
        lease: renewed,
        status: "completed",
        report: "different response",
      }, metadata),
      grpcCode(grpc.status.FAILED_PRECONDITION),
    );

    const taskEvents = readDb(dbPath, (db) => db.prepare(
      "SELECT type FROM events WHERE session_id = ? AND type = 'task.completed'",
    ).all(session.id));
    assert.equal(taskEvents.length, 1);

    const turnResult = await callRpc(client, "CommitTurnResult", {
      turnId: admission.turnId,
      sessionId: session.id,
      runtimeGeneration: 1,
      owner: "electron-main",
      leaseToken: admission.leaseToken,
      status: "completed",
      messagesJson: [JSON.stringify({
        id: "assistant-task-final",
        role: "assistant",
        content: "Task complete",
        status: "complete",
      })],
    }, metadata);
    assert.equal(turnResult.status, "completed");
  } finally {
    running?.client.close();
    await running?.host.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Collaboration public RPCs support concurrent occurrence dedup, spawn modelKey, binding, settlement, and callbacks", async () => {
  const dir = makeTempDir("nh-collab-public-");
  const dbPath = join(dir, "host.sqlite");
  const projectRoot = join(dir, "project");
  mkdirSync(projectRoot, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  let running;
  try {
    running = await startHost(dir, dbPath, token);
    const { client, metadata } = running;
    const parent = await createSession(client, metadata, projectRoot, "Collaboration parent");
    const child = await createSession(client, metadata, projectRoot, "Collaboration child");
    const sendParams = {
      sourceSessionId: parent.id,
      sessionId: child.id,
      pluginId: "pi.session-orchestrator",
      content: "Inspect the task result",
      kind: "task",
      idempotencyKey: "message-occurrence-1",
    };
    const concurrent = await Promise.all([
      desktopRpc(client, "session.collaboration.send", sendParams, metadata),
      desktopRpc(client, "session.collaboration.send", sendParams, metadata),
    ]);
    assert.equal(concurrent[0].message.id, concurrent[1].message.id);
    assert.equal(readDb(dbPath, (db) => db.prepare(
      "SELECT COUNT(*) AS count FROM session_collaboration_messages WHERE idempotency_key = ?",
    ).get(sendParams.idempotencyKey).count), 1);
    await assert.rejects(
      desktopRpc(client, "session.collaboration.send", { ...sendParams, content: "changed" }, metadata),
      grpcCode(grpc.status.ALREADY_EXISTS),
    );

    const spawned = await desktopRpc(client, "session.collaboration.spawn", {
      sourceSessionId: parent.id,
      pluginId: "pi.session-orchestrator",
      title: "Model key worker",
      content: "Use the requested model",
      idempotencyKey: "spawn-occurrence-1",
      modelKey: "fixture-provider/fixture-model",
      thinkingLevel: "high",
    }, metadata);
    assert.equal(spawned.message.status, "queued");
    const childMeta = readDb(dbPath, (db) => JSON.parse(db.prepare(
      "SELECT value_json FROM kv WHERE ns = 'session_collaboration_spawn' AND key = ?",
    ).get(spawned.sessionId).value_json));
    assert.deepEqual(childMeta, {
      providerId: "fixture-provider",
      modelId: "fixture-model",
      thinkingLevel: "high",
    });
    const spawnRetry = await desktopRpc(client, "session.collaboration.spawn", {
      sourceSessionId: parent.id,
      pluginId: "pi.session-orchestrator",
      content: "Use the requested model",
      idempotencyKey: "spawn-occurrence-1",
      providerId: "fixture-provider",
      modelId: "fixture-model",
      thinkingLevel: "high",
    }, metadata);
    assert.equal(spawnRetry.sessionId, spawned.sessionId);
    await assert.rejects(
      desktopRpc(client, "session.collaboration.spawn", {
        sourceSessionId: parent.id,
        pluginId: "pi.session-orchestrator",
        content: "Use the requested model",
        idempotencyKey: "spawn-occurrence-1",
        modelKey: "other-provider/other-model",
        thinkingLevel: "high",
      }, metadata),
      grpcCode(grpc.status.ALREADY_EXISTS),
    );

    const bound = await desktopRpc(client, "session.beginTurn", {
      sessionId: child.id,
      sessionMessageId: concurrent[0].message.id,
    }, metadata);
    const runningSettle = await desktopRpc(client, "session.collaboration.settle", {
      turnId: bound.turnId,
    }, metadata);
    assert.equal(runningSettle.callback, null);
    assert.equal((await desktopRpc(client, "session.collaboration.message", {
      messageId: concurrent[0].message.id,
    }, metadata)).message.status, "running");

    await callRpc(client, "AppendMessage", {
      sessionId: child.id,
      turnId: bound.turnId,
      messageJson: JSON.stringify({ id: "task-answer", role: "assistant", content: "任务完成 ✅" }),
    }, metadata);
    await desktopRpc(client, "session.endTurn", {
      turnId: bound.turnId,
      status: "completed",
    }, metadata);
    const settled = await desktopRpc(client, "session.collaboration.result", {
      sessionId: child.id,
      messageId: concurrent[0].message.id,
    }, metadata);
    assert.equal(settled.ready, true);
    assert.equal(settled.message.status, "completed");
    const pending = await desktopRpc(client, "session.collaboration.pending", {}, metadata);
    const callbacks = pending.messages.filter((message) => message.replyToMessageId === concurrent[0].message.id);
    assert.equal(callbacks.length, 1);
    assert.match(callbacks[0].content, /任务完成 ✅/);
    assert.equal(JSON.parse(callbacks[0].content).result, "任务完成 ✅");
    const secondSettle = await desktopRpc(client, "session.collaboration.settle", { turnId: bound.turnId }, metadata);
    assert.equal(secondSettle.callback.id, pending.messages.find((message) => message.replyToMessageId === concurrent[0].message.id).id);
    const pendingAfterRetry = await desktopRpc(client, "session.collaboration.pending", {}, metadata);
    assert.equal(pendingAfterRetry.messages.filter((message) => message.replyToMessageId === concurrent[0].message.id).length, 1);
  } finally {
    running?.client.close();
    await running?.host.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Task and collaboration recovery fence stale work after a Node Host restart", async () => {
  const dir = makeTempDir("nh-collab-restart-");
  const dbPath = join(dir, "host.sqlite");
  const projectRoot = join(dir, "project");
  mkdirSync(projectRoot, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  let first;
  let second;
  try {
    first = await startHost(dir, dbPath, token);
    const parent = await createSession(first.client, first.metadata, projectRoot, "Recovery parent");
    const child = await createSession(first.client, first.metadata, projectRoot, "Recovery child");
    const turn = await callRpc(first.client, "BeginTurn", {
      sessionId: parent.id,
      runtimeGeneration: 1,
      owner: "electron-main",
    }, first.metadata);
    const task = await callRpc(first.client, "BeginTask", {
      sessionId: parent.id,
      turnId: turn.turnId,
      taskId: "restart-task",
      parentToolCallId: "restart-call",
      runtimeGeneration: 1,
      owner: "electron-main",
      leaseToken: turn.leaseToken,
    }, first.metadata);
    const runningMessage = (await desktopRpc(first.client, "session.collaboration.send", {
      sourceSessionId: parent.id,
      sessionId: child.id,
      pluginId: "pi.session-orchestrator",
      content: "Recover this running task",
      kind: "task",
      idempotencyKey: "recovery-running-1",
    }, first.metadata)).message;
    await desktopRpc(first.client, "session.beginTurn", {
      sessionId: child.id,
      sessionMessageId: runningMessage.id,
    }, first.metadata);
    const orphanMessage = (await desktopRpc(first.client, "session.collaboration.send", {
      sourceSessionId: parent.id,
      sessionId: child.id,
      pluginId: "pi.session-orchestrator",
      content: "Recover this queued task",
      kind: "task",
      idempotencyKey: "recovery-queued-1",
    }, first.metadata)).message;
    first.client.close();
    await first.host.stop();
    first = null;

    second = await startHost(dir, dbPath, randomBytes(32).toString("hex"));
    assert.equal((await callRpc(second.client, "GetTurn", { turnId: turn.turnId }, second.metadata)).status, "interrupted");
    assert.equal((await callRpc(second.client, "GetTask", { sessionId: parent.id, taskId: task.taskId }, second.metadata)).status, "interrupted");
    await assert.rejects(
      callRpc(second.client, "CommitTaskResult", {
        lease: task,
        status: "completed",
        report: "late result",
      }, second.metadata),
      grpcCode(grpc.status.FAILED_PRECONDITION),
    );
    assert.equal((await desktopRpc(second.client, "session.collaboration.message", { messageId: runningMessage.id }, second.metadata)).message.status, "interrupted");
    assert.equal((await desktopRpc(second.client, "session.collaboration.message", { messageId: orphanMessage.id }, second.metadata)).message.status, "interrupted");
    assert.equal((await desktopRpc(second.client, "session.collaboration.result", { sessionId: child.id, messageId: runningMessage.id }, second.metadata)).ready, true);
  } finally {
    first?.client.close();
    await first?.host.stop().catch(() => {});
    second?.client.close();
    await second?.host.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
