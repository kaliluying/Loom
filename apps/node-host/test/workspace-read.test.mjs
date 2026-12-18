import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { startNodeHostServer } from "../dist/index.js";

const repoRoot = resolve(import.meta.dirname, "../../..");
const protoPath = resolve(repoRoot, "packages/host-protocol/proto/agent_host/v1/host.proto");
const code = (expected) => (error) => !!error && error.code === expected;

function clientFor(socketPath) {
  const definition = protoLoader.loadSync(protoPath, { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true });
  const packageDefinition = grpc.loadPackageDefinition(definition);
  return new packageDefinition.agent_host.v1.HostControl("unix://" + socketPath, grpc.credentials.createInsecure());
}

function metadata(token) {
  const value = new grpc.Metadata();
  value.set("x-pi-host-token", token);
  return value;
}

function rpc(client, method, request, token) {
  return new Promise((resolveRpc, rejectRpc) => {
    client[method](request, metadata(token), { deadline: new Date(Date.now() + 8_000) }, (error, response) => {
      if (error) rejectRpc(error);
      else resolveRpc(response);
    });
  });
}

function readRequest(sessionId, toolCallId, path, key, maxBytes) {
  return {
    sessionId,
    toolCallId,
    toolName: "Read",
    argsJson: JSON.stringify({ path, ...(maxBytes === undefined ? {} : { maxBytes }) }),
    idempotencyKey: key,
  };
}

