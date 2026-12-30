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

test("Bash defaults to non-login bash -c and supports explicit loginShell opt-in", async (t) => {
  if (process.platform === "win32") return;
  const fixture = await startFixture(t);
  await grantShell(fixture);

  const nonLogin = await callRpc(fixture.client, "ExecuteTool", executeRequest(fixture, {
    toolCallId: "non-login-call",
    idempotencyKey: "non-login-key",
    argsJson: JSON.stringify({ command: "if shopt -q login_shell; then printf login; else printf nonlogin; fi", timeoutMs: 5_000 }),
  }), fixture.metadata);
  assert.equal(nonLogin.status, "succeeded");
  assert.equal(nonLogin.content.map((c) => c.text).join(""), "nonlogin");

  const optInLogin = await callRpc(fixture.client, "ExecuteTool", executeRequest(fixture, {
    toolCallId: "login-opt-in-call",
    idempotencyKey: "login-opt-in-key",
    argsJson: JSON.stringify({ command: "if shopt -q login_shell; then printf login; else printf nonlogin; fi", timeoutMs: 5_000, loginShell: true }),
  }), fixture.metadata);
  assert.equal(optInLogin.status, "succeeded");
  assert.equal(optInLogin.content.map((c) => c.text).join(""), "login");
});

test("Bash spills large output to a Host-managed Artifact, keeps idempotency compact, replays identically, and rejects conflicts", async (t) => {
  const fixture = await startFixture(t);
  await grantShell(fixture);
  const { DatabaseSync } = await import("node:sqlite");
  const { createHash } = await import("node:crypto");

  const largePayloadLen = 40 * 1024;
  const request = executeRequest(fixture, {
    toolCallId: "large-shell-call",
    idempotencyKey: "large-shell-key",
    argsJson: JSON.stringify({ command: `printf '%0${largePayloadLen}d' 0; printf 'err-tail' >&2`, timeoutMs: 5_000 }),
  });

  const first = await callRpc(fixture.client, "ExecuteTool", request, fixture.metadata);
  assert.equal(first.status, "succeeded");
  assert.equal(first.truncated, false);
  assert.ok(first.artifact && first.artifact.id, "expected Artifact reference on large shell output");
  assert.equal(first.artifact.sessionId, fixture.session.id);
  assert.ok(first.artifact.size > largePayloadLen);
  assert.match(first.artifact.sha256, /^[0-9a-f]{64}$/);
  assert.equal(first.content.filter((c) => c.kind === "stdout").map((c) => c.text).join("").length, largePayloadLen);
  assert.ok(first.content.some((c) => c.kind === "stderr" && c.text === "err-tail"));

  // Check idempotency row is compact (does not embed the 40 KiB raw output)
  const db = new DatabaseSync(fixture.host.dbPath);
  const idemRow = db
    .prepare("SELECT result_json FROM idempotency WHERE session_id = ? AND idempotency_key = ?")
    .get(fixture.session.id, "large-shell-key");
  const artifactRow = db
    .prepare("SELECT id, session_id, size, sha256, media_type FROM artifacts WHERE id = ?")
    .get(first.artifact.id);
  db.close();

  assert.ok(idemRow && typeof idemRow.result_json === "string");
  assert.ok(
    Buffer.byteLength(idemRow.result_json, "utf8") < 12 * 1024,
    `expected compact idempotency.result_json, got ${Buffer.byteLength(idemRow.result_json, "utf8")} bytes`,
  );
  const stored = JSON.parse(idemRow.result_json);
  assert.equal(stored.outputSpilled, true);
  assert.equal(stored.artifact.id, first.artifact.id);
  assert.equal(stored.artifact.sha256, first.artifact.sha256);
  assert.equal(stored.artifact.size, first.artifact.size);
  assert.equal(stored.resultHash, first.resultHash);
  assert.ok(artifactRow && artifactRow.id === first.artifact.id);

  // Verify ReadArtifact returns bytes matching SHA-256 and size
  const chunk = await callRpc(fixture.client, "ReadArtifact", {
    sessionId: fixture.session.id,
    artifactId: first.artifact.id,
    offset: 0,
    length: 65_536,
  }, fixture.metadata);
  assert.equal(chunk.eof, true);
  assert.equal(chunk.data.length, first.artifact.size);
  assert.equal(createHash("sha256").update(chunk.data).digest("hex"), first.artifact.sha256);

  // Identical idempotent replay returns full compatible result and same Artifact ref
  const replay = await callRpc(fixture.client, "ExecuteTool", request, fixture.metadata);
  assert.deepEqual(replay, first);

  // Conflicting payload under the same idempotency key is rejected per ADR 0343
  await assert.rejects(
    callRpc(fixture.client, "ExecuteTool", executeRequest(fixture, {
      toolCallId: "large-shell-call",
      idempotencyKey: "large-shell-key",
      argsJson: JSON.stringify({ command: "printf different", timeoutMs: 5_000 }),
    }), fixture.metadata),
    (error) => error.code === grpc.status.ALREADY_EXISTS && /IDEMPOTENCY_CONFLICT/.test(error.details),
  );
});

