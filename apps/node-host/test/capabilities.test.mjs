import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { startNodeHostServer } from "../dist/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PROTO_PATH = resolve(REPO_ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");

function clientFor(socketPath) {
  const definition = protoLoader.loadSync(PROTO_PATH, { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true });
  const packageDefinition = grpc.loadPackageDefinition(definition);
  const HostControl = packageDefinition.agent_host.v1.HostControl;
  return new HostControl(`unix://${socketPath}`, grpc.credentials.createInsecure());
}

function metadata(token) {
  const value = new grpc.Metadata();
  value.add("x-pi-host-token", token);
  return value;
}

function rpc(client, method, request, token) {
  return new Promise((resolveCall, rejectCall) => {
    client[method](request, metadata(token), { deadline: new Date(Date.now() + 5000) }, (error, response) => {
      if (error) rejectCall(error);
      else resolveCall(response);
    });
  });
}

test("plugin admission is authorized, revocable, persistent, and project scoped", async () => {
  const root = mkdtempSync(join(tmpdir(), "node-host-capabilities-"));
  chmodSync(root, 0o700);
  const projectA = join(root, "project-a");
  const projectB = join(root, "project-b");
  mkdirSync(projectA, { mode: 0o700 });
  mkdirSync(projectB, { mode: 0o700 });
  const socketPath = join(root, "host.sock");
  const dbPath = join(root, "host.sqlite");
  const token = "a".repeat(64);
  let host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
  let client = clientFor(socketPath);
  try {
    const sessionA = await rpc(client, "CreateSession", { projectRoot: projectA, title: "plugin project A" }, token);
    const sessionB = await rpc(client, "CreateSession", { projectRoot: projectB, title: "plugin project B" }, token);
    const admission = (sessionId, idempotencyKey) => rpc(client, "AdmitPluginTool", {
      sessionId, pluginId: "sample.plugin", toolName: "lookup", argumentsJson: "{}",
      idempotencyKey, toolCallId: idempotencyKey, principal: "electron-main",
    }, token);

    await assert.rejects(admission(sessionA.id, "plugin-denied-a"), (error) => error.code === grpc.status.PERMISSION_DENIED);
    await assert.rejects(admission(sessionB.id, "plugin-denied-b"), (error) => error.code === grpc.status.PERMISSION_DENIED);
    const grantRequest = {
      sessionId: sessionA.id, projectRoot: projectA, capability: "plugin.call",
      capabilityClass: "plugin.call", idempotencyKey: "grant-plugin-call",
    };
    const grant = await rpc(client, "GrantCapability", grantRequest, token);
    assert.equal((await rpc(client, "GrantCapability", grantRequest, token)).id, grant.id);
    await assert.rejects(
      rpc(client, "GrantCapability", { ...grantRequest, projectRoot: projectB, idempotencyKey: "grant-other-project" }, token),
      (error) => error.code === grpc.status.PERMISSION_DENIED,
    );
    await host.stop();
    client.close();

    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    client = clientFor(socketPath);
    const failureDb = new DatabaseSync(dbPath);
    failureDb.exec(`CREATE TRIGGER fail_plugin_admission_cache BEFORE INSERT ON idempotency
      WHEN NEW.idempotency_key = 'plugin-atomic-retry'
      BEGIN SELECT RAISE(ABORT, 'injected idempotency failure'); END;`);
    await assert.rejects(admission(sessionA.id, "plugin-atomic-retry"));
    const eventsAfterFailure = failureDb.prepare(
      "SELECT payload_json FROM events WHERE session_id = ? AND type = 'audit.plugin.call'",
    ).all(sessionA.id).map(row => JSON.parse(row.payload_json));
    assert.equal(eventsAfterFailure.some(event => event.toolCallId === "plugin-atomic-retry"), false);
    failureDb.exec("DROP TRIGGER fail_plugin_admission_cache");
    failureDb.close();

    const atomicAllowed = await admission(sessionA.id, "plugin-atomic-retry");
    assert.equal((await admission(sessionA.id, "plugin-atomic-retry")).admissionId, atomicAllowed.admissionId);
    const atomicDb = new DatabaseSync(dbPath);
    const atomicEvents = atomicDb.prepare(
      "SELECT payload_json FROM events WHERE session_id = ? AND type = 'audit.plugin.call'",
    ).all(sessionA.id).map(row => JSON.parse(row.payload_json));
    assert.equal(atomicEvents.filter(event => event.toolCallId === "plugin-atomic-retry").length, 1);
    atomicDb.close();

    const allowed = await admission(sessionA.id, "plugin-allowed-a");
    assert.equal(allowed.admitted, true);
    assert.equal(allowed.pluginPrincipal, "plugin:sample.plugin");
    assert.equal(allowed.requiredCapability, "plugin.call");
    assert.equal((await admission(sessionA.id, "plugin-allowed-a")).admissionId, allowed.admissionId);
    const malformedDb = new DatabaseSync(dbPath);
    malformedDb.prepare("UPDATE idempotency SET result_json = '{}' WHERE idempotency_key = ?").run("plugin-allowed-a");
    malformedDb.close();
    await assert.rejects(admission(sessionA.id, "plugin-allowed-a"), (error) => error.code === grpc.status.FAILED_PRECONDITION);
    await assert.rejects(admission(sessionB.id, "plugin-still-denied-b"), (error) => error.code === grpc.status.PERMISSION_DENIED);

    const revokeRequest = { sessionId: sessionA.id, projectRoot: realpathSync(projectA), grantId: grant.id };
    const revoked = await rpc(client, "RevokeCapability", revokeRequest, token);
    assert.equal(revoked.revoked, true);
    await assert.rejects(admission(sessionA.id, "plugin-allowed-a"), (error) => error.code === grpc.status.PERMISSION_DENIED);
    await assert.rejects(
      rpc(client, "RevokeCapability", { ...revokeRequest, projectRoot: projectB }, token),
      (error) => error.code === grpc.status.PERMISSION_DENIED,
    );

    await host.stop();
    client.close();
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    client = clientFor(socketPath);
    await assert.rejects(admission(sessionA.id, "plugin-revoked-a"), (error) => error.code === grpc.status.PERMISSION_DENIED);
  } finally {
    client.close();
    await host.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
