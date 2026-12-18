import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { startNodeHostServer } from "../dist/index.js";

const PROTO_PATH = resolve(import.meta.dirname, "../../../packages/host-protocol/proto/agent_host/v1/host.proto");
const OUTPUT_LIMIT = 96 * 1024;

function makeTempDir() {
  const directory = mkdtempSync(join(tmpdir(), "nh-shell-"));
  chmodSync(directory, 0o700);
  return directory;
}

function createClient(socketPath) {
  const definition = protoLoader.loadSync(PROTO_PATH, { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true });
  const HostControl = grpc.loadPackageDefinition(definition).agent_host.v1.HostControl;
  return new HostControl("unix://" + socketPath, grpc.credentials.createInsecure());
}

function authMeta(token) {
  const metadata = new grpc.Metadata();
  metadata.set("x-pi-host-token", token);
  return metadata;
}

function callRpc(client, method, request, metadata) {
  return new Promise((resolveCall, rejectCall) => {
    client[method](request, metadata, { deadline: new Date(Date.now() + 15_000) }, (error, response) => {
      if (error) rejectCall(error);
      else resolveCall(response);
    });
  });
}

async function startFixture(t) {
  const directory = makeTempDir();
  const workspace = join(directory, "workspace");
  mkdirSync(workspace, { mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  const host = await startNodeHostServer({ socketPath: join(directory, "host.sock"), dbPath: join(directory, "host.sqlite"), authToken: token, protoPath: PROTO_PATH });
  const client = createClient(host.socketPath);
  const metadata = authMeta(token);
  const session = await callRpc(client, "CreateSession", { projectRoot: workspace, title: "Bash test" }, metadata);
  const turn = await callRpc(client, "BeginTurn", { sessionId: session.id, runtimeGeneration: 1, owner: "runtime-test", idempotencyKey: "turn-1" }, metadata);
  t.after(async () => {
    client.close();
    await host.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, workspace, client, metadata, session, turn, host };
}

async function grantShell(fixture) {
  await callRpc(fixture.client, "GrantCapability", { sessionId: fixture.session.id, projectRoot: fixture.workspace, capability: "shell", capabilityClass: "workspace.shell" }, fixture.metadata);
}

function executeRequest(fixture, overrides = {}) {
  return {
    sessionId: fixture.session.id,
    turnId: fixture.turn.turnId,
    toolCallId: "tool-call-1",
    toolName: "Bash",
    argsJson: JSON.stringify({ command: "printf ok", timeoutMs: 5_000 }),
    idempotencyKey: "shell-call-1",
    runtimeGeneration: fixture.turn.runtimeGeneration,
    owner: fixture.turn.owner,
    leaseToken: fixture.turn.leaseToken,
    principal: "agent-runtime",
    ...overrides,
  };
}

async function waitForFile(path) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (existsSync(path)) return;
    await delay(20);
  }
  throw new Error("Timed out waiting for " + path);
}

async function waitForStableFile(path) {
  await delay(180);
  const first = readFileSync(path, "utf8");
  await delay(180);
  assert.equal(readFileSync(path, "utf8"), first, "background process continued writing after RPC ended");
}

test("Bash reports a failed launch when the admitted workspace disappears", async (t) => {
  const fixture = await startFixture(t);
  await grantShell(fixture);
  renameSync(fixture.workspace, join(fixture.directory, "moved-workspace"));
  const result = await callRpc(fixture.client, "ExecuteTool", executeRequest(fixture), fixture.metadata);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "TOOL_FAILED");
  assert.equal((await callRpc(fixture.client, "Health", {}, fixture.metadata)).status, "SERVING");
});

test("Bash requires a granted workspace.shell capability", async (t) => {
  const fixture = await startFixture(t);
  await assert.rejects(callRpc(fixture.client, "ExecuteTool", executeRequest(fixture), fixture.metadata), (error) => error.code === grpc.status.PERMISSION_DENIED && /workspace.shell/.test(error.details));
});

