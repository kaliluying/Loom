import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { LocalHostClient } = await import("../electron/main/local-host-client.ts");

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const nodeBin = process.execPath;
const protoPath = join(repoRoot, "packages/host-protocol/proto/agent_host/v1/host.proto");

async function startHost(root) {
  const authToken = randomBytes(32).toString("hex");
  const socketPath = join(root, "host.sock");
  const dbPath = join(root, "host.sqlite");
  const child = spawn(
    nodeBin,
    [join(repoRoot, "apps/node-host/dist/cli.js"), "--socket", socketPath, "--db", dbPath, "--proto", protoPath],
    {
      cwd: repoRoot,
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
  const client = new LocalHostClient({ socketPath, authToken, protoPath });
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
  throw new Error(`Local Host did not become healthy: ${stderr}`);
}

test("Local Host plugin tool admission, audit, and capability ceilings", async () => {
  const root = await mkdtemp(join(tmpdir(), "plugin-test-"));
  const host = await startHost(root);
  const { client } = host;

  try {
    const { mkdir } = await import("node:fs/promises");
    const projectRoot = join(root, "workspace");
    await mkdir(projectRoot, { recursive: true });
    const session = await client.createSession(projectRoot, "Plugin Test Session");
    const sessionId = session.id;

    // 1. Tool admission denied without plugin.call capability
    await assert.rejects(
      client.admitPluginTool({
        sessionId,
        pluginId: "custom-plugin",
        toolName: "analyze",
        argumentsJson: JSON.stringify({ query: "test" }),
        toolCallId: "call-plugin-denied",
        idempotencyKey: "idem-plugin-denied",
      }),
      (err) => err.code === 7 && err.details.includes("plugin.call"),
      "Admit without plugin.call capability must fail",
    );

    // 2. Grant plugin.call capability and admit tool
    await client.grantCapability(sessionId, projectRoot, "grant-plugin", "plugin.call");
    const admitted = await client.admitPluginTool({
      sessionId,
      pluginId: "custom-plugin",
      toolName: "analyze",
      argumentsJson: JSON.stringify({ query: "test" }),
      toolCallId: "call-plugin-1",
      idempotencyKey: "idem-plugin-1",
    });
    assert.equal(admitted.admitted, true);
    assert.equal(admitted.pluginId, "custom-plugin");
    assert.equal(admitted.toolName, "analyze");
    assert.equal(admitted.pluginPrincipal, "plugin:custom-plugin");

    // 3. Ceiling: Plugin principal cannot resolve user credentials
    await client.setCredential("user-secret", "user", "general", "user-secret-val", "User Secret");
    await assert.rejects(
      client.resolveCredential({
        credentialId: "user-secret",
        sessionId,
        principal: "plugin:custom-plugin",
      }),
      (err) => err.code === 7 && err.details.includes("principal"),
      "Plugin principal must not resolve user credentials",
    );

    // 4. Ceiling: Plugin principal cannot invoke browser actions
    await assert.rejects(
      client.admitBrowserAction({
        sessionId,
        action: "navigate",
        url: "https://example.com",
        principal: "plugin:custom-plugin",
      }),
      (err) => err.code === 7 && err.details.includes("principal"),
      "Plugin principal must not admit browser actions",
    );

    // 5. Ceiling: Plugin principal can resolve plugin credential with credentials.plugin grant
    await client.setCredential("plugin-token", "plugin", "general", "secret-plugin-token-xyz", "Plugin Token");
    await client.grantCapability(sessionId, projectRoot, "grant-plugin-cred", "credentials.plugin");
    const pluginCredResolved = await client.resolveCredential({
      credentialId: "plugin-token",
      sessionId,
      principal: "plugin:custom-plugin",
    });
    assert.equal(pluginCredResolved.secretValue, "secret-plugin-token-xyz");

    // 6. Audit events exist
    const snapshot = await client.getSnapshot(sessionId, 0);
    const pluginAuditEvents = snapshot.events.filter((e) => e.type.startsWith("audit.plugin."));
    assert.ok(pluginAuditEvents.some((e) => e.type === "audit.plugin.denied"), "Audit includes denied events");
    assert.ok(pluginAuditEvents.some((e) => e.type === "audit.plugin.call"), "Audit includes allowed call events");
  } finally {
    await host.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("LocalHostAgent wires pluginRuntime tools.list, tools.execute, artifact cutoff, and cancellation", async () => {
  const { LocalHostAgent } = await import("../electron/main/local-host-agent.ts");
  const root = await mkdtemp(join(tmpdir(), "plugin-agent-test-"));
  const host = await startHost(root);
  const { client } = host;

  try {
    const { mkdir } = await import("node:fs/promises");
    const projectRoot = join(root, "workspace");
    await mkdir(projectRoot, { recursive: true });
    const session = await client.createSession(projectRoot, "Plugin Agent Test Session");
    // The Host stores the canonical root, so scope checks compare against it.
    const canonicalProjectRoot = await realpath(projectRoot);
    const sessionId = session.id;

    let cancelledSession = null;
    let toolCalled = null;
    let outOfScopeToolCalled = false;

    const mockPluginRuntime = {
      getTools: () => [
        {
          fullName: "plugin_custom-plugin_analyze",
          pluginId: "custom-plugin",
          name: "analyze",
          description: "Custom plugin analyze tool",
          risk: "medium",
          execute: async (args, ctx) => {
            toolCalled = { args, ctx };
            if (args?.oversized) {
              return { data: "y".repeat(70_000) };
            }
            return { result: "analyzed: " + JSON.stringify(args) };
          },
        },
        {
          fullName: "plugin_other-project_private",
          pluginId: "other-project",
          name: "private",
          description: "Project-scoped plugin tool",
          execute: async () => {
            outOfScopeToolCalled = true;
            return { result: "must not run" };
          },
        },
      ],
      cancelSessionInvocations: (sId) => {
        cancelledSession = sId;
      },
    };

    const agent = new LocalHostAgent({
      client,
      pluginRuntime: mockPluginRuntime,
      pluginActiveInProject: (pluginId, path) => pluginId !== "other-project" && path === canonicalProjectRoot,
    });

    const turnAdmission = await client.beginTurn(
      sessionId,
      1,
      "electron-main",
    );
    const turnId = turnAdmission.turnId;

    const bridge = agent.createHostLink({ sessionId, projectPath: projectRoot }, session, turnAdmission);
    const toolList = await bridge.call("tools.list", {});
    assert.ok(toolList.tools.some((t) => t.name === "plugin_custom-plugin_analyze"));
    assert.ok(!toolList.tools.some((t) => t.name === "plugin_other-project_private"));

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

    // Admit requires plugin.call capability
    await client.grantCapability(sessionId, projectRoot, "grant-plugin-agent", "plugin.call");

    const outOfScope = await bridge.call("tools.execute", {
      sessionId,
      turnId,
      toolCallId: "call-plugin-out-of-scope",
      toolName: "plugin_other-project_private",
      args: {},
    });
    assert.equal(outOfScope.ok, false);
    assert.equal(outOfScope.denied, true);
    assert.equal(outOfScope.errorCode, "PERMISSION_DENIED");
    assert.equal(outOfScopeToolCalled, false);

    // 1. Execute plugin tool
    const execRes = await bridge.call("tools.execute", {
      sessionId,
      turnId,
      toolCallId: "call-plugin-exec-1",
      toolName: "plugin_custom-plugin_analyze",
      args: { target: "src/main.ts" },
    });
    assert.equal(execRes.ok, true);
    assert.deepEqual(execRes.content, { result: "analyzed: {\"target\":\"src/main.ts\"}" });
    assert.equal(toolCalled.args.target, "src/main.ts");
    assert.equal(toolCalled.ctx.sessionId, sessionId);

    // 2. Oversized output creates artifact
    const overRes = await bridge.call("tools.execute", {
      sessionId,
      turnId,
      toolCallId: "call-plugin-exec-2",
      toolName: "plugin_custom-plugin_analyze",
      args: { oversized: true },
    });
    assert.equal(overRes.ok, true);
    assert.equal(overRes.content.truncated, true);
    assert.ok(overRes.content.artifact?.id?.startsWith("artifact_"));

    // 3. Cancellation invokes pluginRuntime.cancelSessionInvocations
    await bridge.call("tools.abort", {
      sessionId,
      turnId,
      toolCallId: "call-plugin-exec-1",
    });
    assert.equal(cancelledSession, sessionId);

    await agent.dispose();
  } finally {
    await host.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("HostAgentTurn forwards the project plugin scope into its agent", async () => {
  const { HostAgentTurn } = await import("../electron/main/host-agent-turn.ts");
  const readTurn = new HostAgentTurn({
    client: {},
    emit() {},
    pluginRuntime: {
      getTools: () => [
        { fullName: "plugin_here_analyze", pluginId: "here", description: "visible" },
        { fullName: "plugin_elsewhere_private", pluginId: "elsewhere", description: "hidden" },
      ],
    },
    pluginActiveInProject: (pluginId, path) => pluginId !== "elsewhere" && path === "/workspace",
  });
  try {
    // `tools.list` reads only the session root, so a stub session proves the
    // forwarding without starting a Host.
    const link = readTurn.agent.createHostLink(
      { sessionId: "session-scope", projectPath: "/workspace" },
      { projectRoot: "/workspace" },
      { turnId: "turn-scope" },
    );
    const { tools } = await link.call("tools.list", {});
    const names = tools.map((tool) => tool.name);
    assert.ok(names.includes("plugin_here_analyze"));
    assert.ok(!names.includes("plugin_elsewhere_private"));
  } finally {
    await readTurn.dispose();
  }
});

test("Local Host desktop RPC owns the local plugin registry lifecycle", async () => {
  const root = await mkdtemp(join(tmpdir(), "plugin-rpc-test-"));
  const host = await startHost(root);

  try {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const pluginPath = join(root, "local-plugin");
    await mkdir(pluginPath, { recursive: true });
    await writeFile(join(pluginPath, "main.js"), "export function onLoad() {}\n");
    await writeFile(join(pluginPath, "manifest.json"), JSON.stringify({
      schemaVersion: 1,
      id: "rpc.plugin",
      name: "RPC Plugin",
      version: "1.0.0",
      main: "main.js",
      permissions: ["ui.view"],
    }));

    const installed = await host.client.executeDesktopRpc("plugins.installFromPath", {
      path: pluginPath,
      enable: true,
      grantedPermissions: ["ui.view"],
    });
    assert.equal(installed.result.plugin.id, "rpc.plugin");
    assert.equal(installed.result.plugin.source, "installed");

    const listed = await host.client.executeDesktopRpc("plugins.list");
    assert.equal(listed.plugins.length, 1);
    assert.equal(listed.plugins[0].id, "rpc.plugin");

    const disabled = await host.client.executeDesktopRpc("plugins.disable", { id: "rpc.plugin" });
    assert.equal(disabled.plugin.enabled, false);
    const enabled = await host.client.executeDesktopRpc("plugins.enable", { id: "rpc.plugin" });
    assert.equal(enabled.plugin.enabled, true);

    assert.deepEqual(
      await host.client.executeDesktopRpc("plugins.uninstall", { id: "rpc.plugin" }),
      { ok: true },
    );
    assert.deepEqual(
      await host.client.executeDesktopRpc("plugins.list"),
      { plugins: [] },
    );
  } finally {
    await host.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("LocalHostAgent uses rotated leaseToken for Plugin admission after beforeTool wait", async () => {
  const { LocalHostAgent } = await import("../electron/main/local-host-agent.ts");
  const sessionId = "plugin-lease-rotate-session";
  const admission = {
    turnId: "plugin-lease-rotate-turn",
    runtimeGeneration: 1,
    owner: "electron-main",
    leaseToken: "lease-initial",
  };
  const admittedRequests = [];
  const agent = new LocalHostAgent({
    client: {
      admitPluginTool: async (req) => {
        admittedRequests.push(req);
        return { admitted: true, pluginId: req.pluginId, toolName: req.toolName };
      },
    },
    pluginRuntime: {
      getTools: () => [
        {
          fullName: "plugin_custom-plugin_analyze",
          pluginId: "custom-plugin",
          name: "analyze",
          description: "Analyze tool",
          execute: async () => ({ ok: true }),
        },
      ],
    },
    beforeTool: async () => {
      Object.assign(admission, { leaseToken: "lease-rotated-plugin" });
      return undefined;
    },
  });
  agent.activeTurns.set(sessionId, {
    admission,
    tasks: new Map(),
    toolAborts: new Map(),
    abort: new AbortController(),
    withLease: async (operation) => operation(),
    fail() {},
  });
  const bridge = agent.createHostLink(
    { sessionId, projectPath: "/workspace" },
    { projectRoot: "/workspace" },
    admission,
  );
  try {
    const res = await bridge.call("tools.execute", {
      sessionId,
      turnId: admission.turnId,
      toolCallId: "plugin-lease-rotate-call",
      toolName: "plugin_custom-plugin_analyze",
      args: { query: "test" },
    });
    assert.equal(res.ok, true);
    assert.equal(admittedRequests.length, 1);
    assert.equal(admittedRequests[0].leaseToken, "lease-rotated-plugin");
  } finally {
    await agent.dispose();
  }
});
