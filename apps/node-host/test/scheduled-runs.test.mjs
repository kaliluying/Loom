import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { startNodeHostServer } from "../dist/index.js";

const PROTO_PATH = resolve(import.meta.dirname, "../../../packages/host-protocol/proto/agent_host/v1/host.proto");

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

function createClient(socketPath) {
  const packageDefinition = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const packageObject = grpc.loadPackageDefinition(packageDefinition);
  const HostControl = packageObject.agent_host.v1.HostControl;
  return new HostControl(`unix://${socketPath}`, grpc.credentials.createInsecure());
}

function callRpc(client, method, request, token) {
  const metadata = new grpc.Metadata();
  metadata.set("x-pi-host-token", token);
  return new Promise((resolveCall, rejectCall) => {
    client[method](request, metadata, (error, response) => {
      if (error) rejectCall(error);
      else resolveCall(response);
    });
  });
}

async function callDesktopRpc(client, method, params, token) {
  const response = await callRpc(client, "ExecuteDesktopRpc", { method, paramsJson: JSON.stringify(params) }, token);
  return JSON.parse(response.resultJson);
}

async function startHost(dir, dbPath = join(dir, "host.sqlite")) {
  const token = randomBytes(32).toString("hex");
  const socketPath = join(dir, "host.sock");
  const host = await startNodeHostServer({
    socketPath,
    dbPath,
    authToken: token,
    protoPath: PROTO_PATH,
  });
  return { host, client: createClient(socketPath), token };
}

