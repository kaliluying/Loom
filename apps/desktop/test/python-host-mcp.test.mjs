import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PythonHostClient } = await import("../electron/main/python-host-client.ts");

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const pythonBin = join(repoRoot, "apps/python-host/.venv/bin/python");
const protoPath = join(repoRoot, "packages/host-protocol/proto/agent_host/v1/host.proto");
const pythonCwd = join(repoRoot, "apps/python-host");

async function startHost(root) {
  const authToken = randomBytes(32).toString("hex");
  const socketPath = join(root, "host.sock");
  const dbPath = join(root, "host.sqlite");
  const child = spawn(
    pythonBin,
    ["-m", "pi_host.server", "--socket", socketPath, "--db", dbPath],
    {
      cwd: pythonCwd,
      stdio: ["pipe", "ignore", "pipe"],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "en_US.UTF-8" },
    },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8_000); });
  child.stdin.on("error", (error) => {
    if (error.code !== "EPIPE") stderr += error.message;
  });
  const closed = new Promise((resolveExit) => {
    child.once("error", (error) => resolveExit({ code: null, error }));
    child.once("close", (code) => resolveExit({ code }));
  });
  child.stdin.end(`${authToken}\n`);
  const client = new PythonHostClient({ socketPath, authToken, protoPath });
  const stop = async () => {
    client.close();
    const force = setTimeout(() => child.kill("SIGKILL"), 3_000);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await closed;
    clearTimeout(force);
  };
  for (let i = 0; i < 40; i += 1) {
    try {
      await client.health();
      return { client, stop, root, child, authToken };
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  await stop();
  throw new Error(`Python Host did not become healthy: ${stderr}`);
}

test("Python Host MCP server management, tool admission, and capability ceilings", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-test-"));
  const host = await startHost(root);
  const { client } = host;

  try {
    const { mkdir } = await import("node:fs/promises");
    const projectRoot = join(root, "workspace");
    await mkdir(projectRoot, { recursive: true });
    const session = await client.createSession(projectRoot, "MCP Test Session");
    const sessionId = session.id;

    // 1. Initial server list is empty
    const initial = await client.listMcpServers();
    assert.deepEqual(initial.servers, []);

    // 2. Set stdio MCP server
    const setStdio = await client.setMcpServer({
      id: "srv-stdio",
      label: "Stdio MCP Server",
      transport: "stdio",
      command: "node",
      args: ["fixture-server.js"],
      description: "Test stdio MCP server",
      enabled: true,
    });
    assert.equal(setStdio.found, true);
    assert.equal(setStdio.server?.id, "srv-stdio");
    assert.equal(setStdio.server?.command, "node");

    // 3. Set http MCP server
    const setHttp = await client.setMcpServer({
      id: "srv-http",
      label: "HTTP MCP Server",
      transport: "http",
      url: "http://127.0.0.1:9090/mcp",
      description: "Test http MCP server",
      enabled: true,
    });
    assert.equal(setHttp.found, true);
    assert.equal(setHttp.server?.id, "srv-http");
    assert.equal(setHttp.server?.url, "http://127.0.0.1:9090/mcp");

    // 4. Retrieve by id
    const fetched = await client.getMcpServer("srv-stdio");
    assert.equal(fetched.found, true);
    assert.equal(fetched.server?.label, "Stdio MCP Server");

    // 5. Validation failures
    // stdio without command
    await assert.rejects(
      client.setMcpServer({ id: "invalid-stdio", label: "Invalid", transport: "stdio" }),
      (err) => err.code === 3 && err.details.includes("command"),
    );

    // http without url
    await assert.rejects(
      client.setMcpServer({ id: "invalid-http", label: "Invalid", transport: "http" }),
      (err) => err.code === 3 && err.details.includes("url"),
    );

    // http with user credentials in URL
    await assert.rejects(
      client.setMcpServer({ id: "invalid-cred", label: "Invalid", transport: "http", url: "http://user:pass@127.0.0.1/mcp" }),
      (err) => err.code === 3 && err.details.includes("credentials in URL"),
    );

    // http with cloud metadata address
    await assert.rejects(
      client.setMcpServer({ id: "invalid-cloud", label: "Invalid", transport: "http", url: "http://169.254.169.254/latest/meta-data" }),
      (err) => err.code === 7 && err.details.includes("cloud metadata"),
    );

    // 6. Tool admission denied without capability
    await assert.rejects(
      client.admitMcpTool({
        sessionId,
        serverId: "srv-stdio",
        toolName: "echo",
        argumentsJson: JSON.stringify({ message: "hello" }),
      }),
      (err) => err.code === 7 && err.details.includes("mcp.call"),
      "Admit without mcp.call capability must fail",
    );

    // 7. Grant capability and admit tool
    await client.grantCapability(sessionId, projectRoot, "grant-mcp", "mcp.call");
    const admitted = await client.admitMcpTool({
      sessionId,
      serverId: "srv-stdio",
      toolName: "echo",
      argumentsJson: JSON.stringify({ message: "hello" }),
      toolCallId: "call-1",
    });
    assert.equal(admitted.admitted, true);
    assert.equal(admitted.serverId, "srv-stdio");
    assert.equal(admitted.toolName, "echo");
    assert.equal(admitted.serverPrincipal, "mcp:srv-stdio");

    // 8. Disabled server denied even with capability
    await client.setMcpServer({
      id: "srv-disabled",
      label: "Disabled Server",
      transport: "stdio",
      command: "node",
      enabled: false,
    });
    await assert.rejects(
      client.admitMcpTool({
        sessionId,
        serverId: "srv-disabled",
        toolName: "echo",
      }),
      (err) => err.code === 7 && err.details.includes("disabled"),
    );

    // 9. Ceiling: MCP principal cannot resolve user credentials
    await client.setCredential("user-secret", "user", "general", "super-secret-user-val", "User Secret");
    await assert.rejects(
      client.resolveCredential({
        credentialId: "user-secret",
        sessionId,
        principal: "mcp:srv-stdio",
      }),
      (err) => err.code === 7 && err.details.includes("principal"),
      "MCP principal must not resolve user credentials",
    );

    // 10. Ceiling: MCP principal cannot invoke browser actions
    await assert.rejects(
      client.admitBrowserAction({
        sessionId,
        action: "navigate",
        url: "https://example.com",
        principal: "mcp:srv-stdio",
      }),
      (err) => err.code === 7 && err.details.includes("principal"),
      "MCP principal must not admit browser actions",
    );

    // 11. Ceiling: MCP principal can resolve MCP credential with credentials.mcp grant
    await client.setCredential("mcp-secret", "mcp", "general", "mcp-api-key-123", "MCP Secret");
    await client.grantCapability(sessionId, projectRoot, "grant-mcp-cred", "credentials.mcp");
    const mcpResolved = await client.resolveCredential({
      credentialId: "mcp-secret",
      sessionId,
      principal: "mcp:srv-stdio",
    });
    assert.equal(mcpResolved.secretValue, "mcp-api-key-123");

    // 12. Audit events exist
    const snapshot = await client.getSnapshot(sessionId, 0);
    const mcpAuditEvents = snapshot.events.filter((e) => e.type.startsWith("audit.mcp."));
    assert.ok(mcpAuditEvents.some((e) => e.type === "audit.mcp.denied"), "Audit includes denied events");
    assert.ok(mcpAuditEvents.some((e) => e.type === "audit.mcp.call"), "Audit includes allowed call events");

    // 13. Delete server
    const deleted = await client.deleteMcpServer("srv-stdio");
    assert.equal(deleted.ok, true);
    const checkDeleted = await client.getMcpServer("srv-stdio");
    assert.equal(checkDeleted.found, false);
  } finally {
    await host.stop();
    await rm(root, { recursive: true, force: true });
  }
});