test("Bash honors the selected shell identity and rejects stale identities before spawn", async (t) => {
  const fixture = await startFixture(t);
  await grantShell(fixture);
  const marker = join(fixture.workspace, "selected-shell-ran");
  const selected = await callRpc(fixture.client, "ExecuteTool", executeRequest(fixture, {
    argsJson: JSON.stringify({ command: "printf selected > '" + marker + "'", commandShellId: "bash", timeoutMs: 5_000 }),
  }), fixture.metadata);
  assert.equal(selected.status, "succeeded");
  assert.equal(readFileSync(marker, "utf8"), "selected");
  await assert.rejects(callRpc(fixture.client, "ExecuteTool", executeRequest(fixture, {
    toolCallId: "stale-shell-call", idempotencyKey: "stale-shell-key",
    argsJson: JSON.stringify({ command: "printf stale >> '" + marker + "'", commandShellId: "zsh", timeoutMs: 5_000 }),
  }), fixture.metadata), (error) => error.code === grpc.status.INVALID_ARGUMENT);
  assert.equal(readFileSync(marker, "utf8"), "selected");
});

test("Bash preserves observed stdout and stderr order in the bounded result", async (t) => {
  const fixture = await startFixture(t);
  await grantShell(fixture);
  const result = await callRpc(fixture.client, "ExecuteTool", executeRequest(fixture, {
    argsJson: JSON.stringify({ command: "printf 'out-1\\n'; sleep 0.05; printf 'err-1\\n' >&2; sleep 0.05; printf 'out-2\\n'", timeoutMs: 5_000 }),
  }), fixture.metadata);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.content.map((item) => item.kind), ["stdout", "stderr", "stdout"]);
  assert.match(result.content[0].text, /out-1/);
  assert.match(result.content[1].text, /err-1/);
  assert.match(result.content[2].text, /out-2/);
});

test("Bash applies output bounds independently to stdout and stderr", async (t) => {
  const fixture = await startFixture(t);
  await grantShell(fixture);
  const result = await callRpc(fixture.client, "ExecuteTool", executeRequest(fixture, {
    argsJson: JSON.stringify({ command: "printf '%0100000d' 0; printf stderr-tail >&2", timeoutMs: 5_000 }),
  }), fixture.metadata);
  assert.equal(result.status, "succeeded");
  assert.equal(result.truncated, true);
  assert.ok(result.content.some((item) => item.kind === "stderr" && item.text.includes("stderr-tail")));
  assert.equal(result.content.filter((item) => item.kind === "stdout").reduce((size, item) => size + Buffer.byteLength(item.text), 0), OUTPUT_LIMIT);
});

test("Bash rejects a turn lease after the turn has been replaced", async (t) => {
  const fixture = await startFixture(t);
  await grantShell(fixture);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(fixture.host.dbPath);
  db.prepare("UPDATE turns SET lease_expires_at_ms = 0 WHERE id = ?").run(fixture.turn.turnId);
  db.close();
  const replacement = await callRpc(fixture.client, "BeginTurn", { sessionId: fixture.session.id, runtimeGeneration: 2, owner: "runtime-test", idempotencyKey: "turn-2" }, fixture.metadata);
  const marker = join(fixture.workspace, "stale-lease-ran");
  await assert.rejects(callRpc(fixture.client, "ExecuteTool", executeRequest(fixture, { argsJson: JSON.stringify({ command: "touch " + marker, timeoutMs: 5_000 }) }), fixture.metadata), (error) => error.code === grpc.status.PERMISSION_DENIED);
  assert.equal(replacement.runtimeGeneration, 2);
  assert.equal(existsSync(marker), false);
});