test("scheduled task creation validates prompt before writing", async () => {
  const dir = makeTempDir("nh-scheduled-input-");
  const { host, client, token } = await startHost(dir);
  try {
    for (const request of [{ prompt: "", cadence: "manual" }, { cadence: "manual" }]) {
      await assert.rejects(
        callRpc(client, "CreateScheduledTask", request, token),
        (error) => error.code === grpc.status.INVALID_ARGUMENT && error.details === "prompt required",
      );
    }
    const empty = await callRpc(client, "ListScheduledTasks", {}, token);
    assert.equal(empty.tasks.length, 0);

    const created = await callRpc(
      client,
      "CreateScheduledTask",
      { title: "Valid task", prompt: "  run once  ", cadence: "manual" },
      token,
    );
    assert.equal(created.task.prompt, "run once");
    assert.equal(created.task.title, "Valid task");
    const listed = await callRpc(client, "ListScheduledTasks", {}, token);
    assert.deepEqual(listed.tasks.map((task) => task.id), [created.task.id]);

    const desktopTask = await callDesktopRpc(client, "scheduled.create", { prompt: "Desktop RPC", cadence: "manual" }, token);
    assert.equal(desktopTask.task.prompt, "Desktop RPC");
    const desktopList = await callDesktopRpc(client, "scheduled.list", {}, token);
    assert.deepEqual(desktopList.tasks.map((task) => task.id).sort(), [created.task.id, desktopTask.task.id].sort());
  } finally {
    client.close();
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedule CRUD calculates next occurrences with a controlled clock", async () => {
  const dir = makeTempDir("nh-scheduled-crud-");
  const { host, client, token } = await startHost(dir);
  try {
    const created = await callRpc(client, "CreateScheduledTask", {
      prompt: "Hourly task", cadence: "interval",
      schedule: { hour: 0, minute: 0, weekday: 0, intervalMinutes: 10 }, nowMs: 1000,
    }, token);
    assert.equal(created.task.nextRunAt, "1970-01-01T00:10:01Z");

    const beforeDue = await callRpc(client, "GetDueScheduledTasks", { nowMs: 600_999 }, token);
    assert.deepEqual(beforeDue.ids, []);
    const atDue = await callRpc(client, "GetDueScheduledTasks", { nowMs: 601_000 }, token);
    assert.deepEqual(atDue.ids, [created.task.id]);

    const updated = await callRpc(client, "UpdateScheduledTask", {
      id: created.task.id, prompt: "Updated interval",
      schedule: { hour: 0, minute: 0, weekday: 0, intervalMinutes: 15 }, nowMs: 2001,
    }, token);
    assert.equal(updated.task.prompt, "Updated interval");
    assert.equal(updated.task.nextRunAt, "1970-01-01T00:15:02.001000Z");
    const listed = await callDesktopRpc(client, "scheduled.list", {}, token);
    assert.equal(listed.tasks[0].nextRunAt, updated.task.nextRunAt);

    const cleared = await callRpc(client, "UpdateScheduledTask", { id: created.task.id, cadence: "manual", clearSchedule: true, nowMs: 3000 }, token);
    assert.equal(cleared.task.schedule, undefined);
    assert.equal(cleared.task.nextRunAt, undefined);
    assert.deepEqual((await callRpc(client, "GetDueScheduledTasks", { nowMs: 20_000_000 }, token)).ids, []);
    assert.equal((await callRpc(client, "DeleteScheduledTask", { id: created.task.id }, token)).ok, true);
    assert.equal((await callRpc(client, "DeleteScheduledTask", { id: created.task.id }, token)).ok, false);
  } finally {
    client.close();
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manual and due dispatch complete once and fence stale run ids", async () => {
  const dir = makeTempDir("nh-scheduled-dispatch-");
  const { host, client, token } = await startHost(dir);
  try {
    const manual = await callRpc(client, "CreateScheduledTask", { prompt: "Manual", cadence: "manual" }, token);
    const manualRun = await callRpc(client, "RunScheduledTask", { id: manual.task.id }, token);
    assert.ok(manualRun.sessionId);
    assert.equal(manualRun.prompt, "Manual");
    assert.equal((await callRpc(client, "FinishScheduledTaskRun", { runId: manualRun.runId, status: "completed" }, token)).ok, true);

    const secondManualRun = await callRpc(client, "RunScheduledTask", { id: manual.task.id }, token);
    assert.notEqual(secondManualRun.runId, manualRun.runId);
    assert.equal((await callRpc(client, "FinishScheduledTaskRun", { runId: manualRun.runId, status: "error", errorCode: "STALE" }, token)).ok, false);
    const active = await callRpc(client, "ListScheduledTaskRuns", { taskId: manual.task.id }, token);
    assert.equal(active.runs[0].id, secondManualRun.runId);
    assert.equal(active.runs[0].status, "running");
    await callRpc(client, "FinishScheduledTaskRun", { runId: secondManualRun.runId, status: "completed" }, token);

    const due = await callRpc(client, "CreateScheduledTask", {
      prompt: "Due task", cadence: "interval",
      schedule: { hour: 0, minute: 0, weekday: 0, intervalMinutes: 10 }, nowMs: 1_000_000,
    }, token);
    const dueAt = 1_600_000;
    assert.deepEqual((await callDesktopRpc(client, "scheduled.due", { nowMs: dueAt }, token)).ids, [due.task.id]);
    const dueRun = await callDesktopRpc(client, "scheduled.run", { id: due.task.id, automatic: true, nowMs: dueAt }, token);
    assert.ok(dueRun.runId);
    await callDesktopRpc(client, "scheduled.finishRun", { runId: dueRun.runId, status: "error", errorCode: "RETRYABLE" }, token);

    await assert.rejects(
      callRpc(client, "RunScheduledTask", { id: due.task.id, automatic: true, nowMs: dueAt }, token),
      (error) => error.code === grpc.status.FAILED_PRECONDITION && error.details === "SCHEDULE_NOT_DUE",
    );
    const runs = await callDesktopRpc(client, "scheduled.listRuns", { taskId: due.task.id }, token);
    assert.equal(runs.runs.length, 1);
    assert.equal(runs.runs[0].status, "error");
    assert.equal(runs.runs[0].errorCode, "RETRYABLE");

    const late = await callRpc(client, "CreateScheduledTask", {
      prompt: "Missed occurrence", cadence: "interval",
      schedule: { hour: 0, minute: 0, weekday: 0, intervalMinutes: 10 }, nowMs: 2_000_000,
    }, token);
    const lateDueAt = 2_600_000;
    await assert.rejects(
      callRpc(client, "RunScheduledTask", { id: late.task.id, automatic: true, nowMs: lateDueAt + 90_001 }, token),
      (error) => error.code === grpc.status.FAILED_PRECONDITION && error.details === "SCHEDULE_NOT_DUE",
    );
    const rescheduled = (await callRpc(client, "ListScheduledTasks", {}, token)).tasks.find((item) => item.id === late.task.id);
    assert.equal(Date.parse(rescheduled.nextRunAt), lateDueAt + 90_001 + 600_000);
  } finally {
    client.close();
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent automatic dispatch admits only one run of an occurrence", async () => {
  const dir = makeTempDir("nh-scheduled-concurrent-");
  const { host, client, token } = await startHost(dir);
  try {
    const task = await callRpc(client, "CreateScheduledTask", {
      prompt: "Single dispatch", cadence: "interval",
      schedule: { hour: 0, minute: 0, weekday: 0, intervalMinutes: 10 }, nowMs: 1_000_000,
    }, token);
    const dueAt = 1_600_000;
    const results = await Promise.allSettled([
      callRpc(client, "RunScheduledTask", { id: task.task.id, automatic: true, nowMs: dueAt }, token),
      callRpc(client, "RunScheduledTask", { id: task.task.id, automatic: true, nowMs: dueAt }, token),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    const rejected = results.find((result) => result.status === "rejected");
    assert.equal(rejected.reason.code, grpc.status.ALREADY_EXISTS);
    assert.equal(rejected.reason.details, "SCHEDULE_ALREADY_RUNNING");
    const runs = await callRpc(client, "ListScheduledTaskRuns", { taskId: task.task.id }, token);
    assert.equal(runs.runs.length, 1);
  } finally {
    client.close();
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed run transaction rolls back session, event, schedule and history writes", async () => {
  const dir = makeTempDir("nh-scheduled-rollback-");
  const dbPath = join(dir, "host.sqlite");
  const { host, client, token } = await startHost(dir, dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    const task = await callRpc(client, "CreateScheduledTask", {
      prompt: "Rollback", cadence: "interval",
      schedule: { hour: 0, minute: 0, weekday: 0, intervalMinutes: 10 }, nowMs: 1_000_000,
    }, token);
    const dueAt = 1_600_000;
    const readStoredTask = db.prepare("SELECT config_json, last_run_at, updated_at FROM scheduled_tasks WHERE id = ?");
    const storedBefore = readStoredTask.get(task.task.id);
    assert.equal(JSON.parse(storedBefore.config_json).nextRunAt, dueAt);
    const revisionBefore = db.prepare("SELECT COALESCE(MAX(revision), 0) AS revision FROM events").get().revision;
    db.exec(`CREATE TRIGGER reject_scheduled_run BEFORE INSERT ON task_runs BEGIN SELECT RAISE(ABORT, 'test rollback'); END`);
    await assert.rejects(
      callRpc(client, "RunScheduledTask", { id: task.task.id, automatic: true, nowMs: dueAt }, token),
      (error) => error.code === grpc.status.INTERNAL,
    );
    db.exec("DROP TRIGGER reject_scheduled_run");
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sessions").get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM task_runs").get().count, 0);
    assert.deepEqual(readStoredTask.get(task.task.id), storedBefore);
    const listed = await callDesktopRpc(client, "scheduled.list", {}, token);
    assert.equal(listed.tasks[0].nextRunAt, task.task.nextRunAt);
    assert.equal(db.prepare("SELECT COALESCE(MAX(revision), 0) AS revision FROM events").get().revision, revisionBefore);

    const retry = await callRpc(client, "RunScheduledTask", { id: task.task.id, automatic: true, nowMs: dueAt }, token);
    assert.ok(retry.runId);
    await callRpc(client, "FinishScheduledTaskRun", { runId: retry.runId, status: "completed" }, token);
  } finally {
    db.close();
    client.close();
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("host restart interrupts a running schedule and advances its next occurrence", async () => {
  const dir = makeTempDir("nh-scheduled-recovery-");
  const dbPath = join(dir, "host.sqlite");
  let { host, client, token } = await startHost(dir, dbPath);
  try {
    const now = Date.now();
    const task = await callRpc(client, "CreateScheduledTask", {
      prompt: "Restart", cadence: "interval",
      schedule: { hour: 0, minute: 0, weekday: 0, intervalMinutes: 10 }, nowMs: now - 600_000,
    }, token);
    const running = await callRpc(client, "RunScheduledTask", {
      id: task.task.id, automatic: true, nowMs: task.task.nextRunAt ? Date.parse(task.task.nextRunAt) : now,
    }, token);
    const priorNextRun = Date.parse((await callRpc(client, "ListScheduledTasks", {}, token)).tasks[0].nextRunAt);
    client.close();
    await host.stop();

    ({ host, client, token } = await startHost(dir, dbPath));
    const runs = await callRpc(client, "ListScheduledTaskRuns", { taskId: task.task.id }, token);
    assert.equal(runs.runs.length, 1);
    assert.equal(runs.runs[0].status, "aborted");
    assert.equal(runs.runs[0].errorCode, "INTERRUPTED");
    assert.ok(runs.runs[0].endedAt);
    const recoveredTask = (await callRpc(client, "ListScheduledTasks", {}, token)).tasks[0];
    assert.ok(Date.parse(recoveredTask.nextRunAt) > priorNextRun);
    assert.deepEqual((await callRpc(client, "GetDueScheduledTasks", { nowMs: Date.now() }, token)).ids, []);
    assert.ok(running.runId);
  } finally {
    client.close();
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