test("PythonHostAgent wires userMcp tools.list, tools.execute, artifact cutoff, and cancellation", async () => {
  const { PythonHostAgent } = await import("../electron/main/python-host-agent.ts");
  const root = await mkdtemp(join(tmpdir(), "mcp-agent-test-"));
  const host = await startHost(root);
  const { client } = host;

  try {
    const { mkdir } = await import("node:fs/promises");
    const projectRoot = join(root, "workspace");
    await mkdir(projectRoot, { recursive: true });
    const session = await client.createSession(projectRoot, "MCP Agent Test Session");
    const sessionId = session.id;

    let cancelledSession = null;
    let toolCalled = null;

    const mockUserMcp = {
      toolsForProject: async (path) => [
        { fullName: "mcp_my-server_echo", description: "Echo tool" },
      ],
      findTool: (name) => {
        if (name === "mcp_my-server_echo") {
          return { serverId: "my-server", toolName: "echo" };
        }
        return undefined;
      },
      hasTool: (name) => name === "mcp_my-server_echo",
      callTool: async (name, args, path, sId) => {
        toolCalled = { name, args, path, sId };
        if (args?.oversized) {
          return { data: "x".repeat(70_000) };
        }
        return { result: "echo: " + JSON.stringify(args) };
      },
      cancelSessionCalls: (sId) => {
        cancelledSession = sId;
      },
    };

    // Register server in Host
    await client.setMcpServer({
      id: "my-server",
      label: "My Server",
      transport: "stdio",
      command: "node",
    });

    const agent = new PythonHostAgent({
      client,
      userMcp: mockUserMcp,
    });

    const turnAdmission = await client.beginTurn(
      sessionId,
      1,
      "electron-main",
    );
    const turnId = turnAdmission.turnId;

    const bridge = agent.createHostLink({ sessionId, projectPath: projectRoot }, session, turnAdmission);
    const toolList = await bridge.call("tools.list", {});
    assert.ok(toolList.tools.some((t) => t.name === "mcp_my-server_echo"));

    // 2. Setup mock active turn to test tools.execute

    const activeTurn = {
      admission: turnAdmission,
      tasks: new Map(),
      toolAborts: new Map(),
      sidecar: { dispose: async () => {} },
      waitForTerminal: async () => {},
      fail: () => {},
      cancellationRequested: false,
      abort: new AbortController(),
      withLease: async (op) => op(),
    };
    agent["activeTurns"].set(sessionId, activeTurn);

    // Admit requires mcp.call capability
    await client.grantCapability(sessionId, projectRoot, "grant-mcp-agent", "mcp.call");

    // 3. Execute MCP tool
    const execRes = await bridge.call("tools.execute", {
      sessionId,
      turnId,
      toolCallId: "call-1",
      toolName: "mcp_my-server_echo",
      args: { test: 123 },
    });
    assert.equal(execRes.ok, true);
    assert.deepEqual(execRes.content, { result: "echo: {\"test\":123}" });
    assert.equal(toolCalled.name, "mcp_my-server_echo");
    assert.equal(toolCalled.sId, sessionId);

    // 4. Oversized output creates artifact
    const overRes = await bridge.call("tools.execute", {
      sessionId,
      turnId,
      toolCallId: "call-2",
      toolName: "mcp_my-server_echo",
      args: { oversized: true },
    });
    assert.equal(overRes.ok, true);
    assert.equal(overRes.content.truncated, true);
    assert.ok(overRes.content.artifact?.id?.startsWith("artifact_"));

    // 5. Cancellation invokes userMcp.cancelSessionCalls
    await bridge.call("tools.abort", {
      sessionId,
      turnId,
      toolCallId: "call-1",
    });
    assert.equal(cancelledSession, sessionId);

    await agent.dispose();
  } finally {
    await host.stop();
    await rm(root, { recursive: true, force: true });
  }
});
