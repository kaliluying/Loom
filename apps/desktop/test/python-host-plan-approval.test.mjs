import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PythonHostClient } = await import("../electron/main/python-host-client.ts");
const { PythonHostAgent } = await import("../electron/main/python-host-agent.ts");
const { PythonReadTurn } = await import("../electron/main/python-read-turn.ts");

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const pythonBin = join(repoRoot, "apps/python-host/.venv/bin/python");
const protoPath = join(repoRoot, "packages/host-protocol/proto/agent_host/v1/host.proto");
const pythonCwd = join(repoRoot, "apps/python-host");

async function startHost(root) {
  const authToken = randomBytes(32).toString("hex");
  const child = spawn(
    pythonBin,
    ["-m", "pi_host.server", "--socket", join(root, "host.sock"), "--db", join(root, "host.sqlite")],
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
  const options = {
    socketPath: join(root, "host.sock"),
    authToken,
    protoPath,
  };
  const client = new PythonHostClient(options);
  const stop = async () => {
    client.close();
    const force = setTimeout(() => child.kill("SIGKILL"), 3_000);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    try {
      return await closed;
    } finally {
      clearTimeout(force);
    }
  };
  try {
    await Promise.race([
      client.connect(),
      closed.then(({ error }) => {
        throw new Error(`Python Host exited during startup: ${error?.message ?? stderr}`);
      }),
    ]);
    await client.handshake("electron-main");
    return { client, options, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function startProviderFixture() {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = body ? JSON.parse(body) : {};
    requests.push({
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: payload,
    });
    const base = {
      id: randomBytes(8).toString("hex"),
      object: "chat.completion.chunk",
      created: 1,
      model: String(payload.model ?? "fixture-model"),
    };
    response.writeHead(200, {
      "cache-control": "no-cache",
      "content-type": "text/event-stream",
      connection: "keep-alive",
    });
    const writeChunk = (chunk) => {
      response.write(`data: ${JSON.stringify({ ...base, ...chunk })}\n\n`);
    };
    writeChunk({ choices: [{ index: 0, delta: { role: "assistant", content: `Echo: Plan executed` }, finish_reason: null }] });
    writeChunk({
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    });
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Provider fixture did not bind");
  return {
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolveClose, reject) => {
        server.close((error) => error ? reject(error) : resolveClose());
      });
    },
  };
}

test("Python host plan approval, artifact persistence, CAS single execution, tool restrictions, and restart recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "ph-plan-approval-"));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  const fixture = await startProviderFixture();
  let host = await startHost(root);

  try {
    const { client } = host;
    const session = await client.createSession(project, "Plan Approval Session");
    assert.equal(session.mode, "agent");

    // 1. Begin a turn to enter plan mode
    const turn1 = await client.beginTurn(session.id, 1, "electron-main");
    assert.ok(turn1.turnId);

    // Enter plan mode
    const enterRes = await client.enterPlan({
      sessionId: session.id,
      turnId: turn1.turnId,
      toolCallId: "tool-enter-1",
      kind: "plan",
    });
    assert.equal(enterRes.ok, true);
    assert.equal(enterRes.state, "plan");

    // Session reflects plan mode
    const sessionInPlan = await client.getSession(session.id);
    assert.equal(sessionInPlan.mode, "plan");

    // Commit turn 1
    await client.commitTurnResult({
      turnId: turn1.turnId,
      sessionId: session.id,
      runtimeGeneration: 1,
      owner: "electron-main",
      leaseToken: turn1.leaseToken,
      status: "completed",
      messages: [{ id: randomBytes(8).toString("hex"), role: "assistant", content: "ok" }],
    });

    // 2. Begin turn 2 in plan mode to submit plan
    const turn2 = await client.beginTurn(session.id, 1, "electron-main");

    // Submit plan
    const markdownPlan = "# Architecture Refactoring Plan\n\n1. Step one: isolate store\n2. Step two: verify CAS";
    const subRes = await client.submitPlan({
      sessionId: session.id,
      turnId: turn2.turnId,
      toolCallId: "tool-submit-1",
      kind: "plan",
      title: "Architecture Refactoring",
      markdown: markdownPlan,
      question: "Do you approve this plan?",
    });

    assert.equal(subRes.status, "pending");
    const proposal1 = subRes.proposal;
    assert.ok(proposal1.id);
    assert.equal(proposal1.status, "pending");
    assert.equal(proposal1.title, "Architecture Refactoring");
    assert.ok(proposal1.artifact);
    assert.ok(proposal1.artifact.relativePath.startsWith(".pi/plan/"));

    // Verify artifact is physically written to disk with expected markdown content
    const artifactPath = join(project, proposal1.artifact.relativePath);
    const diskContent = await readFile(artifactPath, "utf-8");
    assert.equal(diskContent, markdownPlan);

    // Double submission fails
    await assert.rejects(
      client.submitPlan({
        sessionId: session.id,
        turnId: turn2.turnId,
        toolCallId: "tool-submit-2",
        kind: "plan",
        title: "Second Plan",
        markdown: "Content",
        question: "Q?",
      }),
      /PLAN_ALREADY_PENDING|ALREADY_EXISTS/i,
    );

    // 3. Test Rejection flow
    const rejectRes = await client.resolvePlan({
      proposalId: proposal1.id,
      sessionId: session.id,
      turnId: turn2.turnId,
      toolCallId: "tool-submit-1",
      action: "reject",
    });
    assert.equal(rejectRes.ok, true);
    assert.equal(rejectRes.proposal.status, "rejected");
    assert.ok(!rejectRes.execution);

    // Cannot approve rejected proposal
    await assert.rejects(
      client.resolvePlan({
        proposalId: proposal1.id,
        sessionId: session.id,
        turnId: turn2.turnId,
        toolCallId: "tool-submit-1",
        action: "approve",
        targetPermissionMode: "auto",
      }),
      /PLAN_APPROVAL_CONFLICT|FAILED_PRECONDITION/i,
    );

    // Commit turn 2
    await client.commitTurnResult({
      turnId: turn2.turnId,
      sessionId: session.id,
      runtimeGeneration: 1,
      owner: "electron-main",
      leaseToken: turn2.leaseToken,
      status: "completed",
      messages: [{ id: randomBytes(8).toString("hex"), role: "assistant", content: "ok" }],
    });

    // 4. Submit a new plan in turn 3 and approve
    const turn3 = await client.beginTurn(session.id, 1, "electron-main");
    const subRes2 = await client.submitPlan({
      sessionId: session.id,
      turnId: turn3.turnId,
      toolCallId: "tool-submit-3",
      kind: "plan",
      title: "Approved Plan",
      markdown: "# Executable Plan",
      question: "Approve to execute?",
    });
    const proposal2 = subRes2.proposal;

    // Check pending plans
    const pending = await client.getPendingPlans(session.id);
    assert.equal(pending.plans.length, 1);
    assert.equal(pending.plans[0].id, proposal2.id);

    // Resolve plan: approve with targetPermissionMode "auto"
    const approveRes = await client.resolvePlan({
      proposalId: proposal2.id,
      sessionId: session.id,
      turnId: turn3.turnId,
      toolCallId: "tool-submit-3",
      action: "approve",
      targetPermissionMode: "auto",
    });

    assert.equal(approveRes.ok, true);
    assert.equal(approveRes.proposal.status, "approved");
    assert.ok(approveRes.execution);
    assert.equal(approveRes.execution.state, "queued");
    assert.equal(approveRes.execution.targetPermissionMode, "auto");
    const executionId = approveRes.execution.id;

    // Session is reverted to agent mode with permission_mode "auto"
    const sessionAfterApprove = await client.getSession(session.id);
    assert.equal(sessionAfterApprove.mode, "agent");
    assert.equal(sessionAfterApprove.permissionMode, "auto");

    // List queued executions
    const queued = await client.listQueuedPlanExecutions(session.id);
    assert.equal(queued.executions.length, 1);
    assert.equal(queued.executions[0].id, executionId);

    // CAS: Claim execution (queued -> running)
    const claimed = await client.claimPlanExecution(executionId);
    assert.equal(claimed.execution.state, "running");

    // Stale claim: second claim must fail
    await assert.rejects(
      client.claimPlanExecution(executionId),
      /PLAN_EXECUTION_STALE|FAILED_PRECONDITION/i,
    );

    // Finish execution: CAS running -> completed
    const finished = await client.finishPlanExecution(executionId, "completed");
    assert.equal(finished.execution.state, "completed");

    // Idempotent finish with same state
    const finishedAgain = await client.finishPlanExecution(executionId, "completed");
    assert.equal(finishedAgain.execution.state, "completed");

    // Finish with conflict status fails
    await assert.rejects(
      client.finishPlanExecution(executionId, "interrupted"),
      /PLAN_EXECUTION_CONFLICT|FAILED_PRECONDITION/i,
    );

    // Commit turn 3
    await client.commitTurnResult({
      turnId: turn3.turnId,
      sessionId: session.id,
      runtimeGeneration: 1,
      owner: "electron-main",
      leaseToken: turn3.leaseToken,
      status: "completed",
      messages: [{ id: randomBytes(8).toString("hex"), role: "assistant", content: "ok" }],
    });

    // 5. Test tool write/edit denied in plan mode
    const turn4 = await client.beginTurn(session.id, 1, "electron-main");
    await client.enterPlan({
      sessionId: session.id,
      turnId: turn4.turnId,
      toolCallId: "tool-enter-4",
      kind: "plan",
    });
    await client.grantCapability(session.id, project, "g-write", "write", "workspace.write");

    const agent = new PythonHostAgent({ client });
    agent.activeTurns.set(session.id, {
      admission: turn4,
      tasks: new Map(),
      toolAborts: new Map(),
      sidecar: { dispose: async () => {} },
      waitForTerminal: async () => {},
      fail: () => {},
      cancellationRequested: false,
      abort: new AbortController(),
      withLease: async (op) => op(),
    });
    const hostLink = agent.createHostLink(
      { sessionId: session.id, projectPath: project },
      await agent.getSession(session.id),
      turn4,
    );

    const writeAttempt = await hostLink.call("tools.execute", {
      sessionId: session.id,
      turnId: turn4.turnId,
      toolCallId: "tc-write",
      toolName: "Write",
      mode: "plan",
      args: { path: "denied.txt", content: "should fail" },
    });
    assert.equal(writeAttempt.ok, false);
    assert.equal(writeAttempt.denied, true);
    assert.equal(writeAttempt.errorCode, "TOOL_NOT_ALLOWED");

    // 6. Test restart recovery
    const subRes3 = await client.submitPlan({
      sessionId: session.id,
      turnId: turn4.turnId,
      toolCallId: "tool-sub-recover",
      kind: "plan",
      title: "Interrupted Plan",
      markdown: "# Interrupted",
      question: "Q?",
    });
    assert.equal(subRes3.status, "pending");

    // Restart python host while proposal is pending
    await host.stop();
    host = await startHost(root);

    const client2 = host.client;
    const pendingAfterRestart = await client2.getPendingPlans(session.id);
    assert.equal(pendingAfterRestart.plans.length, 0);

    // 7. PythonReadTurn desktop route integration
    const providerConfig = {
      id: "fixture-plan",
      name: "Fixture Provider",
      modelId: "fixture-model",
      baseUrl: fixture.baseUrl,
      authKind: "none",
      hasSecret: false,
      apiStyle: "openai-chat",
      supportsReasoning: false,
      supportedThinkingLevels: ["off"],
    };
    const readTurn = new PythonReadTurn({
      client: client2,
      provider: providerConfig,
      emit: () => {},
    });

    const pendingFromReadTurn = await readTurn.plansPending(session.id);
    assert.equal(pendingFromReadTurn.plans.length, 0);
  } finally {
    await fixture.close();
    await host.stop();
    await rm(root, { recursive: true, force: true });
  }
});
