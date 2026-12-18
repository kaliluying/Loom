import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { DEFAULT_HOST_CONTROL_MODULES, startNodeHostServer } from "../dist/index.js";
import { registerTurnQueueModule } from "../dist/turn-queue.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PROTO_PATH = resolve(REPO_ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");
const QUEUE_MODULES = DEFAULT_HOST_CONTROL_MODULES.includes(registerTurnQueueModule)
  ? []
  : [registerTurnQueueModule];

function tempDir() {
  const path = mkdtempSync(join(tmpdir(), "node-host-pending-prompts-"));
  chmodSync(path, 0o700);
  return path;
}

function createClient(socketPath) {
  const definition = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const loaded = grpc.loadPackageDefinition(definition);
  return new loaded.agent_host.v1.HostControl(
    `unix://${socketPath}`,
    grpc.credentials.createInsecure(),
  );
}

function metadata(token) {
  const value = new grpc.Metadata();
  value.set("x-pi-host-token", token);
  return value;
}

function rpc(client, method, request, meta) {
  return new Promise((resolveCall, rejectCall) => {
    client[method](request, meta ?? new grpc.Metadata(), { deadline: new Date(Date.now() + 5_000) }, (error, result) => {
      if (error) rejectCall(error);
      else resolveCall(result);
    });
  });
}

async function openHost(dir) {
  const token = randomBytes(32).toString("hex");
  const socketPath = join(dir, "node-host.sock");
  const dbPath = join(dir, "host.sqlite");
  const host = await startNodeHostServer({
    socketPath,
    dbPath,
    authToken: token,
    protoPath: PROTO_PATH,
    modules: QUEUE_MODULES,
  });
  return { host, client: createClient(socketPath), meta: metadata(token), token, socketPath, dbPath };
}

const HOST_PROCESS_SCRIPT = [
  'import { startNodeHostServer } from "./apps/node-host/dist/runtime.js";',
  'import { DEFAULT_HOST_CONTROL_MODULES } from "./apps/node-host/dist/default-modules.js";',
  'import { registerTurnQueueModule } from "./apps/node-host/dist/turn-queue.js";',
  'const [socketPath, dbPath, protoPath] = process.argv.slice(1);',
  'let input = "";',
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", (chunk) => { input += chunk; });',
  'process.stdin.on("end", async () => {',
  '  const authToken = input.trim();',
  '  const modules = DEFAULT_HOST_CONTROL_MODULES.includes(registerTurnQueueModule) ? [] : [registerTurnQueueModule];',
  '  const host = await startNodeHostServer({ socketPath, dbPath, authToken, protoPath, modules });',
  '  process.stdout.write("READY\\n");',
  '  process.once("SIGTERM", async () => { await host.stop(); process.exit(0); });',
  '});',
].join("\n");

async function openHostProcess(dir, token) {
  const socketPath = join(dir, "node-host.sock");
  const dbPath = join(dir, "host.sqlite");
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", HOST_PROCESS_SCRIPT, socketPath, dbPath, PROTO_PATH],
    { cwd: REPO_ROOT, stdio: ["pipe", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  child.stdin.end(token + "\n");
  await new Promise((resolveReady, rejectReady) => {
    let stdout = "";
    const timer = setTimeout(() => rejectReady(new Error("Node Host startup timeout: " + stderr)), 8_000);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes("READY\n")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.once("error", (error) => { clearTimeout(timer); rejectReady(error); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      rejectReady(new Error("Node Host exited early (" + (code ?? signal) + "): " + stderr));
    });
  });
  return {
    host: {
      stop: () => new Promise((resolveStop) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolveStop();
          return;
        }
        child.once("close", resolveStop);
        child.kill("SIGTERM");
      }),
    },
    client: createClient(socketPath),
    meta: metadata(token),
  };
}

async function createSession(client, meta, title) {
  const session = await rpc(client, "CreateSession", { projectRoot: "", title }, meta);
  return session.id;
}

