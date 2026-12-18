import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { PythonHostClient } from "../../desktop/electron/main/python-host-client.ts";
import { startNodeHostServer } from "../dist/index.js";

const ROOT = resolve(import.meta.dirname, "../../..");
const PROTO = join(ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "nh-turn-control-"));
  chmodSync(dir, 0o700);
  const token = randomBytes(32).toString("hex");
  const paths = { socketPath: join(dir, "host.sock"), dbPath: join(dir, "host.sqlite") };
  let host = await startNodeHostServer({ ...paths, authToken: token, protoPath: PROTO });
  let client = new PythonHostClient({ ...paths, authToken: token, protoPath: PROTO, callTimeoutMs: 3_000 });
  await client.connect();
  const session = await client.createSession(dir, "Queue test");
  t.after(async () => { client.close(); if (host) await host.stop(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, paths, token, get client() { return client; }, session, restart: async () => {
    client.close(); await host.stop(); host = await startNodeHostServer({ ...paths, authToken: token, protoPath: PROTO });
    client = new PythonHostClient({ ...paths, authToken: token, protoPath: PROTO, callTimeoutMs: 3_000 });
    await client.connect(); return client;
  } };
}

test("durable root Turns cap queue size, remain dormant on restart, and dispatch FIFO explicitly", async (t) => {
  const { client, session, restart } = await fixture(t);
  const active = await client.beginTurn(session.id, 1);
  const queued = [];
  for (let i = 0; i < 8; i++) queued.push(await client.enqueueTurn(session.id, 1, "electron-main", "", `enqueue-${i}`));
  await assert.rejects(client.enqueueTurn(session.id, 1, "electron-main", "", "overflow"), (error) => error.code === 8 && error.details.includes("TURN_QUEUE_FULL"));
  await assert.rejects(client.startNextTurn({ sessionId: session.id, runtimeGeneration: 1 }), (error) => error.code === 10 && error.details.includes("TURN_BUSY"));
  const afterRestart = await restart();
  assert.equal((await afterRestart.getTurn(active.turnId)).status, "interrupted");
  assert.deepEqual(await Promise.all(queued.map(async (turn) => (await afterRestart.getTurn(turn.turnId)).status)), Array(8).fill("queued"));
  await assert.rejects(
    afterRestart.startNextTurn({ sessionId: session.id, runtimeGeneration: 1, turnId: queued[1].turnId }),
    (error) => error.code === 10 && error.details.includes("TURN_NOT_NEXT"),
  );
  for (const turn of queued) {
    const started = await afterRestart.startNextTurn({ sessionId: session.id, runtimeGeneration: 1 });
    assert.equal(started.turnId, turn.turnId);
    assert.equal(started.status, "running");
    await afterRestart.commitTurnResult({ ...started, status: "completed", messages: [{ id: `answer-${turn.turnId}`, role: "assistant", content: "ok", status: "complete", createdAt: "2026-12-17T00:00:00Z" }] });
  }
  assert.equal((await afterRestart.startNextTurn({ sessionId: session.id, runtimeGeneration: 1 })).found, false);
});

test("queued and active cancellation are repeatable and fence late completion", async (t) => {
  const setup = await fixture(t);
  const { session } = setup;
  const client = setup.client;
  const queued = await client.enqueueTurn(session.id, 1);
  const cancelledQueued = await client.cancelTurn({ turnId: queued.turnId, sessionId: session.id, runtimeGeneration: 1 });
  assert.equal(cancelledQueued.status, "cancelled");
  assert.equal((await client.cancelTurn({ turnId: queued.turnId, sessionId: session.id, runtimeGeneration: 1 })).status, "cancelled");
  await assert.rejects(client.startNextTurn({ sessionId: session.id, runtimeGeneration: 1, turnId: queued.turnId }), (error) => error.code === 10 && error.details.includes("TURN_NOT_QUEUED"));

  const active = await client.beginTurn(session.id, 1);
  const first = await client.cancelTurn({ turnId: active.turnId, sessionId: session.id, runtimeGeneration: 1, leaseToken: active.leaseToken });
  assert.equal(first.status, "cancellation_requested");
  assert.equal(first.cancellationRequested, true);
  for (const status of ["completed", "error"]) {
    await assert.rejects(client.executeDesktopRpc("session.endTurn", { turnId: active.turnId, status }),
      (error) => error.code === 9 && error.details.includes("TURN_CANCELLED"));
  }
  const lateResult = { ...active, status: "completed", messages: [{ id: "late", role: "assistant", content: "late", status: "complete", createdAt: "2026-12-17T00:00:00Z" }] };
  await assert.rejects(client.commitTurnResult(lateResult), (error) => error.code === 9);
  assert.equal((await client.getTurn(active.turnId)).status, "cancellation_requested");
  const cancelled = await client.commitTurnResult({ ...active, status: "cancelled", errorCode: "user_cancelled", messages: [{ id: "cancelled", role: "assistant", content: "Cancelled", status: "complete", createdAt: "2026-12-17T00:00:00Z" }] });
  assert.equal(cancelled.status, "cancelled");
  assert.equal((await client.getTurn(active.turnId)).status, "cancelled");
  assert.equal((await client.cancelTurn({ turnId: active.turnId, sessionId: session.id, runtimeGeneration: 1, leaseToken: active.leaseToken })).status, "cancelled");
  const recovered = await setup.restart();
  const snapshot = await recovered.getSnapshot(session.id);
  assert.deepEqual(snapshot.events.filter((event) => event.type.startsWith("turn.")).map((event) => event.type), [
    "turn.queued", "turn.cancelled", "turn.started", "turn.cancel_requested", "turn.cancelled",
  ]);
  assert.equal(snapshot.events.at(-1).revision, snapshot.eventRevision);
  assert.deepEqual(snapshot.turns.map((turn) => turn.status), ["cancelled", "cancelled"]);
});

test("settling a cancelled Turn terminates active child Tasks", async (t) => {
  const { client, session, paths } = await fixture(t);
  const turn = await client.beginTurn(session.id, 1);
  const taskId = "child-task";
  const db = new DatabaseSync(paths.dbPath);
  try {
    db.prepare("INSERT INTO tasks(id, session_id, turn_id, parent_tool_call_id, runtime_generation, owner, lease_token, " +
      "lease_expires_at_ms, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running')").run(
      taskId, session.id, turn.turnId, "tool-call", turn.runtimeGeneration, "task:" + taskId, "task-lease", turn.leaseExpiresAtMs,
    );
  } finally { db.close(); }
  await client.cancelTurn({ turnId: turn.turnId, sessionId: session.id, runtimeGeneration: 1, leaseToken: turn.leaseToken });

  await client.executeDesktopRpc("session.endTurn", { turnId: turn.turnId, status: "aborted" });

  assert.equal((await client.getTurn(turn.turnId)).status, "aborted");
  const snapshot = await client.getSnapshot(session.id);
  assert.equal(snapshot.tasks.find((task) => task.taskId === taskId).status, "cancelled");
  assert.deepEqual(snapshot.events.filter((event) => event.type.startsWith("task.")).map((event) => event.type), [
    "task.cancellation_requested", "task.cancelled",
  ]);
});

test("standard cancelled Turn result atomically fences cancelled child Task leases", async (t) => {
  const { client, session, paths } = await fixture(t);
  const turn = await client.beginTurn(session.id, 1);
  const taskId = "child-task";
  const db = new DatabaseSync(paths.dbPath);
  try {
    db.prepare("INSERT INTO tasks(id, session_id, turn_id, parent_tool_call_id, runtime_generation, owner, lease_token, " +
      "lease_expires_at_ms, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running')").run(
      taskId, session.id, turn.turnId, "tool-call", turn.runtimeGeneration, "task:" + taskId,
      randomBytes(32).toString("hex"), turn.leaseExpiresAtMs,
    );
  } finally { db.close(); }
  await client.cancelTurn({ turnId: turn.turnId, sessionId: session.id, runtimeGeneration: 1, leaseToken: turn.leaseToken });
  const result = await client.commitTurnResult({
    ...turn,
    status: "cancelled",
    errorCode: "user_cancelled",
    messages: [{ id: "cancelled-parent", role: "assistant", content: "Cancelled", status: "complete", createdAt: "2026-12-17T00:00:00Z" }],
  });
  assert.equal(result.status, "cancelled");
  const verify = new DatabaseSync(paths.dbPath, { readOnly: true });
  try { assert.equal(verify.prepare("SELECT status FROM tasks WHERE id = ?").get(taskId).status, "cancelled"); }
  finally { verify.close(); }
  const snapshot = await client.getSnapshot(session.id);
  assert.deepEqual(snapshot.events.filter((event) => event.type.startsWith("task.")).map((event) => event.type), [
    "task.cancellation_requested", "task.cancelled",
  ]);
});