test("Bash keeps small outputs inline without creating an Artifact", async (t) => {
  const fixture = await startFixture(t);
  await grantShell(fixture);
  const result = await callRpc(fixture.client, "ExecuteTool", executeRequest(fixture, {
    toolCallId: "small-shell-call",
    idempotencyKey: "small-shell-key",
    argsJson: JSON.stringify({ command: "printf small-ok", timeoutMs: 5_000 }),
  }), fixture.metadata);
  assert.equal(result.status, "succeeded");
  assert.equal(result.artifact, null);
  assert.equal(result.content.map((c) => c.text).join(""), "small-ok");
});

test("Bash distills high-noise CLI output, preserves raw Artifact for lossless ReadArtifact, replays identically, and respects rawOutput opt-out", async (t) => {
  if (process.platform === "win32") return;
  const fixture = await startFixture(t);
  await grantShell(fixture);
  const { createHash } = await import("node:crypto");

  // Create 120 files so `ls -la` exceeds 2 KB and compresses significantly
  const setupCmd = "i=0; while [ $i -lt 120 ]; do : > file_$(printf '%03d' $i).ts; i=$((i+1)); done";
  const setup = await callRpc(fixture.client, "ExecuteTool", executeRequest(fixture, {
    toolCallId: "distill-setup-call",
    idempotencyKey: "distill-setup-key",
    argsJson: JSON.stringify({ command: setupCmd, timeoutMs: 10_000 }),
  }), fixture.metadata);
  assert.equal(setup.status, "succeeded");

  const lsRequest = executeRequest(fixture, {
    toolCallId: "distill-ls-call",
    idempotencyKey: "distill-ls-key",
    argsJson: JSON.stringify({ command: "ls -la", timeoutMs: 5_000 }),
  });
  const first = await callRpc(fixture.client, "ExecuteTool", lsRequest, fixture.metadata);
  assert.equal(first.status, "succeeded");
  assert.ok(first.artifact && first.artifact.id, "expected Host-managed raw Artifact for distilled output");
  const text = first.content.map((c) => c.text).join("");
  assert.match(text, /\[distilled: directory-listing \|/);
  assert.ok(text.includes(first.artifact.id));
  assert.ok(text.includes("ReadArtifact"));
  assert.ok(text.includes("file_000.ts"));
  assert.ok(text.includes("file_119.ts"));

  // Losslessly recover full raw ls -la output from ReadArtifact
  const rawChunk = await callRpc(fixture.client, "ReadArtifact", {
    sessionId: fixture.session.id,
    artifactId: first.artifact.id,
    offset: 0,
    length: 65_536,
  }, fixture.metadata);
  assert.equal(rawChunk.eof, true);
  assert.equal(createHash("sha256").update(rawChunk.data).digest("hex"), first.artifact.sha256);
  const parsed = JSON.parse(rawChunk.data.toString("utf8"));
  const rawText = parsed.content.map((c) => c.text).join("");
  assert.ok(rawText.length > text.length, "raw Artifact must be larger than distilled output");
  assert.ok(rawText.includes("total "), "raw Artifact must contain unmodified ls -la output");

  // Idempotent replay returns identical distilled result & artifact handle
  const replay = await callRpc(fixture.client, "ExecuteTool", lsRequest, fixture.metadata);
  assert.deepEqual(replay, first);

  // Explicit rawOutput: true skips distillation
  const rawOptOut = await callRpc(fixture.client, "ExecuteTool", executeRequest(fixture, {
    toolCallId: "distill-optout-call",
    idempotencyKey: "distill-optout-key",
    argsJson: JSON.stringify({ command: "ls -la", timeoutMs: 5_000, rawOutput: true }),
  }), fixture.metadata);
  assert.equal(rawOptOut.status, "succeeded");
  const optOutText = rawOptOut.content.map((c) => c.text).join("");
  assert.ok(!optOutText.includes("[distilled:"));
  assert.ok(optOutText.includes("total "));
});