test("Bash validates delegated Task leases and fences a rotated Task token", async (t) => {
  const fixture = await startFixture(t);
  await grantShell(fixture);
  const task = await callRpc(fixture.client, "BeginTask", {
    sessionId: fixture.session.id, turnId: fixture.turn.turnId, taskId: "task_shell_1",
    parentToolCallId: "parent_shell_call", runtimeGeneration: fixture.turn.runtimeGeneration,
    owner: fixture.turn.owner, leaseToken: fixture.turn.leaseToken,
  }, fixture.metadata);
  const marker = join(fixture.workspace, "task-shell-ran");
  const request = executeRequest(fixture, {
    taskId: task.taskId, owner: task.owner, leaseToken: task.leaseToken,
    toolCallId: "task-shell-call", idempotencyKey: "task-shell-key",
    argsJson: JSON.stringify({ command: "printf task > '" + marker + "'", timeoutMs: 5_000 }),
  });
  const result = await callRpc(fixture.client, "ExecuteTool", request, fixture.metadata);
  assert.equal(result.status, "succeeded");
  assert.equal(readFileSync(marker, "utf8"), "task");
  await callRpc(fixture.client, "RenewTaskLease", {
    sessionId: fixture.session.id, turnId: fixture.turn.turnId, taskId: task.taskId,
    runtimeGeneration: task.runtimeGeneration, owner: task.owner, leaseToken: task.leaseToken,
  }, fixture.metadata);
  const staleMarker = join(fixture.workspace, "stale-task-shell-ran");
  await assert.rejects(callRpc(fixture.client, "ExecuteTool", executeRequest(fixture, {
    ...request, toolCallId: "stale-task-shell-call", idempotencyKey: "stale-task-shell-key",
    argsJson: JSON.stringify({ command: "touch '" + staleMarker + "'", timeoutMs: 5_000 }),
  }), fixture.metadata), (error) => error.code === grpc.status.FAILED_PRECONDITION);
  assert.equal(existsSync(staleMarker), false);
});

test("Bash timeout kills the process group and truncates output at the byte limit", async (t) => {
  const fixture = await startFixture(t);
  await grantShell(fixture);
  const marker = join(fixture.workspace, "timeout-child-output");
  const command = "(while :; do printf x >> '" + marker + "'; sleep 0.02; done) & printf '%0100000d' 0; wait";
  const result = await callRpc(fixture.client, "ExecuteTool", executeRequest(fixture, { argsJson: JSON.stringify({ command, timeoutMs: 1_000 }) }), fixture.metadata);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "TOOL_TIMEOUT");
  assert.equal(result.truncated, true);
  assert.equal(result.content.reduce((size, item) => size + Buffer.byteLength(item.text), 0), OUTPUT_LIMIT);
  await waitForFile(marker);
  await waitForStableFile(marker);
});

test("Bash timeout escalates when a child ignores SIGTERM", async (t) => {
  const fixture = await startFixture(t);
  await grantShell(fixture);
  const marker = join(fixture.workspace, "term-ignoring-child");
  const command = "(trap '' TERM; while :; do printf x >> '" + marker + "'; sleep 0.02; done) & exit 0";
  const result = await callRpc(fixture.client, "ExecuteTool", executeRequest(fixture, { argsJson: JSON.stringify({ command, timeoutMs: 1_000 }) }), fixture.metadata);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "TOOL_TIMEOUT");
  await waitForFile(marker);
  await waitForStableFile(marker);
});

test("cancelling Bash kills the process group and same-key retry does not rerun it", async (t) => {
  const fixture = await startFixture(t);
  await grantShell(fixture);
  const marker = join(fixture.workspace, "cancel-side-effect");
  const command = "printf run >> '" + marker + "'; (while :; do printf x >> '" + marker + "'; sleep 0.02; done) >/dev/null 2>&1 & wait";
  const request = executeRequest(fixture, { argsJson: JSON.stringify({ command, timeoutMs: 10_000 }) });
  const call = fixture.client.ExecuteTool(request, fixture.metadata, { deadline: new Date(Date.now() + 15_000) }, () => {});
  await waitForFile(marker);
  call.cancel();
  await waitForStableFile(marker);
  const first = readFileSync(marker, "utf8");
  const retry = await callRpc(fixture.client, "ExecuteTool", request, fixture.metadata);
  assert.equal(retry.status, "unknown_outcome");
  assert.equal(retry.errorCode, "TOOL_UNKNOWN_OUTCOME");
  await delay(180);
  assert.equal(readFileSync(marker, "utf8"), first);
});