test("Node Host Read grants, revocation, recovery, leases, artifacts, and redacted audit use one RPC path", async () => {
  const root = await mkdtemp(join(tmpdir(), "node-read-contract-"));
  const project = join(root, "project");
  const outside = join(root, "outside");
  const dbPath = join(root, "host.sqlite");
  const socketPath = join(root, "host.sock");
  const token = randomBytes(32).toString("hex");
  await mkdir(project, { mode: 0o700 });
  await mkdir(outside, { mode: 0o700 });
  await writeFile(join(project, "README.md"), "read contract fixture\n");
  await writeFile(join(outside, "secret.txt"), "outside secret\n");
  await writeFile(join(project, "BINARY.bin"), Buffer.from([0, 255, 23, 0, 128]));
  const large = Buffer.from("large read fixture\n".repeat(40_000));
  await writeFile(join(project, "LARGE.txt"), large);
  await symlink(join(outside, "secret.txt"), join(project, "escape.txt"));

  let host;
  let client;
  try {
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath });
    client = clientFor(socketPath);
    const handshake = await rpc(client, "Handshake", { protocolVersion: 1, principal: "electron-main" }, token);
    assert.ok(handshake.capabilities.includes("workspace.read"));
    const session = await rpc(client, "CreateSession", { projectRoot: project, title: "Read owner", idempotencyKey: "session-key" }, token);
    const foreign = await rpc(client, "CreateSession", { projectRoot: project, title: "Foreign", idempotencyKey: "foreign-key" }, token);

    await assert.rejects(rpc(client, "ExecuteTool", readRequest(session.id, "denied", "README.md", "denied"), token), code(7));
    const grant = await rpc(client, "GrantCapability", {
      sessionId: session.id, projectRoot: project, capability: "read", capabilityClass: "workspace.read", idempotencyKey: "grant-key",
    }, token);
    assert.equal(grant.revoked, false);
    assert.deepEqual(await rpc(client, "GrantCapability", {
      sessionId: session.id, projectRoot: project, capability: "read", capabilityClass: "workspace.read", idempotencyKey: "grant-key",
    }, token), grant);
    for (const [capability, capabilityClass] of [["network.outbound", "network.outbound"], ["browser.control", "browser.control"], ["mcp.call", "mcp.call"], ["plugin.call", "plugin.call"]]) {
      const authorized = await rpc(client, "GrantCapability", { sessionId: session.id, projectRoot: project, capability, capabilityClass, idempotencyKey: `grant-${capability}` }, token);
      assert.equal(authorized.capability, capability);
    }
    const shellGrant = await rpc(client, "GrantCapability", { sessionId: session.id, projectRoot: project, capability: "shell", capabilityClass: "workspace.shell", idempotencyKey: "grant-shell-audit" }, token);
    await rpc(client, "RevokeCapability", { sessionId: session.id, projectRoot: project, grantId: shellGrant.id }, token);
    const grantAudit = new DatabaseSync(dbPath);
    try {
      const revoked = grantAudit.prepare("SELECT payload_json FROM events WHERE session_id = ? AND type = 'capability.revoked'").get(session.id);
      assert.deepEqual(JSON.parse(revoked.payload_json).capability, "shell");
      assert.deepEqual(JSON.parse(revoked.payload_json).capabilityClass, "workspace.shell");
    } finally { grantAudit.close(); }

    await assert.rejects(rpc(client, "ExecuteTool", {
      ...readRequest(session.id, "unbound-task", "README.md", "unbound-task-key"),
      taskId: "task-without-turn", runtimeGeneration: 1, owner: "runtime", leaseToken: "missing-turn-token",
    }, token), code(9));
    const unboundTaskDb = new DatabaseSync(dbPath);
    assert.equal(unboundTaskDb.prepare(
      "SELECT COUNT(*) AS count FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
    ).get(session.id, "unbound-task-key").count, 0);
    unboundTaskDb.close();

    await link(dbPath, join(project, "linked-host-database.sqlite"));
    await assert.rejects(rpc(client, "ExecuteTool", readRequest(session.id, "hardlink", "linked-host-database.sqlite", "hardlink-key"), token), code(7));
    await assert.rejects(rpc(client, "ExecuteTool", readRequest(session.id, "escape", "escape.txt", "escape"), token), code(7));
    const inlineRequest = readRequest(session.id, "inline-call", "README.md", "inline-key");
    const inline = await rpc(client, "ExecuteTool", inlineRequest, token);
    assert.equal(inline.status, "succeeded");
    assert.equal(inline.content[0].text, "read contract fixture\n");
    assert.equal(inline.resultHash, createHash("sha256").update("read contract fixture\n").digest("hex"));
    assert.deepEqual(await rpc(client, "ExecuteTool", inlineRequest, token), inline);

    const largeRequest = readRequest(session.id, "large-call", "LARGE.txt", "large-key");
    const largeResult = await rpc(client, "ExecuteTool", largeRequest, token);
    assert.equal(largeResult.artifact.sessionId, session.id);
    assert.equal(largeResult.artifact.size, large.length);
    assert.equal(largeResult.artifact.sha256, createHash("sha256").update(large).digest("hex"));
    assert.ok(largeResult.content[0].text.includes("immutable Artifact"));
    const range = await rpc(client, "ReadArtifact", { sessionId: session.id, artifactId: largeResult.artifact.id, offset: 17, length: 113 }, token);
    assert.deepEqual(Buffer.from(range.data), large.subarray(17, 130));
    assert.equal(range.eof, false);
    await assert.rejects(rpc(client, "ReadArtifact", { sessionId: session.id, artifactId: largeResult.artifact.id, offset: 0, length: 65_537 }, token), code(3));
    await assert.rejects(rpc(client, "ReadArtifact", { sessionId: foreign.id, artifactId: largeResult.artifact.id, offset: 0, length: 1 }, token), code(7));

    const binary = await rpc(client, "ExecuteTool", readRequest(session.id, "binary-call", "BINARY.bin", "binary-key"), token);
    assert.equal(binary.artifact.mediaType, "application/octet-stream");
    const binaryRange = await rpc(client, "ReadArtifact", { sessionId: session.id, artifactId: binary.artifact.id, offset: 0, length: 5 }, token);
    assert.deepEqual(Buffer.from(binaryRange.data), Buffer.from([0, 255, 23, 0, 128]));

    const database = new DatabaseSync(dbPath);
    try {
      const artifactPath = join(root, "host.sqlite.artifacts", largeResult.artifact.id);
      await chmod(artifactPath, 0o600);
      await writeFile(artifactPath, Buffer.alloc(large.length, 7));
      await assert.rejects(rpc(client, "ReadArtifact", { sessionId: session.id, artifactId: largeResult.artifact.id, offset: 0, length: 1 }, token), code(3));
      await writeFile(artifactPath, Buffer.alloc(1_048_577));
      await assert.rejects(rpc(client, "ReadArtifact", { sessionId: session.id, artifactId: largeResult.artifact.id, offset: 0, length: 1 }, token), code(3));
      await writeFile(artifactPath, large);
      await chmod(artifactPath, 0o400);

      const turn = await rpc(client, "BeginTurn", { sessionId: session.id, runtimeGeneration: 1, owner: "runtime", idempotencyKey: "turn-key" }, token);
      database.prepare("UPDATE turns SET lease_expires_at_ms = 1 WHERE id = ?").run(turn.turnId);
      await assert.rejects(rpc(client, "ExecuteTool", {
        ...readRequest(session.id, "stale", "README.md", "stale-key"), turnId: turn.turnId, runtimeGeneration: turn.runtimeGeneration,
        owner: turn.owner, leaseToken: turn.leaseToken, principal: "agent-runtime",
      }, token), code(9));

      const renewableTurn = await rpc(client, "BeginTurn", { sessionId: session.id, runtimeGeneration: 1, owner: "runtime", idempotencyKey: "read-renew-turn" }, token);
      const leasedRead = { ...readRequest(session.id, "leased-call", "README.md", "leased-read-key"), turnId: renewableTurn.turnId,
        runtimeGeneration: renewableTurn.runtimeGeneration, owner: renewableTurn.owner, leaseToken: renewableTurn.leaseToken, principal: "agent-runtime" };
      const leasedResult = await rpc(client, "ExecuteTool", leasedRead, token);
      const renewedTurn = await rpc(client, "RenewTurnLease", { turnId: renewableTurn.turnId, sessionId: session.id,
        runtimeGeneration: renewableTurn.runtimeGeneration, owner: renewableTurn.owner, leaseToken: renewableTurn.leaseToken }, token);
      assert.deepEqual(await rpc(client, "ExecuteTool", { ...leasedRead, leaseToken: renewedTurn.leaseToken }, token), leasedResult);
      await assert.rejects(rpc(client, "ExecuteTool", leasedRead, token), code(9));

      const pendingTurn = renewableTurn;
      const pendingRead = { ...readRequest(session.id, "pending-lease-call", "LARGE.txt", "pending-lease-key"), turnId: pendingTurn.turnId,
        runtimeGeneration: pendingTurn.runtimeGeneration, owner: pendingTurn.owner, leaseToken: renewedTurn.leaseToken, principal: "agent-runtime" };
      const artifactNamesBeforePendingRead = await import("node:fs/promises").then(({ readdir }) => readdir(join(root, "host.sqlite.artifacts")));
      const pendingReadResult = rpc(client, "ExecuteTool", pendingRead, token);
      await new Promise((resolveImmediate) => setImmediate(resolveImmediate));
      const pendingRenewedTurn = await rpc(client, "RenewTurnLease", { turnId: pendingTurn.turnId, sessionId: session.id, runtimeGeneration: pendingTurn.runtimeGeneration,
        owner: pendingTurn.owner, leaseToken: renewedTurn.leaseToken }, token);
      await assert.rejects(pendingReadResult, code(9));
      assert.equal(database.prepare("SELECT COUNT(*) AS count FROM artifacts WHERE session_id = ? AND tool_call_id = ?").get(session.id, "pending-lease-call").count, 0);
      assert.equal(database.prepare("SELECT COUNT(*) AS count FROM idempotency WHERE session_id = ? AND idempotency_key = ?").get(session.id, "pending-lease-key").count, 0);
      const artifactNames = await import("node:fs/promises").then(({ readdir }) => readdir(join(root, "host.sqlite.artifacts")));
      assert.deepEqual(artifactNames, artifactNamesBeforePendingRead);
      const pendingSuccesses = database.prepare("SELECT payload_json FROM events WHERE session_id = ? AND type = 'tool.succeeded'").all(session.id)
        .map((event) => JSON.parse(event.payload_json)).filter((event) => event.toolCallId === "pending-lease-call");
      assert.equal(pendingSuccesses.length, 0);

      await rpc(client, "RevokeCapability", { sessionId: session.id, projectRoot: project, grantId: grant.id }, token);
      const repeatedRevoke = await rpc(client, "RevokeCapability", { sessionId: session.id, projectRoot: project, grantId: grant.id }, token);
      assert.equal(repeatedRevoke.revoked, true);
      await assert.rejects(rpc(client, "ExecuteTool", readRequest(session.id, "later", "README.md", "later"), token), code(7));
      assert.deepEqual(await rpc(client, "ExecuteTool", inlineRequest, token), inline);
      assert.deepEqual(await rpc(client, "ExecuteTool", { ...leasedRead, leaseToken: pendingRenewedTurn.leaseToken }, token), leasedResult);
      await assert.rejects(rpc(client, "ExecuteTool", readRequest(session.id, "conflict", "LARGE.txt", "inline-key"), token), code(6));

      const events = database.prepare("SELECT type, payload_json FROM events WHERE session_id = ? ORDER BY revision").all(session.id);
      const auditEvents = events.filter((event) => event.type === "audit.read").map((event) => JSON.parse(event.payload_json));
      assert.ok(auditEvents.length >= 3);
      assert.ok(auditEvents.some((event) => event.toolCallId === "unbound-task" && event.principal === "agent-runtime" && event.decision === "denied"));
      assert.ok(auditEvents.every((event) => !JSON.stringify(event).includes("read contract fixture")));
      assert.ok(auditEvents.every((event) => !JSON.stringify(event).includes("README.md")));
      assert.ok(auditEvents.every((event) => typeof event.pathHash === "undefined" || /^[0-9a-f]{64}$/.test(event.pathHash)));

      const direct = await rpc(client, "RecordArtifact", { sessionId: session.id, toolCallId: "recorded", data: Buffer.from("recorded artifact"), mediaType: "text/plain" }, token);
      assert.equal(direct.size, 17);
      const directRange = await rpc(client, "ReadArtifact", { sessionId: session.id, artifactId: direct.id, offset: 0, length: 17 }, token);
      assert.equal(Buffer.from(directRange.data).toString(), "recorded artifact");
    } finally {
      database.close();
    }

    await host.stop();
    client.close();
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath });
    client = clientFor(socketPath);
    assert.deepEqual(await rpc(client, "ExecuteTool", inlineRequest, token), inline);
    const recovered = await rpc(client, "ReadArtifact", { sessionId: session.id, artifactId: largeResult.artifact.id, offset: large.length - 23, length: 100 }, token);
    assert.deepEqual(Buffer.from(recovered.data), large.subarray(-23));
    assert.equal(recovered.eof, true);
  } finally {
    client?.close();
    await host?.stop().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test("cancelled artifact publication leaves no partial files", async () => {
  const root = await mkdtemp(join(tmpdir(), "node-read-cancel-"));
  const dbPath = join(root, "host.sqlite");
  const { NodeHostStore, publishArtifact } = await import("../dist/index.js");
  const store = new NodeHostStore(dbPath);
  try {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(publishArtifact(store, "sess_missing", "call", Buffer.alloc(100), "", controller.signal), code(1));
    const { readdir } = await import("node:fs/promises");
    const names = await readdir(join(root, "host.sqlite.artifacts"));
    assert.equal(names.filter((name) => name.startsWith(".partial-")).length, 0);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
