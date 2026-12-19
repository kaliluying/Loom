import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { startNodeHostServer } from "../dist/index.js";

const PROTO_PATH = resolve(import.meta.dirname, "../../../packages/host-protocol/proto/agent_host/v1/host.proto");

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "nh-desktop-parity-"));
  chmodSync(dir, 0o700);
  return dir;
}

function clientFor(socketPath) {
  const definition = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const HostControl = grpc.loadPackageDefinition(definition).agent_host.v1.HostControl;
  return new HostControl("unix://" + socketPath, grpc.credentials.createInsecure());
}

function metadata(token) {
  const value = new grpc.Metadata();
  value.set("x-pi-host-token", token);
  return value;
}

function callRpc(client, method, request, token) {
  return new Promise((resolveCall, rejectCall) => {
    client[method](request, metadata(token), { deadline: new Date(Date.now() + 10_000) }, (error, response) => {
      if (error) rejectCall(error);
      else resolveCall(response);
    });
  });
}

async function desktop(client, method, params, token) {
  const response = await callRpc(client, "ExecuteDesktopRpc", {
    method,
    paramsJson: JSON.stringify(params),
  }, token);
  return JSON.parse(response.resultJson);
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await predicate();
    if (result) return result;
    await delay(20);
  }
  throw new Error("Timed out waiting for desktop parity state");
}