function queueRequest(sessionId, content, extras = {}) {
  return { sessionId, content, ...extras };
}

test("pending prompt CRUD, FIFO promotion, swaps, and restart recovery use the real gRPC contract", async () => {
  const dir = tempDir();
  let current;
  try {
    current = await openHost(dir);
    const sessionId = await createSession(current.client, current.meta, "Queue persistence");
    const otherSessionId = await createSession(current.client, current.meta, "Queue isolation");
    const a = await rpc(
      current.client,
      "QueuePush",
      queueRequest(sessionId, "A", {
        idempotencyKey: "submit-a",
        attachmentsJson: "{\"label\":\"café\"}",
        sessionMessageId: "sm-a",
        userMessageId: "um-a",
        voiceOriginJson: "[1,\"voice\"]",
      }),
      current.meta,
    );
    const b = await rpc(current.client, "QueuePush", queueRequest(sessionId, "B"), current.meta);
    const c = await rpc(current.client, "QueuePush", queueRequest(sessionId, "C"), current.meta);
    await rpc(current.client, "QueuePush", queueRequest(otherSessionId, "other session"), current.meta);

    assert.equal(a.idempotencyKey, "submit-a");
    assert.equal(a.attachmentsJson, "{\"label\":\"caf\\u00e9\"}");
    assert.equal(a.sessionMessageId, "sm-a");
    assert.equal(a.userMessageId, "um-a");
    assert.equal(a.voiceOriginJson, "[1,\"voice\"]");
    assert.match(a.createdAt, /^\d{4}-\d\d-\d\dT.*\+00:00$/);
    assert.deepEqual(
      (await rpc(current.client, "QueueList", { sessionId }, current.meta)).entries.map((entry) => entry.id),
      [a.id, b.id, c.id],
    );

    assert.equal((await rpc(current.client, "QueueReorder", { id: c.id, direction: "up" }, current.meta)).moved, true);
    assert.deepEqual(
      (await rpc(current.client, "QueueList", { sessionId }, current.meta)).entries.map((entry) => entry.id),
      [a.id, c.id, b.id],
    );
    const promotedC = await rpc(current.client, "QueuePrioritize", { id: c.id }, current.meta);
    const promotedA = await rpc(current.client, "QueuePrioritize", { id: a.id }, current.meta);
    assert.equal((await rpc(current.client, "QueuePrioritize", { id: c.id }, current.meta)).priority, promotedC.priority);
    assert.equal((await rpc(current.client, "QueueReorder", { id: c.id, direction: "down" }, current.meta)).moved, false);
    assert.deepEqual(
      (await rpc(current.client, "QueueList", { sessionId }, current.meta)).entries.map((entry) => entry.id),
      [c.id, a.id, b.id],
    );
    assert.equal(promotedA.priority, promotedC.priority + 1);
    assert.equal(promotedC.priority, 1);

    assert.equal((await rpc(current.client, "QueueRemove", { id: c.id }, current.meta)).removed, true);
    assert.equal((await rpc(current.client, "QueueRemove", { id: c.id }, current.meta)).removed, false);
    current.client.close();
    await current.host.stop();
    const db = new DatabaseSync(join(dir, "host.sqlite"));
    db.prepare("UPDATE turn_queue SET created_at = ? WHERE id = ?").run(1704067200000, a.id);
    db.close();
    current = await openHostProcess(dir, current.token);
    const recovered = await rpc(current.client, "QueueList", { sessionId }, current.meta);
    assert.deepEqual(recovered.entries.map((entry) => entry.id), [a.id, b.id]);
    assert.equal(recovered.entries[0].createdAt, "2024-01-01T00:00:00+00:00");
    assert.equal(recovered.entries[0].attachmentsJson, a.attachmentsJson);
    assert.equal(recovered.entries[0].priority, promotedA.priority);
    assert.deepEqual(
      (await rpc(current.client, "QueueList", {}, current.meta)).entries.map((entry) => entry.sessionId),
      [sessionId, sessionId, otherSessionId].sort(),
    );
  } finally {
    current?.client.close();
    await current?.host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pending prompt idempotency, per-session capacity, isolation, and invalid inputs are enforced", async () => {
  const dir = tempDir();
  let current;
  try {
    current = await openHost(dir);
    const firstSession = await createSession(current.client, current.meta, "Capacity one");
    const secondSession = await createSession(current.client, current.meta, "Capacity two");
    const invalidSession = await createSession(current.client, current.meta, "Invalid inputs");
    const original = queueRequest(firstSession, "same payload", {
      idempotencyKey: "same-key",
      principal: "alice",
      inputHash: "hash-1",
      id: "stable-queue-id",
    });
    const first = await rpc(current.client, "QueuePush", original, current.meta);
    const retry = await rpc(
      current.client,
      "QueuePush",
      queueRequest(firstSession, "different payload ignored by matching hash", {
        idempotencyKey: "same-key",
        principal: "alice",
        inputHash: "hash-1",
        id: "ignored-retry-id",
      }),
      current.meta,
    );
    assert.equal(retry.id, first.id);
    await assert.rejects(
      rpc(
        current.client,
        "QueuePush",
        queueRequest(firstSession, "changed", { idempotencyKey: "same-key", principal: "alice", inputHash: "hash-2" }),
        current.meta,
      ),
      { code: grpc.status.ALREADY_EXISTS, details: "IDEMPOTENCY_CONFLICT" },
    );
    const isolatedPrincipal = await rpc(
      current.client,
      "QueuePush",
      queueRequest(firstSession, "same key other principal", { idempotencyKey: "same-key", principal: "bob", inputHash: "hash-1" }),
      current.meta,
    );
    const isolatedSession = await rpc(
      current.client,
      "QueuePush",
      queueRequest(secondSession, "same key other session", { idempotencyKey: "same-key", principal: "alice", inputHash: "hash-1" }),
      current.meta,
    );
    assert.notEqual(isolatedPrincipal.id, first.id);
    assert.notEqual(isolatedSession.id, first.id);

    const fullIds = [first.id, isolatedPrincipal.id];
    for (let index = 2; index < 8; index += 1) {
      fullIds.push(
        (await rpc(current.client, "QueuePush", queueRequest(firstSession, `item-${index}`), current.meta)).id,
      );
    }
    await assert.rejects(
      rpc(current.client, "QueuePush", queueRequest(firstSession, "ninth"), current.meta),
      { code: grpc.status.RESOURCE_EXHAUSTED, details: "QUEUE_FULL" },
    );
    assert.equal(
      (await rpc(
        current.client,
        "QueuePush",
        queueRequest(firstSession, "retry when full", { idempotencyKey: "same-key", principal: "alice", inputHash: "hash-1" }),
        current.meta,
      )).id,
      first.id,
    );
    assert.equal((await rpc(current.client, "QueueList", { sessionId: secondSession }, current.meta)).entries.length, 1);
    assert.equal((await rpc(current.client, "QueueList", { sessionId: "missing" }, current.meta)).entries.length, 0);
    assert.equal((await rpc(current.client, "QueueList", { sessionId: "x' OR 1=1 --" }, current.meta)).entries.length, 0);
    assert.equal((await rpc(current.client, "QueueRemove", { id: "absent" }, current.meta)).removed, false);
    assert.equal((await rpc(current.client, "QueueReorder", { id: fullIds[0], direction: "up" }, current.meta)).moved, false);
    await assert.rejects(
      rpc(current.client, "QueueReorder", { id: "absent", direction: "sideways" }, current.meta),
      { code: grpc.status.INVALID_ARGUMENT, details: "direction must be up or down" },
    );
    await assert.rejects(
      rpc(current.client, "QueuePrioritize", { id: "absent" }, current.meta),
      { code: grpc.status.NOT_FOUND, details: "queue entry not found" },
    );
    await assert.rejects(
      rpc(current.client, "QueuePush", queueRequest("unknown-session", "valid"), current.meta),
      { code: grpc.status.NOT_FOUND },
    );
    for (const request of [
      queueRequest(firstSession, ""),
      queueRequest(invalidSession, "invalid attachments", { attachmentsJson: "{" }),
      queueRequest(invalidSession, "nonfinite attachments", { attachmentsJson: "1e999" }),
      queueRequest(invalidSession, "invalid voice origin", { voiceOriginJson: "NaN" }),
    ]) {
      await assert.rejects(
        rpc(current.client, "QueuePush", request, current.meta),
        { code: grpc.status.INVALID_ARGUMENT },
      );
    }
    await assert.rejects(
      rpc(current.client, "QueueList", { sessionId: firstSession }),
      { code: grpc.status.UNAUTHENTICATED },
    );
  } finally {
    current?.client.close();
    await current?.host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pending prompts and root Turn queue stay independent across a real Host process restart", async () => {
  const dir = tempDir();
  const token = randomBytes(32).toString("hex");
  let current;
  try {
    current = await openHostProcess(dir, token);
    const sessionId = await createSession(current.client, current.meta, "Independent queues");
    const active = await rpc(current.client, "BeginTurn", {
      sessionId, runtimeGeneration: 1, owner: "electron-main",
    }, current.meta);
    const firstTurn = await rpc(current.client, "EnqueueTurn", {
      sessionId, runtimeGeneration: 1, owner: "electron-main", idempotencyKey: "root-first",
    }, current.meta);
    const secondTurn = await rpc(current.client, "EnqueueTurn", {
      sessionId, runtimeGeneration: 1, owner: "electron-main", idempotencyKey: "root-second",
    }, current.meta);
    const firstPrompt = await rpc(current.client, "QueuePush", queueRequest(sessionId, "prompt first"), current.meta);
    const secondPrompt = await rpc(current.client, "QueuePush", queueRequest(sessionId, "prompt second"), current.meta);
    await rpc(current.client, "QueueReorder", { id: secondPrompt.id, direction: "up" }, current.meta);

    current.client.close();
    await current.host.stop();
    current = await openHostProcess(dir, token);

    assert.equal((await rpc(current.client, "GetTurn", { turnId: active.turnId }, current.meta)).status, "interrupted");
    assert.deepEqual(await Promise.all([firstTurn, secondTurn].map(async (turn) =>
      (await rpc(current.client, "GetTurn", { turnId: turn.turnId }, current.meta)).status)), ["queued", "queued"]);
    assert.deepEqual((await rpc(current.client, "QueueList", { sessionId }, current.meta)).entries.map(({ id }) => id),
      [secondPrompt.id, firstPrompt.id]);
    await assert.rejects(rpc(current.client, "StartNextTurn", {
      sessionId, runtimeGeneration: 1, owner: "electron-main", turnId: secondTurn.turnId,
    }, current.meta), { code: grpc.status.ABORTED, details: "TURN_NOT_NEXT" });

    const started = await rpc(current.client, "StartNextTurn", {
      sessionId, runtimeGeneration: 1, owner: "electron-main", idempotencyKey: "start-first-after-restart",
    }, current.meta);
    assert.equal(started.turnId, firstTurn.turnId);
    assert.deepEqual((await rpc(current.client, "QueueList", { sessionId }, current.meta)).entries.map(({ id }) => id),
      [secondPrompt.id, firstPrompt.id]);
    assert.equal((await rpc(current.client, "QueueRemove", { id: secondPrompt.id }, current.meta)).removed, true);
    assert.deepEqual((await rpc(current.client, "QueueList", { sessionId }, current.meta)).entries.map(({ id }) => id),
      [firstPrompt.id]);
    assert.equal((await rpc(current.client, "GetTurn", { turnId: secondTurn.turnId }, current.meta)).status, "queued");
  } finally {
    current?.client.close();
    await current?.host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
