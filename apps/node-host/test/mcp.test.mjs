import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { startNodeHostServer } from "../dist/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PROTO_PATH = resolve(REPO_ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");
const NODE_CLI_PATH = resolve(REPO_ROOT, "apps/node-host/dist/cli.js");
const PYTHON_BIN = process.env.LOOM_PYTHON_BIN || resolve(REPO_ROOT, "apps/python-host/.venv/bin/python");
const PYTHON_HOST_DIR = resolve(REPO_ROOT, "apps/python-host");

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

function createRawHostClient(socketPath) {
  const packageDefinition = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const pkg = grpc.loadPackageDefinition(packageDefinition);
  return new pkg.agent_host.v1.HostControl(`unix://${socketPath}`, grpc.credentials.createInsecure());
}

function callRpc(client, method, request, token) {
  const metadata = new grpc.Metadata();
  metadata.add("x-pi-host-token", token);
  return new Promise((resolveCall, rejectCall) => {
    client[method](request, metadata, { deadline: new Date(Date.now() + 8_000) }, (error, response) => {
      if (error) rejectCall(error);
      else resolveCall(response);
    });
  });
}

async function startPythonHost(socketPath, dbPath, authToken) {
  const child = spawn(PYTHON_BIN, ["-m", "pi_host.server", "--socket", socketPath, "--db", dbPath], {
    cwd: PYTHON_HOST_DIR,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exit = new Promise((resolveExit) => child.once("close", resolveExit));
  child.stdin.end(`${authToken}\n`);
  const deadline = Date.now() + 10_000;
  while (!stdout.includes("READY\n")) {
    if (Date.now() >= deadline) {
      child.kill("SIGKILL");
      throw new Error(`Python Host startup timeout: ${stderr}`);
    }
    if (child.exitCode !== null) throw new Error(`Python Host exited early: ${stderr}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  return {
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await exit;
    },
  };
}

function grantMcpCall(dbPath, sessionId, projectRoot) {
  const db = new DatabaseSync(dbPath);
  const id = `grant_${randomBytes(8).toString("hex")}`;
  try {
    db.prepare(
      "INSERT INTO capability_grants(id, session_id, project_root, capability, capability_class, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(id, sessionId, projectRoot, "mcp.call", "mcp.call", Date.now());
  } finally {
    db.close();
  }
  return id;
}

function revokeMcpCall(dbPath, grantId) {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE capability_grants SET revoked = 1 WHERE id = ?").run(grantId);
  } finally {
    db.close();
  }
}

function createSyntheticExtensionPlane(client, token) {
  return {
    setServer: (server) => callRpc(client, "SetMcpServer", { server }, token),
    admit: (request) => callRpc(client, "AdmitMcpTool", request, token),
  };
}

async function runScenario(kind, loopbackUrl) {
  const root = makeTempDir(`nh-mcp-${kind}-`);
  const project = join(root, "project");
  mkdirSync(project, { mode: 0o700 });
  const socketPath = join(root, "host.sock");
  const dbPath = join(root, "host.sqlite");
  const token = randomBytes(32).toString("hex");
  let host;
  let client;
  try {
    host = kind === "python"
      ? await startPythonHost(socketPath, dbPath, token)
      : await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    client = createRawHostClient(socketPath);
    const session = await callRpc(client, "CreateSession", { projectRoot: project, title: "MCP parity" }, token);
    const stdio = await callRpc(client, "SetMcpServer", {
      server: {
        id: "echo-server", label: "Echo", transport: "stdio", command: "node",
        args: ["fixture.js"], env: { FIXTURE: "loopback-only" }, enabled: true,
        scopeJson: "{}", level: "global",
      },
    }, token);
    const http = await callRpc(client, "SetMcpServer", {
      server: {
        id: "http-server", label: "Local HTTP", transport: "http", url: loopbackUrl,
        headers: { "x-fixture": "local" }, enabled: true, scopeJson: "{}", level: "global",
      },
    }, token);
    await callRpc(client, "SetMcpServer", {
      server: { id: "disabled-server", label: "Disabled", transport: "stdio", command: "node", enabled: false },
    }, token);
    const listed = await callRpc(client, "ListMcpServers", { includeDisabled: false }, token);
    const all = await callRpc(client, "ListMcpServers", { includeDisabled: true }, token);
    const fetched = await callRpc(client, "GetMcpServer", { id: "echo-server" }, token);
    const missing = await callRpc(client, "GetMcpServer", { id: "missing" }, token);

    let invalidUrlCode = 0;
    try {
      await callRpc(client, "SetMcpServer", {
        server: { id: "bad-url", label: "Bad URL", transport: "http", url: "http://169.254.169.254/latest/meta-data" },
      }, token);
    } catch (error) {
      invalidUrlCode = error.code;
    }
    let mappedMetadataUrlCode = 0;
    try {
      await callRpc(client, "SetMcpServer", {
        server: { id: "mapped-metadata-url", label: "Mapped metadata URL", transport: "http", url: "http://[::ffff:a9fe:a9fe]/latest/meta-data" },
      }, token);
    } catch (error) {
      mappedMetadataUrlCode = error.code;
    }

    let deniedCode = 0;
    try {
      await callRpc(client, "AdmitMcpTool", { sessionId: session.id, serverId: "echo-server", toolName: "echo" }, token);
    } catch (error) {
      deniedCode = error.code;
    }
    grantMcpCall(dbPath, session.id, project);
    const admitted = await callRpc(client, "AdmitMcpTool", {
      sessionId: session.id, serverId: "echo-server", toolName: "echo",
      argumentsJson: "{\"value\":1}", idempotencyKey: "mcp-admit-key", toolCallId: "call-1",
    }, token);
    const retried = await callRpc(client, "AdmitMcpTool", {
      sessionId: session.id, serverId: "echo-server", toolName: "echo",
      argumentsJson: "{\"value\":1}", idempotencyKey: "mcp-admit-key", toolCallId: "call-1",
    }, token);
    let disabledCode = 0;
    try {
      await callRpc(client, "AdmitMcpTool", { sessionId: session.id, serverId: "disabled-server", toolName: "echo" }, token);
    } catch (error) {
      disabledCode = error.code;
    }
    await callRpc(client, "SetMcpServer", {
      server: {
        id: "ECHO-SERVER", label: "echo", transport: "stdio", command: "node",
        level: "project", projectPath: project,
      },
    }, token);

    const transfer = await callRpc(client, "ExecuteDesktopRpc", {
      method: "mcp.transfer",
      paramsJson: JSON.stringify({ id: "echo-server", from: { level: "global" }, to: { level: "project", projectPath: project } }),
    }, token);
    const transferred = JSON.parse(transfer.resultJson).server;
    const projectList = await callRpc(client, "ListMcpServers", { projectPath: project, includeDisabled: true }, token);
    const deleted = await callRpc(client, "DeleteMcpServer", { id: "http-server" }, token);
    const snapshot = await callRpc(client, "GetSnapshot", { sessionId: session.id }, token);

    const cleanRecord = (record) => ({
      id: record.id, label: record.label, transport: record.transport, command: record.command,
      args: record.args, env: record.env, url: record.url, headers: record.headers,
      timeoutSeconds: record.timeoutSeconds ?? record.timeout_seconds, enabled: record.enabled,
      scopeJson: record.scopeJson ?? record.scope_json, description: record.description,
      level: record.level, projectPath: (record.projectPath ?? record.project_path) ? "<project>" : "",
    });
    return {
      stdio: cleanRecord(stdio.server), http: cleanRecord(http.server),
      enabledIds: listed.servers.map((item) => item.id), allIds: all.servers.map((item) => item.id).sort(),
      fetched: fetched.found && cleanRecord(fetched.server), missing: missing.found,
      invalidUrlCode, mappedMetadataUrlCode, deniedCode, disabledCode, admitted: admitted.admitted,
      admissionPrincipal: admitted.serverPrincipal, admissionIdempotent: admitted.admissionId === retried.admissionId,
      auditTypes: snapshot.events.filter((event) => event.type.startsWith("audit.mcp.")).map((event) => event.type),
      transferred: cleanRecord(transferred), projectIds: projectList.servers.map((item) => item.id), deleted: deleted.ok,
    };
  } finally {
    client?.close();
    await host?.stop?.().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
}

test("Node Host MCP RPCs match Python Host over real gRPC with loopback fixtures", async (t) => {
  const fixture = createServer((_request, response) => { response.end("fixture"); });
  await new Promise((resolveListen) => fixture.listen(0, "127.0.0.1", resolveListen));
  const address = fixture.address();
  assert.ok(address && typeof address === "object");
  const loopbackUrl = `http://127.0.0.1:${address.port}/mcp`;
  t.after(() => new Promise((resolveClose) => fixture.close(resolveClose)));

  const python = await runScenario("python", loopbackUrl);
  const node = await runScenario("node", loopbackUrl);
  assert.deepEqual(node, python);
  assert.equal(node.admitted, true);
  assert.equal(node.admissionIdempotent, true);
  assert.equal(node.transferred.id, "echo-server-2");
  assert.equal(node.transferred.label, "Echo (2)");
  assert.equal(node.transferred.level, "project");
  assert.equal(node.invalidUrlCode, grpc.status.PERMISSION_DENIED);
  assert.equal(node.mappedMetadataUrlCode, grpc.status.PERMISSION_DENIED);
});

test("Node Host MCP RPCs validate project scope and recover admissions without bypassing revoked capability", async () => {
  const root = makeTempDir("nh-mcp-recovery-");
  const project = join(root, "project");
  mkdirSync(project, { mode: 0o700 });
  const socketPath = join(root, "host.sock");
  const dbPath = join(root, "host.sqlite");
  const token = randomBytes(32).toString("hex");
  let host;
  let client;
  try {
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    client = createRawHostClient(socketPath);
    const extensionPlane = createSyntheticExtensionPlane(client, token);
    const session = await callRpc(client, "CreateSession", { projectRoot: project, title: "MCP recovery" }, token);

    await assert.rejects(
      extensionPlane.setServer({
        id: "missing-project", label: "Missing project", transport: "stdio", command: "node",
        level: "project", projectPath: "",
      }),
      (error) => error.code === grpc.status.INVALID_ARGUMENT,
    );
    const missingProjectRecord = await callRpc(client, "GetMcpServer", { id: "missing-project" }, token);
    assert.equal(missingProjectRecord.found, false);

    await extensionPlane.setServer({
      id: "fixture-server", label: "Fixture Server", transport: "stdio", command: "fixture-mcp",
      enabled: true, scopeJson: "{}",
    });
    const grantId = grantMcpCall(dbPath, session.id, project);
    const admissionRequest = {
      sessionId: session.id, serverId: "fixture-server", toolName: "lookup",
      argumentsJson: "{\"query\":\"synthetic\"}", idempotencyKey: "fixture-admission", toolCallId: "fixture-call",
    };
    const admitted = await extensionPlane.admit(admissionRequest);
    assert.equal(admitted.admitted, true);

    client.close();
    client = undefined;
    await host.stop();
    host = undefined;
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    client = createRawHostClient(socketPath);
    const recovered = await createSyntheticExtensionPlane(client, token).admit(admissionRequest);
    assert.equal(recovered.admitted, true);
    assert.equal(recovered.admissionId, admitted.admissionId);

    const corruptRequest = { ...admissionRequest, idempotencyKey: "corrupt-admission", toolCallId: "corrupt-call" };
    await createSyntheticExtensionPlane(client, token).admit(corruptRequest);
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE idempotency SET result_json = '{}' WHERE session_id = '' AND idempotency_key = ?").run(corruptRequest.idempotencyKey);
    db.close();
    await assert.rejects(
      createSyntheticExtensionPlane(client, token).admit(corruptRequest),
      (error) => error.code === grpc.status.FAILED_PRECONDITION,
    );

    revokeMcpCall(dbPath, grantId);
    await assert.rejects(
      createSyntheticExtensionPlane(client, token).admit(admissionRequest),
      (error) => error.code === grpc.status.PERMISSION_DENIED,
    );
  } finally {
    client?.close();
    await host?.stop?.().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});
