import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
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
    writeChunk({ choices: [{ index: 0, delta: { role: "assistant", content: `Echo: Scheduled turn executed` }, finish_reason: null }] });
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

test("PythonHostClient: scheduled tasks CRUD and run lifecycle", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-scheduled-client-"));
  const { client, stop } = await startHost(root);
  try {
    // 1. Create task
    const createRes = await client.createScheduledTask({
      title: "Daily Review",
      prompt: "Review daily metrics",
      cadence: "interval",
      schedule: {
        hour: 9,
        minute: 0,
        weekday: 0,
        intervalMinutes: 30,
      },
      permissionMode: "auto",
    });
    const task = createRes.task;
    assert.equal(task.title, "Daily Review");
    assert.equal(task.cadence, "interval");
    assert.equal(task.permissionMode, "auto");
    assert.ok(task.id);

    // 2. List tasks
    const listRes = await client.listScheduledTasks();
    assert.equal(listRes.tasks.length, 1);
    assert.equal(listRes.tasks[0].id, task.id);

    // 3. Update task
    const updateRes = await client.updateScheduledTask({
      id: task.id,
      title: "Updated Daily Review",
    });
    assert.equal(updateRes.task.title, "Updated Daily Review");

    // 4. Run task
    const runRes = await client.runScheduledTask(task.id, false);
    assert.ok(runRes.sessionId);
    assert.ok(runRes.runId);
    assert.equal(runRes.prompt, "Review daily metrics");

    // Concurrent run is rejected
    await assert.rejects(
      () => client.runScheduledTask(task.id, false),
      (err) => err?.errorCode === "SCHEDULE_ALREADY_RUNNING" || err?.message?.includes("already running"),
    );

    // 5. List runs
    const runsRes = await client.listScheduledTaskRuns({ taskId: task.id });
    assert.equal(runsRes.runs.length, 1);
    assert.equal(runsRes.runs[0].status, "running");

    // 6. Finish run
    const finishRes = await client.finishScheduledTaskRun(runRes.runId, "completed");
    assert.equal(finishRes.ok, true);

    const finishedRunsRes = await client.listScheduledTaskRuns({ taskId: task.id });
    assert.equal(finishedRunsRes.runs[0].status, "completed");

    // 7. Delete task
    const deleteRes = await client.deleteScheduledTask(task.id);
    assert.equal(deleteRes.ok, true);

    const emptyList = await client.listScheduledTasks();
    assert.equal(emptyList.tasks.length, 0);
  } finally {
    await stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("PythonHostAgent: host link handles scheduled.* RPC methods", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-scheduled-agent-"));
  const { client, stop } = await startHost(root);
  try {
    const agent = new PythonHostAgent({ client });
    const session = await client.createSession(root, "Host Link Session");
    const link = agent.createHostLink(session.id);

    // Create via host link
    const createRes = await link.call("scheduled.create", {
      title: "Agent Task",
      prompt: "Agent Prompt",
      cadence: "manual",
    });
    assert.ok(createRes.task.id);
    const taskId = createRes.task.id;

    // List via host link
    const listRes = await link.call("scheduled.list");
    assert.equal(listRes.tasks.length, 1);

    // Run via host link
    const runRes = await link.call("scheduled.run", { id: taskId });
    assert.ok(runRes.runId);
    assert.ok(runRes.sessionId);

    // Finish via host link
    const finishRes = await link.call("scheduled.finishRun", {
      runId: runRes.runId,
      status: "completed",
    });
    assert.equal(finishRes.ok, true);

    // List runs via host link
    const runsRes = await link.call("scheduled.listRuns", { taskId });
    assert.equal(runsRes.runs.length, 1);
    assert.equal(runsRes.runs[0].status, "completed");

    // Delete via host link
    const deleteRes = await link.call("scheduled.delete", { id: taskId });
    assert.equal(deleteRes.ok, true);
  } finally {
    await stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("PythonReadTurn: executeScheduledTask executes through prompt pipeline and marks scheduledRun", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-scheduled-turn-"));
  const provider = await startProviderFixture();
  const { client, stop } = await startHost(root);
  try {
    await client.createProvider({
      id: "test-provider",
      name: "Test Provider",
      vendorKey: "openai",
      baseUrl: provider.baseUrl,
      apiStyle: "openai-responses",
      authKind: "bearer",
      secretValue: "test-secret",
      enabled: true,
      defaultModelId: "test-model",
      modelsJson: JSON.stringify([{ id: "test-model", name: "Test Model" }]),
    });

    const agent = new PythonHostAgent({ client });
    const readTurn = new PythonReadTurn({
      client,
      agent,
      emit: () => {},
      resolveSessionSettings: async () => ({
        providerId: "test-provider",
        modelId: "test-model",
      }),
    });

    const taskRes = await readTurn.createScheduled({
      title: "Automated Task",
      prompt: "Execute scheduled prompt",
      cadence: "manual",
      workspacePath: root,
    });
    const taskId = taskRes.task.id;

    // Execute through prompt pipeline
    const launch = await readTurn.executeScheduledTask(taskId);
    assert.ok(launch.sessionId);
    assert.ok(launch.runId);

    // Verify session summary shows scheduledRun: true
    const sessionDetail = await readTurn.getSession(launch.sessionId);
    assert.equal(sessionDetail.session.scheduledRun, true);

    // Finish run
    await readTurn.finishScheduledRun(launch.runId, "completed");
    const runsRes = await readTurn.listScheduledRuns({ taskId });
    assert.equal(runsRes.runs[0].status, "completed");

    readTurn.dispose();
  } finally {
    await stop();
    await provider.close();
    await rm(root, { recursive: true, force: true });
  }
});
