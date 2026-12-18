import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { PythonHostBridge } from "../../desktop/electron/main/python-host-bridge.ts";
import { PythonHostClient } from "../../desktop/electron/main/python-host-client.ts";
import { startNodeHostServer } from "../dist/index.js";

const ROOT = resolve(import.meta.dirname, "../../..");
const PROTO = join(ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");

function fixture() {
  const artifacts = join(ROOT, ".artifacts");
  mkdirSync(artifacts, { recursive: true });
  const dir = mkdtempSync(join(artifacts, "lease-"));
  return { dir, socketPath: join(dir, "s"), dbPath: join(dir, "host.db") };
}

function sql(path, fn) {
  const db = new DatabaseSync(path);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

async function connect(paths, authToken) {
  const client = new PythonHostClient({
    ...paths, authToken, protoPath: PROTO, callTimeoutMs: 3_000,
  });
  try {
    await client.connect();
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}

function fence(code, grpcCode = 9) {
  return (error) => error.code === grpcCode && error.details.includes(code);
}

function commit(client, lease) {
  return client.commitTurnResult({ ...lease, status: "completed", messages: [{
    id: `message-${lease.turnId}`, role: "assistant", content: "Recovered work",
    status: "complete", createdAt: "2026-12-17T12:00:00Z",
  }] });
}

function seedTask(paths, lease, status = "running") {
  const id = `task-${lease.turnId}`;
  sql(paths.dbPath, (db) => db.prepare(`INSERT INTO tasks
    (id, session_id, turn_id, parent_tool_call_id, runtime_generation, owner,
     lease_token, lease_expires_at_ms, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, lease.sessionId, lease.turnId, id, lease.runtimeGeneration, lease.owner,
      randomBytes(32).toString("hex"), lease.leaseExpiresAtMs, status));
  return id;
}

async function assertInterrupted(client, lease, reason, taskId) {
  const result = await client.getTurn(lease.turnId);
  assert.equal(result.status, "interrupted");
  assert.equal(result.errorCode, reason);
  assert.equal(result.runtimeGeneration, lease.runtimeGeneration);
  const snapshot = await client.getSnapshot(lease.sessionId);
  const turn = snapshot.turns.find((row) => row.turnId === lease.turnId);
  assert.equal(turn.status, result.status);
  assert.equal(turn.errorCode, reason);
  assert.equal(turn.runtimeGeneration, result.runtimeGeneration);
  const terminal = snapshot.events.filter((event) =>
    event.type === "turn.interrupted" && JSON.parse(event.payloadJson).turnId === lease.turnId);
  assert.equal(terminal.length, 1);
  assert.equal(terminal[0].terminal, true);
  assert.deepEqual(JSON.parse(terminal[0].payloadJson), {
    turnId: lease.turnId, status: "interrupted", reason,
    runtimeGeneration: lease.runtimeGeneration, ...(lease.taskId ? { taskId: lease.taskId } : {}),
  });
  if (taskId) {
    const task = snapshot.tasks.find((row) => row.taskId === taskId);
    assert.equal(task.status, "interrupted");
    assert.equal(task.errorCode, reason);
    assert.equal(snapshot.events.filter((event) => event.type === "task.interrupted"
      && JSON.parse(event.payloadJson).taskId === taskId).length, 1);
  }
  const stream = client.subscribeEvents(lease.sessionId, terminal[0].revision - 1);
  try {
    const replay = await new Promise((resolveEvent, rejectEvent) => {
      const timer = setTimeout(() => rejectEvent(new Error("terminal replay timeout")), 3_000);
      stream.once("error", (error) => { clearTimeout(timer); rejectEvent(error); });
      stream.once("data", (event) => { clearTimeout(timer); resolveEvent(event); });
    });
    assert.equal(replay.eventId, terminal[0].eventId);
    assert.equal(replay.terminal, true);
    assert.equal(replay.payloadJson, terminal[0].payloadJson);
  } finally {
    stream.cancel();
  }
}

test("Main client: controlled lease boundary, identity fences, atomic rotation and expiry", async () => {
  const paths = fixture();
  const authToken = randomBytes(32).toString("hex");
  let now = 1_000_000;
  const host = await startNodeHostServer({
    ...paths, authToken, protoPath: PROTO,
    modules: [(_registry, { store }) => { store.nowMs = () => now; }],
  });
  let client;
  try {
    client = await connect(paths, authToken);
    const session = await client.createSession(paths.dir, "Controlled lease");
    const initial = await client.beginTurn(session.id, 7, "main", "bound-task", "admission-key");
    now += 123;
    const renewed = await client.renewTurnLease(initial);
    assert.match(renewed.leaseToken, /^[a-f0-9]{64}$/);
    assert.notEqual(renewed.leaseToken, initial.leaseToken);
    assert.equal(renewed.leaseExpiresAtMs, now + 30_000);
    assert.deepEqual(await client.beginTurn(session.id, 7, "main", "bound-task", "admission-key"), initial);
    const before = await client.getSnapshot(session.id);
    for (const method of ["renewTurnLease", "reconnectTurn"]) {
      for (const [patch, code, grpcCode] of [
        [{ leaseToken: initial.leaseToken }, "TURN_LEASE"],
        [{ leaseToken: "" }, "TURN_LEASE"],
        [{ runtimeGeneration: 8 }, "RUNTIME_GENERATION"],
        [{ owner: "other" }, "TURN_OWNER"],
        [{ taskId: "" }, "TURN_TASK"],
        [{ sessionId: "missing" }, "turn not found", 5],
        [{ turnId: "" }, "turn not found", 5],
      ]) {
        await assert.rejects(client[method]({ ...renewed, ...patch }), fence(code, grpcCode));
      }
    }
    await assert.rejects(commit(client, initial), fence("TURN_LEASE"));
    assert.deepEqual(await client.getSnapshot(session.id), before);
    now = renewed.leaseExpiresAtMs - 1;
    const reconnected = await client.reconnectTurn(renewed);
    assert.notEqual(reconnected.leaseToken, renewed.leaseToken);
    assert.equal(reconnected.leaseExpiresAtMs, now + 30_000);
    const races = await Promise.allSettled([
      client.renewTurnLease(reconnected), client.reconnectTurn(reconnected),
    ]);
    assert.equal(races.filter((outcome) => outcome.status === "fulfilled").length, 1);
    assert.ok(fence("TURN_LEASE")(races.find((outcome) => outcome.status === "rejected").reason));
    const current = races.find((outcome) => outcome.status === "fulfilled").value;
    const eventCount = (await client.getSnapshot(session.id)).events.length;
    sql(paths.dbPath, (db) => db.exec(`CREATE TRIGGER fail_rotation BEFORE INSERT ON events
      WHEN NEW.type IN ('turn.lease_renewed', 'turn.reconnected')
      BEGIN SELECT RAISE(ABORT, 'rotation fixture'); END;`));
    await assert.rejects(client.renewTurnLease(current));
    assert.equal((await client.getSnapshot(session.id)).events.length, eventCount);
    assert.equal(sql(paths.dbPath, (db) => db.prepare(
      "SELECT lease_token FROM turns WHERE id = ?").get(current.turnId).lease_token), current.leaseToken);
    sql(paths.dbPath, (db) => db.exec("DROP TRIGGER fail_rotation"));
    const finalLease = await client.reconnectTurn(current);
    const taskId = seedTask(paths, finalLease);
    now = finalLease.leaseExpiresAtMs;
    sql(paths.dbPath, (db) => db.exec(`CREATE TRIGGER fail_expiry BEFORE INSERT ON events
      WHEN NEW.type = 'turn.interrupted' BEGIN SELECT RAISE(ABORT, 'expiry fixture'); END;`));
    await assert.rejects(client.reconnectTurn(finalLease));
    assert.equal((await client.getTurn(finalLease.turnId)).status, "running");
    assert.equal(sql(paths.dbPath, (db) => db.prepare(
      "SELECT status FROM tasks WHERE id = ?").get(taskId).status), "running");
    sql(paths.dbPath, (db) => db.exec("DROP TRIGGER fail_expiry"));
    await assert.rejects(client.reconnectTurn(finalLease), fence("LEASE_EXPIRED"));
    await assert.rejects(client.renewTurnLease(finalLease), fence("TURN_INTERRUPTED"));
    await assertInterrupted(client, finalLease, "lease_expired", taskId);
    const events = (await client.getSnapshot(session.id)).events;
    const rotations = events.filter((event) => ["turn.lease_renewed", "turn.reconnected"].includes(event.type));
    assert.equal(rotations.length, 4);
    for (const event of rotations) {
      assert.equal(event.terminal, false);
      assert.deepEqual(JSON.parse(event.payloadJson), {
        turnId: initial.turnId, runtimeGeneration: 7, taskId: "bound-task",
      });
    }
    for (const [status, code] of [
      ["cancellation_requested", "TURN_CANCELLED"], ["queued", "TURN_TERMINAL"],
    ]) {
      const other = await client.createSession(paths.dir, status);
      const lease = await client.beginTurn(other.id, 1);
      sql(paths.dbPath, (db) => db.prepare(
        "UPDATE turns SET status = ? WHERE id = ?").run(status, lease.turnId));
      const snapshot = await client.getSnapshot(other.id);
      for (const method of ["renewTurnLease", "reconnectTurn"]) {
        await assert.rejects(client[method](lease), fence(code));
      }
      assert.deepEqual(await client.getSnapshot(other.id), snapshot);
    }
  } finally {
    client?.close();
    await host.stop();
  }
});

test("compatibility settlement durably interrupts an expired lease without a late result", async (t) => {
  for (const kind of ["node", "python"]) {
    const paths = fixture();
    const host = await spawnHost(kind, paths, t);
    const session = await host.client.createSession(paths.dir, "Expired compatibility turn");
    const turn = await host.client.beginTurn(session.id, 1);
    sql(paths.dbPath, (db) => db.prepare(
      "UPDATE turns SET lease_expires_at_ms = 1 WHERE id = ?").run(turn.turnId));

    await assert.rejects(host.client.executeDesktopRpc("session.endTurn", {
      turnId: turn.turnId, status: "completed",
    }));
    assert.equal((await host.client.getTurn(turn.turnId)).status, "interrupted", kind);
    assert.equal(sql(paths.dbPath, (db) => db.prepare(
      "SELECT COUNT(*) AS n FROM turn_notifications WHERE turn_id = ?").get(turn.turnId).n), 0, kind);
    const events = (await host.client.getSnapshot(session.id)).events;
    assert.equal(events.filter((event) => event.type === "turn.interrupted").length, 1, kind);
    assert.equal(events.some((event) => event.type === "turn.completed"), false, kind);
  }
});

test("Desktop compatibility bridge renews long turns on Node and Python Hosts", async (t) => {
  for (const kind of ["node", "python"]) {
    const paths = fixture();
    const host = await spawnHost(kind, paths, t);
    const exitHandlers = new Set();
    const hostProcess = {
      onExit(handler) { exitHandlers.add(handler); return () => exitHandlers.delete(handler); },
    };
    const bridge = new PythonHostBridge(paths.dir, host.client, hostProcess);
    const executeDesktopRpc = host.client.executeDesktopRpc.bind(host.client);
    let finishRenewal;
    let failRenewal;
    const renewed = new Promise((resolveRenewal, rejectRenewal) => {
      finishRenewal = resolveRenewal;
      failRenewal = rejectRenewal;
    });
    const renewTurnLease = host.client.renewTurnLease.bind(host.client);
    host.client.executeDesktopRpc = async (method, params, ...args) => {
      const result = await executeDesktopRpc(method, params, ...args);
      return method === "session.beginTurn"
        ? { ...result, leaseExpiresAtMs: Date.now() + 30 }
        : result;
    };
    host.client.renewTurnLease = async (lease) => {
      try {
        const result = await renewTurnLease(lease);
        finishRenewal(result);
        return result;
      } catch (error) {
        failRenewal(error);
        throw error;
      }
    };
    try {
      const session = await host.client.createSession(paths.dir, "Compat long " + kind);
      const begun = await bridge.call("session.beginTurn", { sessionId: session.id });
      assert.deepEqual(Object.keys(begun), ["turnId"]);
      let renewalTimer;
      const timeout = new Promise((_, reject) => {
        renewalTimer = setTimeout(() => reject(new Error(kind + " lease renewal timed out")), 3_000);
      });
      const renewedLease = await Promise.race([renewed, timeout]);
      clearTimeout(renewalTimer);
      assert.equal(renewedLease.turnId, begun.turnId, kind);
      assert.equal((await host.client.getTurn(begun.turnId)).status, "running", kind);

      const ended = await bridge.call("session.endTurn", {
        turnId: begun.turnId,
        status: "completed",
      });
      assert.equal(ended.ok, true, kind);
      assert.equal((await host.client.getTurn(begun.turnId)).status, "completed", kind);
    } finally {
      await bridge.dispose();
    }
  }
});

async function spawnHost(kind, paths, t) {
  const authToken = randomBytes(32).toString("hex");
  const python = kind === "python";
  const child = spawn(python ? join(ROOT, "apps/python-host/.venv/bin/python") : process.execPath,
    python ? ["-m", "pi_host.server", "--socket", paths.socketPath, "--db", paths.dbPath]
      : [join(ROOT, "apps/node-host/dist/cli.js"), "--socket", paths.socketPath,
        "--db", paths.dbPath, "--proto", PROTO],
    { cwd: python ? join(ROOT, "apps/python-host") : ROOT, stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise((resolveExit) => child.once("close", (code, signal) => resolveExit({ code, signal })));
  const stop = async (signal = "SIGTERM") => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    const timer = setTimeout(() => child.kill("SIGKILL"), 3_000);
    try { return await exited; } finally { clearTimeout(timer); }
  };
  t.after(() => stop());
  await new Promise((resolveReady, rejectReady) => {
    let output = "";
    let errors = "";
    const timer = setTimeout(() => rejectReady(new Error(`${kind} readiness timeout: ${errors}`)), 10_000);
    const ready = () => { clearTimeout(timer); resolveReady(); };
    child.stdout.on("data", (chunk) => { output += chunk; if (output.includes("READY\n")) ready(); });
    child.stderr.on("data", (chunk) => { errors += chunk; });
    child.once("error", (error) => { clearTimeout(timer); rejectReady(error); });
    child.once("close", () => { clearTimeout(timer); rejectReady(new Error(`${kind} exited: ${errors}`)); });
    child.stdin.on("error", (error) => { clearTimeout(timer); rejectReady(error); });
    child.stdin.end(`${authToken}\n`);
  });
  const client = await connect(paths, authToken);
  t.after(() => client.close());
  return { client, stop };
}

for (const [kind, recoveryKind] of [["node", "node"], ["python", "python"], ["python", "node"]]) {
  test(`${kind} -> ${recoveryKind}: production Main client survives actual Host death and fences superseded Runtimes`, async (t) => {
    const paths = fixture();
    let host = await spawnHost(kind, paths, t);
    let client = host.client;
    const session = await client.createSession(paths.dir, "Restart recovery");
    const first = await client.beginTurn(session.id, 1);
    const renewed = await client.renewTurnLease(first);
    const lease = await client.reconnectTurn(renewed);
    assert.notEqual(first.leaseToken, renewed.leaseToken);
    assert.notEqual(renewed.leaseToken, lease.leaseToken);
    await assert.rejects(client.reconnectTurn(first), fence("TURN_LEASE"));
    const taskId = seedTask(paths, lease, "cancellation_requested");
    const other = await client.createSession(paths.dir, "Cancelling and queued work");
    const cancelling = await client.beginTurn(other.id, 1);
    sql(paths.dbPath, (db) => db.prepare(
      "UPDATE turns SET status = 'cancellation_requested' WHERE id = ?").run(cancelling.turnId));
    const dormantSession = await client.createSession(paths.dir, "Dormant queue");
    const dormant = await client.beginTurn(dormantSession.id, 1);
    sql(paths.dbPath, (db) => db.prepare(
      "UPDATE turns SET status = 'queued' WHERE id = ?").run(dormant.turnId));
    assert.equal((await host.stop("SIGKILL")).signal, "SIGKILL");
    client.close();
    host = await spawnHost(recoveryKind, paths, t);
    client = host.client;
    await assertInterrupted(client, lease, "host_restart", taskId);
    await assertInterrupted(client, cancelling, "host_restart");
    assert.equal((await client.getTurn(dormant.turnId)).status, "queued");
    assert.equal((await client.getSnapshot(dormantSession.id)).events
      .filter((event) => event.type === "turn.interrupted").length, 0);
    for (const generation of [1, 2]) {
      await assert.rejects(client.reconnectTurn({ ...lease, runtimeGeneration: generation }), fence("TURN_INTERRUPTED"));
      await assert.rejects(commit(client, { ...lease, runtimeGeneration: generation }), fence("TURN_INTERRUPTED"));
    }
    const replacement = await client.beginTurn(session.id, 2);
    const next = await client.beginTurn(session.id, 3);
    await assertInterrupted(client, replacement, "runtime_replaced");
    await assert.rejects(client.renewTurnLease({ ...next, runtimeGeneration: 2 }), fence("RUNTIME_GENERATION"));
    await assert.rejects(client.reconnectTurn(replacement), fence("TURN_INTERRUPTED"));
    await assert.rejects(commit(client, replacement), fence("TURN_INTERRUPTED"));
    const result = await commit(client, next);
    assert.equal(result.status, "completed");
    assert.deepEqual(await commit(client, next), result);
    for (const method of ["renewTurnLease", "reconnectTurn"]) {
      await assert.rejects(client[method](next), fence("TURN_TERMINAL"));
    }
    const expiring = await client.beginTurn(session.id, 4);
    sql(paths.dbPath, (db) => db.prepare(
      "UPDATE turns SET lease_expires_at_ms = 1 WHERE id = ?").run(expiring.turnId));
    await assert.rejects(client.renewTurnLease(expiring), fence("LEASE_EXPIRED"));
    await assertInterrupted(client, expiring, "lease_expired");
    const fresh = await client.beginTurn(session.id, 5);
    assert.equal((await commit(client, fresh)).status, "completed");
    client.close();
    await host.stop();
    host = await spawnHost(recoveryKind, paths, t);
    await assertInterrupted(host.client, lease, "host_restart", taskId);
    assert.deepEqual(await host.client.getTurn(next.turnId), result);
  });
}
