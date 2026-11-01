import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire, register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PythonHostClient } = await import("../electron/main/python-host-client.ts");
const require = createRequire(new URL("../package.json", import.meta.url));
const grpc = require("@grpc/grpc-js");
const loader = require("@grpc/proto-loader");

test("PythonHostClient grantCapability with shell sends workspace.shell capabilityClass", async () => {
  const directory = await mkdtemp(join(tmpdir(), "shell-wire-"));
  const protoPath = fileURLToPath(new URL("../../../packages/host-protocol/proto/agent_host/v1/host.proto", import.meta.url));
  const definition = loader.loadSync(protoPath, { longs: Number, defaults: true });
  const proto = grpc.loadPackageDefinition(definition).agent_host.v1;
  const server = new grpc.Server();
  let receivedGrant = null;
  server.addService(proto.HostControl.service, {
    grantCapability(call, callback) {
      receivedGrant = call.request;
      callback(null, {
        id: "grant-shell",
        sessionId: call.request.sessionId,
        projectRoot: call.request.projectRoot,
        capability: call.request.capability,
        capabilityClass: call.request.capabilityClass,
        revoked: false,
        createdAtMs: Date.now(),
      });
    },
  });
  const socketPath = join(directory, "wire.sock");
  await new Promise((done, reject) => server.bindAsync(`unix://${socketPath}`, grpc.ServerCredentials.createInsecure(),
    (error) => error ? reject(error) : done()));
  const client = new PythonHostClient({ socketPath, authToken: randomBytes(32).toString("hex"), protoPath });
  try {
    await client.connect();
    const grant = await client.grantCapability("s1", "/project", "idem-1", "shell");
    assert.equal(receivedGrant.capability, "shell");
    assert.equal(receivedGrant.capabilityClass, "workspace.shell");
    assert.equal(grant.id, "grant-shell");
  } finally {
    client.close();
    server.forceShutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("PythonHostClient executeBash sends Bash tool request with agent-runtime principal", async () => {
  const directory = await mkdtemp(join(tmpdir(), "shell-wire-"));
  const protoPath = fileURLToPath(new URL("../../../packages/host-protocol/proto/agent_host/v1/host.proto", import.meta.url));
  const definition = loader.loadSync(protoPath, { longs: Number, defaults: true });
  const proto = grpc.loadPackageDefinition(definition).agent_host.v1;
  const server = new grpc.Server();
  let receivedExec = null;
  server.addService(proto.HostControl.service, {
    executeTool(call, callback) {
      receivedExec = call.request;
      callback(null, {
        status: "succeeded",
        content: [
          { kind: "text", text: "stdout text", json: "" },
          { kind: "json", text: "", json: JSON.stringify({ exitCode: 0, stdout: "stdout text", stderr: "", commandShellId: "bash" }) },
        ],
        truncated: false,
        eventRevision: 1,
        resultHash: "hash-shell",
        errorCode: "",
      });
    },
  });
  const socketPath = join(directory, "wire.sock");
  await new Promise((done, reject) => server.bindAsync(`unix://${socketPath}`, grpc.ServerCredentials.createInsecure(),
    (error) => error ? reject(error) : done()));
  const client = new PythonHostClient({ socketPath, authToken: randomBytes(32).toString("hex"), protoPath });
  const lease = {
    turnId: "turn-1",
    taskId: "",
    runtimeGeneration: 1,
    owner: "electron-main",
    leaseToken: "tok-1",
  };
  try {
    await client.connect();
    const result = await client.executeBash("s1", "call-1", { command: "echo ok", timeoutMs: 5000 }, "idem-bash", lease);
    assert.equal(receivedExec.sessionId, "s1");
    assert.equal(receivedExec.toolCallId, "call-1");
    assert.equal(receivedExec.toolName, "Bash");
    assert.equal(receivedExec.idempotencyKey, "idem-bash");
    assert.equal(receivedExec.turnId, "turn-1");
    assert.equal(receivedExec.principal, "agent-runtime");
    const parsedArgs = JSON.parse(receivedExec.argsJson);
    assert.equal(parsedArgs.command, "echo ok");
    assert.equal(parsedArgs.timeoutMs, 5000);
    assert.equal(result.status, "succeeded");
    assert.equal(result.resultHash, "hash-shell");
  } finally {
    client.close();
    server.forceShutdown();
    await rm(directory, { recursive: true, force: true });
  }
});
