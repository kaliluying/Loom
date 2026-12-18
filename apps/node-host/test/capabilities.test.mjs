import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, realpathSync, resolve } from "node:path";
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

test("capability grants persist across restart and stay project scoped", async () => {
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
    const session = await rpc(client, "CreateSession", { projectRoot: projectA, title: "capability fixture" }, token);
    const request = { sessionId: session.id, projectRoot: projectA, capability: "plugin.call", capabilityClass: "plugin.call", idempotencyKey: "grant-plugin-call" };
    const grant = await rpc(client, "GrantCapability", request, token);
    const retry = await rpc(client, "GrantCapability", request, token);
    assert.equal(retry.id, grant.id);
    assert.equal(retry.projectRoot, projectA);
    await assert.rejects(
      rpc(client, "GrantCapability", { ...request, projectRoot: projectB, idempotencyKey: "grant-other-project" }, token),
      (error) => error.code === grpc.status.PERMISSION_DENIED,
    );
    await host.stop();
    client.close();
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    client = clientFor(socketPath);
    const restored = await rpc(client, "GrantCapability", request, token);
    assert.equal(restored.id, grant.id);
    const revoked = await rpc(client, "RevokeCapability", { sessionId: session.id, projectRoot: projectA, grantId: grant.id }, token);
    assert.equal(revoked.revoked, true);
    await assert.rejects(
      rpc(client, "RevokeCapability", { sessionId: session.id, projectRoot: projectB, grantId: grant.id }, token),
      (error) => error.code === grpc.status.PERMISSION_DENIED,
    );
  } finally {
    client.close();
    await host.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
