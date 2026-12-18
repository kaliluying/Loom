import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { startNodeHostServer } from "../dist/index.js";

const repoRoot = resolve(import.meta.dirname, "../../..");
const protoPath = join(repoRoot, "packages/host-protocol/proto/agent_host/v1/host.proto");
const definition = protoLoader.loadSync(protoPath, {
  keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true,
});
const HostControl = grpc.loadPackageDefinition(definition).agent_host.v1.HostControl;
const pythonBin = join(repoRoot, "apps/python-host/.venv/bin/python");
const pythonHostDir = join(repoRoot, "apps/python-host");
const rpc = (client, method, request, metadata) => new Promise((resolveCall, rejectCall) => {
  client[method](request, metadata, { deadline: new Date(Date.now() + 5_000) }, (error, result) => {
    if (error) rejectCall(error);
    else resolveCall(result);
  });
});

test("Python Host matches the Node Plan/Goal contract and restart fence", async () => {
  const root = mkdtempSync(join(tmpdir(), "python-plan-contract-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  const metadata = new grpc.Metadata();
  metadata.add("x-pi-host-token", token);
  const socketPath = join(root, "host.sock");
  const dbPath = join(root, "host.sqlite");
  let child;
  let client;
  let closed;
  const start = async () => {
    child = spawn(pythonBin, ["-m", "pi_host.server", "--socket", socketPath, "--db", dbPath], {
      cwd: pythonHostDir, stdio: ["pipe", "ignore", "ignore"],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "en_US.UTF-8" },
    });
    closed = new Promise((resolveClose) => child.once("close", resolveClose));
    child.stdin.end(token + "\n");
    client = new HostControl("unix://" + socketPath, grpc.credentials.createInsecure());
    await new Promise((resolveReady, rejectReady) => client.waitForReady(Date.now() + 5_000, (error) => error ? rejectReady(error) : resolveReady()));
  };
  const restart = async () => {
    client.close();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await closed;
    await start();
  };
  const begin = (sessionId) => rpc(client, "BeginTurn", { sessionId, runtimeGeneration: 1, owner: "electron-main" }, metadata);
  const finish = (sessionId, turn) => rpc(client, "CommitTurnResult", {
    turnId: turn.turnId, sessionId, runtimeGeneration: 1, owner: "electron-main",
    leaseToken: turn.leaseToken, status: "completed",
    messagesJson: [JSON.stringify({ id: randomBytes(8).toString("hex"), role: "assistant", content: "ok" })],
  }, metadata);
  try {
    await start();
    const session = await rpc(client, "CreateSession", { projectRoot: workspace, title: "Python Goal parity" }, metadata);
    const enterTurn = await begin(session.id);
    await rpc(client, "EnterPlan", {
      sessionId: session.id, turnId: enterTurn.turnId, toolCallId: "goal-entry", kind: "goal",
    }, metadata);
    await finish(session.id, enterTurn);
    const proposalTurn = await begin(session.id);
    const markdown = "# Goal\r\n\r\n- [ ] retain exact bytes 🧪\n";
    const proposal = (await rpc(client, "SubmitPlan", {
      sessionId: session.id, turnId: proposalTurn.turnId, toolCallId: "goal-submit",
      kind: "goal", title: "Goal contract", markdown, question: "Run the goal?",
    }, metadata)).proposal;
    const bytes = Buffer.from(markdown, "utf8");
    assert.deepEqual(readFileSync(join(workspace, proposal.artifact.relativePath)), bytes);
    assert.equal(proposal.artifact.sizeBytes, bytes.length);
    assert.equal(proposal.artifact.sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.equal(proposal.kind, "goal");
    const approval = await rpc(client, "ResolvePlan", {
      proposalId: proposal.id, sessionId: session.id, turnId: proposalTurn.turnId,
      toolCallId: "goal-submit", action: "approve", targetPermissionMode: "ask",
    }, metadata);
    assert.equal(approval.execution.kind, "goal");
    assert.equal(approval.execution.targetPermissionMode, "ask");
    const claim = await rpc(client, "ClaimPlanExecution", { executionId: approval.execution.id }, metadata);
    assert.equal(claim.execution.state, "running");
    await restart();
    const fenced = await rpc(client, "FinishPlanExecution", {
      executionId: approval.execution.id, status: "interrupted",
    }, metadata);
    assert.equal(fenced.execution.state, "interrupted");
    assert.equal((await rpc(client, "GetPendingPlans", { sessionId: session.id }, metadata)).state, "inactive");
  } finally {
    client?.close();
    if (child?.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    if (closed && child?.exitCode === null && child.signalCode === null) await closed;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Plan and Goal approval, exact artifacts, expiry, stop, and restart fence", async () => {
  const root = mkdtempSync(join(tmpdir(), "node-plan-contract-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  const metadata = new grpc.Metadata();
  metadata.add("x-pi-host-token", token);
  const options = { socketPath: join(root, "host.sock"), dbPath: join(root, "host.sqlite"), authToken: token, protoPath };
  let host = await startNodeHostServer(options);
  let client = new HostControl("unix://" + options.socketPath, grpc.credentials.createInsecure());
  const closeClient = () => client.close();
  const restart = async () => {
    closeClient();
    await host.stop();
    host = await startNodeHostServer(options);
    client = new HostControl("unix://" + options.socketPath, grpc.credentials.createInsecure());
  };
  const begin = (sessionId) => rpc(client, "BeginTurn", { sessionId, runtimeGeneration: 1, owner: "electron-main" }, metadata);
  const finish = (sessionId, turn) => rpc(client, "CommitTurnResult", {
    turnId: turn.turnId, sessionId, runtimeGeneration: 1, owner: "electron-main",
    leaseToken: turn.leaseToken, status: "completed",
    messagesJson: [JSON.stringify({ id: randomBytes(8).toString("hex"), role: "assistant", content: "ok" })],
  }, metadata);
  const enter = (sessionId, turn, kind, toolCallId) => rpc(client, "EnterPlan", {
    sessionId, turnId: turn.turnId, toolCallId, kind,
  }, metadata);
  const submit = (sessionId, turn, kind, toolCallId, title, markdown) => rpc(client, "SubmitPlan", {
    sessionId, turnId: turn.turnId, toolCallId, kind, title, markdown, question: "Proceed?",
  }, metadata);
  try {
    const session = await rpc(client, "CreateSession", { projectRoot: workspace, title: "Plan contract" }, metadata);
    const entryTurn = await begin(session.id);
    await enter(session.id, entryTurn, "plan", "enter-plan");
    await finish(session.id, entryTurn);

    const proposalTurn = await begin(session.id);
    const markdown = "# Exact bytes\r\n\r\n- Preserve emoji 🧭\n";
    const submitted = await submit(session.id, proposalTurn, "plan", "submit-plan", "Exact Artifact", markdown);
    const proposal = submitted.proposal;
    assert.equal(proposal.status, "pending");
    const artifact = proposal.artifact;
    const bytes = Buffer.from(markdown, "utf8");
    assert.deepEqual(readFileSync(join(workspace, artifact.relativePath)), bytes);
    assert.equal(artifact.sizeBytes, bytes.length);
    assert.equal(artifact.sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.match(artifact.relativePath, /^\.pi\/plan\/.+\.md$/);
    const pending = await rpc(client, "GetPendingPlans", { sessionId: session.id }, metadata);
    assert.equal(pending.state, "awaiting_approval");
    assert.equal(pending.kind, "plan");
    assert.equal(pending.plans.length, 1);
    assert.deepEqual(pending.plans[0], proposal);
    assert.deepEqual(readFileSync(join(workspace, pending.plans[0].artifact.relativePath)), bytes);
    assert.equal(proposal.title, "Exact Artifact");
    assert.equal(proposal.question, "Proceed?");
    assert.equal(Date.parse(proposal.expiresAt) - Date.parse(proposal.createdAt), 30 * 60 * 1000);
    const rejected = await rpc(client, "ResolvePlan", {
      proposalId: proposal.id, sessionId: session.id, turnId: proposalTurn.turnId,
      toolCallId: "submit-plan", action: "reject",
    }, metadata);
    assert.equal(rejected.proposal.status, "rejected");
    await finish(session.id, proposalTurn);

    const expiryTurn = await begin(session.id);
    const expiryProposal = (await submit(session.id, expiryTurn, "plan", "expiring-plan", "Expiry", "# Expire\n")).proposal;
    const db = new DatabaseSync(options.dbPath);
    try {
      db.prepare("UPDATE plan_approvals SET expires_at = ? WHERE request_id = ?").run(Date.now() - 1, expiryProposal.id);
    } finally {
      db.close();
    }
    assert.equal((await rpc(client, "GetPendingPlans", { sessionId: session.id }, metadata)).plans.length, 0);
    await assert.rejects(rpc(client, "ResolvePlan", {
      proposalId: expiryProposal.id, sessionId: session.id, turnId: expiryTurn.turnId,
      toolCallId: "expiring-plan", action: "approve", targetPermissionMode: "auto",
    }, metadata), (error) => error.code === grpc.status.DEADLINE_EXCEEDED);
    await finish(session.id, expiryTurn);

    const planApprovalTurn = await begin(session.id);
    const planProposal = (await submit(session.id, planApprovalTurn, "plan", "approve-plan", "Approved", "# Run\n")).proposal;
    const completedPlan = await rpc(client, "ResolvePlan", {
      proposalId: planProposal.id, sessionId: session.id, turnId: planApprovalTurn.turnId,
      toolCallId: "approve-plan", action: "approve", targetPermissionMode: "auto",
    }, metadata);
    assert.equal(completedPlan.execution.targetPermissionMode, "auto");
    await finish(session.id, planApprovalTurn);
    const planClaim = await rpc(client, "ClaimPlanExecution", { executionId: completedPlan.execution.id }, metadata);
    assert.equal(planClaim.execution.state, "running");
    assert.equal((await rpc(client, "FinishPlanExecution", { executionId: completedPlan.execution.id, status: "completed" }, metadata)).execution.state, "completed");

    const goalSession = await rpc(client, "CreateSession", { projectRoot: workspace, title: "Goal contract" }, metadata);
    const goalEntry = await begin(goalSession.id);
    assert.equal((await enter(goalSession.id, goalEntry, "goal", "enter-goal")).state, "goal");
    await finish(goalSession.id, goalEntry);
    const goalTurn = await begin(goalSession.id);
    const goalMarkdown = "# Goal\n\n- [ ] verify acceptance criteria\n";
    const goalProposal = (await submit(goalSession.id, goalTurn, "goal", "submit-goal", "Acceptance criteria", goalMarkdown)).proposal;
    assert.equal(readFileSync(join(workspace, goalProposal.artifact.relativePath), "utf8"), goalMarkdown);
    const approved = await rpc(client, "ResolvePlan", {
      proposalId: goalProposal.id, sessionId: goalSession.id, turnId: goalTurn.turnId,
      toolCallId: "submit-goal", action: "approve", targetPermissionMode: "accept-edits",
    }, metadata);
    assert.equal(approved.execution.kind, "goal");
    assert.equal(approved.execution.targetPermissionMode, "accept-edits");
    assert.equal((await rpc(client, "GetSession", { sessionId: goalSession.id }, metadata)).mode, "agent");
    const claim = await rpc(client, "ClaimPlanExecution", { executionId: approved.execution.id }, metadata);
    assert.equal(claim.execution.state, "running");
    await assert.rejects(rpc(client, "ClaimPlanExecution", { executionId: approved.execution.id }, metadata),
      (error) => error.code === grpc.status.FAILED_PRECONDITION);
    await restart();
    assert.equal((await rpc(client, "GetPendingPlans", { sessionId: goalSession.id }, metadata)).state, "inactive");
    await assert.rejects(rpc(client, "ClaimPlanExecution", { executionId: approved.execution.id }, metadata),
      (error) => error.code === grpc.status.FAILED_PRECONDITION);
    const interrupted = await rpc(client, "FinishPlanExecution", {
      executionId: approved.execution.id, status: "interrupted",
    }, metadata);
    assert.equal(interrupted.execution.state, "interrupted");
    await assert.rejects(rpc(client, "FinishPlanExecution", {
      executionId: approved.execution.id, status: "completed",
    }, metadata), (error) => error.code === grpc.status.FAILED_PRECONDITION || error.code === grpc.status.ALREADY_EXISTS);

    const stopEntry = await begin(goalSession.id);
    await enter(goalSession.id, stopEntry, "goal", "enter-stop");
    await finish(goalSession.id, stopEntry);
    const stopTurn = await begin(goalSession.id);
    const stopped = (await submit(goalSession.id, stopTurn, "goal", "stop-goal", "Stop", "# Stop\n")).proposal;
    assert.equal((await rpc(client, "AbortPlan", { sessionId: goalSession.id }, metadata)).changed, true);
    assert.equal((await rpc(client, "GetPendingPlans", { sessionId: goalSession.id }, metadata)).plans.length, 0);
    await assert.rejects(rpc(client, "ResolvePlan", {
      proposalId: stopped.id, sessionId: goalSession.id, turnId: stopTurn.turnId,
      toolCallId: "stop-goal", action: "approve", targetPermissionMode: "ask",
    }, metadata), (error) => error.code === grpc.status.ALREADY_EXISTS);
  } finally {
    closeClient();
    await host.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