test("Node Host serves Desktop parity RPCs and background task lifecycle", async () => {
  const dir = tempDir();
  const dataDir = join(dir, "desktop-data");
  const workspace = join(dir, "workspace");
  mkdirSync(dataDir, { mode: 0o700 });
  mkdirSync(workspace, { mode: 0o700 });
  const visualizationDir = join(dataDir, "visualizations", "fixture-session");
  mkdirSync(visualizationDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(visualizationDir, "chart.html"), "<html>fixture</html>", "utf8");
  writeFileSync(join(dir, "outside.html"), "outside", "utf8");
  symlinkSync(join(dir, "outside.html"), join(visualizationDir, "escape.html"));

  const priorDataDir = process.env.LOOM_DATA_DIR;
  process.env.LOOM_DATA_DIR = dataDir;
  const token = randomBytes(32).toString("hex");
  const host = await startNodeHostServer({
    socketPath: join(dir, "host.sock"),
    dbPath: join(dir, "host.sqlite"),
    authToken: token,
    protoPath: PROTO_PATH,
  });
  const client = clientFor(host.socketPath);
  try {
    const session = await callRpc(client, "CreateSession", {
      projectRoot: workspace,
      title: "Desktop parity",
      idempotencyKey: "desktop-parity-session",
    }, token);

    assert.deepEqual(await desktop(client, "todos.get", { sessionId: session.id }, token), {
      sessionId: session.id,
      todos: [],
      revision: 0,
      updatedAt: 0,
    });

    const database = new DatabaseSync(host.dbPath);
    try {
      database.prepare(
        "INSERT INTO todo_snapshots(session_id, revision, updated_at, todos_json) VALUES (?, ?, ?, ?)",
      ).run(session.id, 3, 1234, JSON.stringify([{ content: "Ship", status: "in_progress" }]));
    } finally {
      database.close();
    }
    assert.deepEqual(await desktop(client, "todos.get", { sessionId: session.id }, token), {
      sessionId: session.id,
      todos: [{ content: "Ship", status: "in_progress" }],
      revision: 3,
      updatedAt: 1234,
    });

    assert.deepEqual(await desktop(client, "permissions.resolve", {
      requestId: "permission-fixture",
      decision: "allow-session",
    }, token), { ok: true });
    const permissionDatabase = new DatabaseSync(host.dbPath);
    try {
      const row = permissionDatabase.prepare(
        "SELECT value_json FROM kv WHERE ns = 'permissions' AND key = ?",
      ).get("permission-fixture");
      assert.deepEqual(JSON.parse(row.value_json).decision, "allow-session");
    } finally {
      permissionDatabase.close();
    }

    assert.deepEqual(await desktop(client, "visualizations.readFragment", {
      sessionId: "fixture-session",
      fileName: "chart.html",
    }, token), { ok: true, base64: Buffer.from("<html>fixture</html>").toString("base64") });
    assert.deepEqual(await desktop(client, "visualizations.readFragment", {
      sessionId: "fixture-session",
      fileName: "escape.html",
    }, token), { ok: false, code: "not-found" });
    assert.deepEqual(await desktop(client, "visualizations.readFragment", {
      sessionId: "fixture-session",
      fileName: "missing.html",
    }, token), { ok: false, code: "not-found" });

    const shellGrant = await callRpc(client, "GrantCapability", {
      sessionId: session.id,
      projectRoot: workspace,
      capability: "shell",
      capabilityClass: "workspace.shell",
      idempotencyKey: "desktop-parity-shell-grant",
    }, token);
    assert.equal(shellGrant.revoked, false);
    const turn = await callRpc(client, "BeginTurn", {
      sessionId: session.id,
      runtimeGeneration: 1,
      owner: "desktop-parity-test",
      idempotencyKey: "desktop-parity-turn",
    }, token);
    const tool = await callRpc(client, "ExecuteTool", {
      sessionId: session.id,
      turnId: turn.turnId,
      toolCallId: "desktop-parity-tool",
      toolName: "Bash",
      argsJson: JSON.stringify({ command: "printf bg-out; printf bg-err >&2; sleep 30", runInBackground: true }),
      idempotencyKey: "desktop-parity-tool-key",
      runtimeGeneration: turn.runtimeGeneration,
      owner: turn.owner,
      leaseToken: turn.leaseToken,
      principal: "agent-runtime",
    }, token);
    assert.equal(tool.status, "succeeded");

    const listed = await waitFor(async () => {
      const result = await desktop(client, "backgroundTasks.list", {}, token);
      return result.tasks.find((task) => task.sessionId === session.id && task.command.includes("bg-out"));
    });
    const output = await waitFor(async () => {
      const result = await desktop(client, "backgroundTasks.output", { id: listed.id }, token);
      return result.stdout.includes("bg-out") && result.stderr.includes("bg-err") ? result : null;
    });
    assert.equal(output.state, "running");
    assert.deepEqual(await desktop(client, "backgroundTasks.stop", { id: listed.id }, token), {
      ok: true,
      found: true,
    });
    const stopped = await waitFor(async () => {
      const result = await desktop(client, "backgroundTasks.output", { id: listed.id }, token);
      return result.state === "stopped" ? result : null;
    });
    assert.equal(stopped.state, "stopped");
    assert.deepEqual(await desktop(client, "backgroundTasks.stop", { id: listed.id }, token), {
      ok: true,
      found: false,
    });

    await callRpc(client, "CommitTurnResult", {
      sessionId: session.id,
      turnId: turn.turnId,
      runtimeGeneration: turn.runtimeGeneration,
      owner: turn.owner,
      leaseToken: turn.leaseToken,
      status: "completed",
      messagesJson: [JSON.stringify({ id: "desktop-parity-answer", role: "assistant", content: "done" })],
    }, token);
    const deletionTurn = await callRpc(client, "BeginTurn", {
      sessionId: session.id,
      runtimeGeneration: 2,
      owner: "desktop-parity-test",
      idempotencyKey: "desktop-parity-deletion-turn",
    }, token);
    const deletionPidFile = join(dir, "deletion-task.pid");
    const deletionTool = await callRpc(client, "ExecuteTool", {
      sessionId: session.id,
      turnId: deletionTurn.turnId,
      toolCallId: "desktop-parity-deletion-tool",
      toolName: "Bash",
      argsJson: JSON.stringify({ command: `trap '' TERM; printf '%s\n' $$ > ${deletionPidFile}; while :; do sleep 1; done`, runInBackground: true }),
      idempotencyKey: "desktop-parity-deletion-tool-key",
      runtimeGeneration: deletionTurn.runtimeGeneration,
      owner: deletionTurn.owner,
      leaseToken: deletionTurn.leaseToken,
      principal: "agent-runtime",
    }, token);
    assert.equal(deletionTool.status, "succeeded");
    await waitFor(() => existsSync(deletionPidFile));
    const deletionPid = Number(readFileSync(deletionPidFile, "utf8").trim());
    await assert.rejects(callRpc(client, "DeleteSession", { sessionId: session.id, mode: "trash" }, token),
      (error) => error.code === grpc.status.FAILED_PRECONDITION);
    assert.doesNotThrow(() => process.kill(deletionPid, 0));
    await callRpc(client, "CommitTurnResult", {
      sessionId: session.id,
      turnId: deletionTurn.turnId,
      runtimeGeneration: deletionTurn.runtimeGeneration,
      owner: deletionTurn.owner,
      leaseToken: deletionTurn.leaseToken,
      status: "completed",
      messagesJson: [JSON.stringify({ id: "desktop-parity-deletion-answer", role: "assistant", content: "done" })],
    }, token);
    assert.deepEqual(await callRpc(client, "DeleteSession", {
      sessionId: session.id,
      mode: "trash",
      idempotencyKey: "desktop-parity-delete-session",
    }, token), { ok: true, sessionId: session.id, mode: "trash" });
    assert.throws(() => process.kill(deletionPid, 0), (error) => error.code === "ESRCH");
    const deletedTask = await waitFor(async () => {
      const result = await desktop(client, "backgroundTasks.list", {}, token);
      const task = result.tasks.find((item) => item.sessionId === session.id && item.state === "stopped");
      return task ?? null;
    });
    assert.equal(deletedTask.state, "stopped");

    const shutdownPidFile = join(dir, "shutdown-task.pid");
    const shutdownSession = await callRpc(client, "CreateSession", {
      projectRoot: workspace,
      title: "Desktop parity shutdown",
      idempotencyKey: "desktop-parity-shutdown-session",
    }, token);
    await callRpc(client, "GrantCapability", {
      sessionId: shutdownSession.id,
      projectRoot: workspace,
      capability: "shell",
      capabilityClass: "workspace.shell",
      idempotencyKey: "desktop-parity-shutdown-shell-grant",
    }, token);
    const shutdownTurn = await callRpc(client, "BeginTurn", {
      sessionId: shutdownSession.id,
      runtimeGeneration: 3,
      owner: "desktop-parity-test",
      idempotencyKey: "desktop-parity-shutdown-turn",
    }, token);
    const shutdownTool = await callRpc(client, "ExecuteTool", {
      sessionId: shutdownSession.id,
      turnId: shutdownTurn.turnId,
      toolCallId: "desktop-parity-shutdown-tool",
      toolName: "Bash",
      argsJson: JSON.stringify({ command: `printf '%s\n' $$ > ${shutdownPidFile}; trap '' TERM; while :; do sleep 1; done`, runInBackground: true }),
      idempotencyKey: "desktop-parity-shutdown-tool-key",
      runtimeGeneration: shutdownTurn.runtimeGeneration,
      owner: shutdownTurn.owner,
      leaseToken: shutdownTurn.leaseToken,
      principal: "agent-runtime",
    }, token);
    assert.equal(shutdownTool.status, "succeeded");
    await waitFor(() => existsSync(shutdownPidFile));
    const shutdownPid = Number(readFileSync(shutdownPidFile, "utf8").trim());
    assert.ok(Number.isInteger(shutdownPid) && shutdownPid > 0);
    await host.stop();
    await assert.doesNotReject((async () => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try { process.kill(shutdownPid, 0); } catch (error) {
          if (error?.code === "ESRCH") return;
          throw error;
        }
        await delay(25);
      }
      throw new Error("background task process survived host shutdown");
    })());
  } finally {
    client.close();
    await host.stop();
    if (priorDataDir === undefined) delete process.env.LOOM_DATA_DIR;
    else process.env.LOOM_DATA_DIR = priorDataDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
