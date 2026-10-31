import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import {
  PythonHostClient,
  type HostEvent,
} from "../../apps/desktop/electron/main/python-host-client.ts";
import { PythonHostAgent } from "../../apps/desktop/electron/main/python-host-agent.ts";

function hasCode(code: number): (error: unknown) => boolean {
  return (error) => typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export async function startHost(
  root: string, extraEnv: Record<string, string> = {},
  entrypoint = ["-m", "pi_host.server"],
) {
  const authToken = randomBytes(32).toString("hex");
  const child = spawn(
    resolve("apps/python-host/.venv/bin/python"),
    [...entrypoint, "--socket", join(root, "host.sock"), "--db", join(root, "host.sqlite")],
    {
      cwd: resolve("apps/python-host"),
      stdio: ["pipe", "ignore", "pipe"],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "en_US.UTF-8", ...extraEnv },
    },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-8_000); });
  child.stdin.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") stderr += error.message;
  });
  const closed = new Promise<{ code: number | null; error?: Error }>((resolveExit) => {
    child.once("error", (error) => resolveExit({ code: null, error }));
    child.once("close", (code) => resolveExit({ code }));
  });
  child.stdin.end(`${authToken}\n`);
  const options = {
    socketPath: join(root, "host.sock"),
    authToken,
    protoPath: resolve("packages/host-protocol/proto/agent_host/v1/host.proto"),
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
    return { client, options, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

function nextEvent(client: PythonHostClient, sessionId: string, afterRevision: number, eventType?: string) {
  const stream = client.subscribeEvents(sessionId, afterRevision);
  return new Promise<HostEvent>((resolveEvent, reject) => {
    let received: HostEvent | undefined;
    const timeout = setTimeout(() => {
      stream.cancel();
      reject(new Error("Timed out waiting for a Host event"));
    }, 3_000);
    stream.once("error", (error: Error & { code?: number }) => {
      if (error.code !== 1 || !received) { clearTimeout(timeout); reject(error); }
    });
    stream.once("status", (status) => {
      clearTimeout(timeout);
      if (status.code === 1 && received) resolveEvent(received);
      else reject(new Error(`Event stream did not cancel: ${status.code}`));
    });
    stream.on("data", (event: HostEvent) => {
      if (eventType && event.type !== eventType) return;
      received = event;
      stream.cancel();
    });
  });
}

async function waitFor(condition: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 10));
  }
}

export async function startProviderFixture() {
  const requests: Array<Record<string, unknown>> = [];
  const activeResponses = new Set<import("node:http").ServerResponse>();
  let notifyTaskStopRequest!: () => void;
  let releaseTaskStopResponse!: () => void;
  const taskStopRequest = new Promise<void>((resolve) => { notifyTaskStopRequest = resolve; });
  const taskStopResponse = new Promise<void>((resolve) => { releaseTaskStopResponse = resolve; });
  const server = createServer(async (request, response) => {
    activeResponses.add(response);
    response.once("close", () => activeResponses.delete(response));
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body) as {
      messages?: Array<{ content?: unknown; role?: unknown; tool_calls?: Array<{ function?: { name?: string } }> }>;
      model?: unknown;
    };
    requests.push(payload as Record<string, unknown>);
    const lastUser = payload.messages?.findLastIndex((message) => message.role === "user") ?? -1;
    const userContent = payload.messages?.[lastUser]?.content;
    const prompt = typeof userContent === "string" ? userContent : Array.isArray(userContent)
      ? userContent.map((part: { text?: unknown }) => typeof part.text === "string" ? part.text : "").join("\n")
      : "";
    const hasToolResult = payload.messages?.slice(lastUser + 1).some((message) => message.role === "tool") ?? false;
    if (prompt.includes("provider failure") && (!prompt.includes("read through Python Host") || hasToolResult)) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "deterministic fixture failure" } }));
      return;
    }

    const base = {
      id: randomBytes(8).toString("hex"),
      object: "chat.completion.chunk",
      created: 1,
      model: String(payload.model ?? "fixture"),
    };
    response.writeHead(200, {
      "cache-control": "no-cache",
      "content-type": "text/event-stream",
      connection: "keep-alive",
    });
    const writeChunk = (chunk: Record<string, unknown>) => {
      response.write(`data: ${JSON.stringify({ ...base, ...chunk })}\n\n`);
    };
    const parentTask = prompt.includes("delegate fixture");
    const requestedTools = payload.messages?.slice(lastUser + 1).flatMap((message) =>
      message.tool_calls?.map((call) => call.function?.name) ?? []) ?? [];
    if (parentTask && prompt.includes("task-stop") && requestedTools.includes("Task") && !requestedTools.includes("TaskStop")) {
      notifyTaskStopRequest();
      await taskStopResponse;
      writeChunk({ choices: [{ index: 0, delta: { tool_calls: [{
        index: 0, id: `stop-${base.id}`, type: "function",
        function: { name: "TaskStop", arguments: "{}" },
      }] }, finish_reason: null }] });
      writeChunk({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } });
      response.end("data: [DONE]\n\n");
      return;
    }
    if (parentTask && (!requestedTools.includes("Task") || (!prompt.includes("task-stop") && !requestedTools.includes("TaskWait")))) {
      const start = !requestedTools.includes("Task");
      const childPrompt = `read through Python Host child${prompt.includes("task-stop") ? " task-stop permission" : ""}${prompt.includes("child failure") ? " provider failure" : ""}${prompt.includes("child cancellation") ? " cancel after partial" : ""}`;
      writeChunk({ choices: [{ index: 0, delta: { tool_calls: [{
        index: 0, id: `task-${base.id}`, type: "function",
        function: { name: start ? "Task" : "TaskWait", arguments: JSON.stringify(start ? { agent: "reader", task: childPrompt } : {}) },
      }, ...(start && prompt.includes("admission limit") ? [{
        index: 1, id: `second-${base.id}`, type: "function",
        function: { name: "Task", arguments: JSON.stringify({ agent: "reader", task: childPrompt }) },
      }] : [])] }, finish_reason: null }] });
      writeChunk({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } });
      response.end("data: [DONE]\n\n");
      return;
    }
    if ((prompt.includes("read through Python Host") || prompt.includes("write through Python Host")) && !hasToolResult) {
      const isWrite = prompt.includes("write through Python Host");
      writeChunk({
        choices: [{
          index: 0,
          delta: {
            ...(prompt.includes("narrated") ? { content: "Reading the fixture file." } : {}),
            tool_calls: [{
              index: 0,
              id: `${isWrite ? "write" : "read"}-${base.id}`,
              type: "function",
              function: { name: isWrite ? "Write" : "Read", arguments: JSON.stringify(isWrite ? {
                path: prompt.includes("escape") ? "../outside.txt" : "WRITE.txt",
                content: "Python Host approved Write fixture\n",
              } : {
                path: prompt.includes("large") ? "LARGE.txt" : prompt.includes("binary") ? "BINARY.bin" : prompt.includes("missing file") ? "missing.txt" : "README.md",
                ...(prompt.includes("bounded") ? { maxBytes: 70_000 } : {}),
              }) },
            }],
          },
          finish_reason: null,
        }],
      });
      writeChunk({
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
      });
      response.end("data: [DONE]\n\n");
      return;
    }
    if ((prompt.includes("glob") || prompt.includes("grep")) && prompt.includes("search through Python Host") && !hasToolResult) {
      const isGlob = prompt.includes("glob");
      const escaping = prompt.includes("scope escape");
      const symlinkEscape = prompt.includes("symlink escape");
      const largeResults = prompt.includes("large results");
      const empty = prompt.includes("empty");
      const runningCancel = prompt.includes("running cancel");
      writeChunk({ choices: [{ index: 0, delta: { tool_calls: [{
        index: 0, id: `${isGlob ? "glob" : "grep"}-${base.id}`, type: "function",
        function: { name: isGlob ? "Glob" : "Grep", arguments: JSON.stringify(isGlob
          ? { pattern: empty ? "missing-*.py" : "*.py" }
          : { pattern: runningCancel ? "^(a+)+$" : largeResults ? "Fixture marker" : empty ? "missing marker" : "Fixture marker",
              caseInsensitive: true,
              ...(!runningCancel && !largeResults ? { include: "*.py" } : {}),
              ...(runningCancel ? { path: "cancel-regex.txt" } : {}),
              ...(largeResults ? { path: "large-search.txt", headLimit: 4000 } : {}),
              ...(symlinkEscape ? { path: "escape.py" } : {}),
              ...(escaping ? { path: "../outside.txt" } : {}) }) },
      }] }, finish_reason: null }] });
      writeChunk({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } });
      response.end("data: [DONE]\n\n");
      return;
    }
    writeChunk({
      choices: [{ index: 0, delta: { role: "assistant", content: "fixture " }, finish_reason: null }],
    });
    if (prompt.includes("cancel after partial")) {
      // The Stop action closes this stream; no timing guess decides the race.
      return;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 120));
    writeChunk({
      choices: [{ index: 0, delta: { content: "response" }, finish_reason: null }],
    });
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 120));
    writeChunk({
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    });
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Provider fixture did not bind");
  return {
    provider: {
      id: "fixture",
      name: "Fixture",
      modelId: "fixture",
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: "",
      authKind: "none",
      apiStyle: "openai-chat",
      supportsReasoning: false,
      supportedThinkingLevels: ["off"],
    },
    requests,
    activeRequests: () => activeResponses.size,
    taskStopRequest,
    releaseTaskStop: releaseTaskStopResponse,
    close: async () => {
      releaseTaskStopResponse();
      server.closeAllConnections();
      await new Promise<void>((resolveClose, reject) => {
        server.close((error) => error ? reject(error) : resolveClose());
      });
    },
  };
}

async function replaySnapshot(client: PythonHostClient, sessionId: string, afterRevision = 0) {
  const events: HostEvent[] = [];
  let cursor = afterRevision;
  let target = 0;
  for (;;) {
    const page = await client.getSnapshot(sessionId, cursor, target);
    target ||= page.eventRevision;
    assert.equal(page.eventRevision, target);
    assert.ok(page.events.length <= 256);
    assert.ok(page.events.every((event) => event.revision > cursor && event.revision <= target));
    events.push(...page.events);
    assert.ok(page.nextRevision > cursor || !page.hasMore);
    cursor = page.nextRevision;
    if (!page.hasMore) {
      assert.equal(cursor, target);
      assert.equal(new Set(events.map((event) => event.eventId)).size, events.length);
      return { events, revision: cursor };
    }
  }
}

export async function runPythonHostScenario(scratchParent = tmpdir()): Promise<void> {
  if (process.platform === "win32") throw new Error("Python Host E2E currently requires Unix sockets");
  const root = await mkdtemp(join(scratchParent, "ph-"));
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  let provider: Awaited<ReturnType<typeof startProviderFixture>> | undefined;
  try {
    const project = join(root, "project");
    await mkdir(project);
    await writeFile(join(project, "README.md"), "hello from the Python Host\n", "utf8");
    await writeFile(join(project, "fixture.py"), "fixture search result\n", "utf8");
    await writeFile(join(root, "private.txt"), "must remain outside the project", "utf8");
    await symlink(join(root, "private.txt"), join(project, "outside-link"));
    host = await startHost(root, { PI_PYTHON_HOST_TEST_FAIL_COMMIT_ONCE: "1" });
    const { client } = host;
    assert.equal((await client.health()).status, "SERVING");
    assert.equal((await client.handshake("electron-main")).serverPrincipal, "python-host");
    await assert.rejects(client.handshake("plugin"), hasCode(7));
    const unauthorized = new PythonHostClient({ ...host.options, authToken: "0".repeat(64) });
    try {
      await assert.rejects(unauthorized.createSession(project, "unauthorized"), hasCode(16));
      await assert.rejects(unauthorized.revokeCapability("unknown", project, "unknown"), hasCode(16));
    } finally {
      unauthorized.close();
    }
    await assert.rejects(client.createSession(join(root, "missing"), "invalid"), hasCode(3));
    await symlink(project, join(root, "project-alias"));

    provider = await startProviderFixture();
    const turnSession = await client.createSession(project, "no-tool root turn");
    const runtimeEvents: Array<{ turnId?: string; event: Record<string, unknown> }> = [];
    const turnAgent = new PythonHostAgent({
      client,
      onEvent: (event) => runtimeEvents.push(event),
    });
    let commitFailure: unknown;
    try {
      await turnAgent.runTurn({
        sessionId: turnSession.id,
        content: "complete the deterministic no-tool turn",
        provider: provider.provider,
        projectPath: project,
      });
    } catch (error) {
      commitFailure = error;
    }
    assert.ok(commitFailure && typeof commitFailure === "object" && "proposal" in commitFailure, String(commitFailure));
    assert.equal((commitFailure as { code?: number }).code, 13);
    const proposal = (commitFailure as { proposal: Parameters<typeof turnAgent.commitProposal>[0] }).proposal;
    const retried = await turnAgent.commitProposal(proposal);
    assert.equal(retried.status, "completed");
    assert.ok(retried.usageJson?.includes("totalTokens"));
    assert.ok(retried.notificationJson?.includes(proposal.turnId));
    const committedTurn = await client.getTurn(proposal.turnId);
    assert.equal(committedTurn.resultHash, retried.resultHash);
    assert.ok(runtimeEvents.some((event) =>
      event.turnId === proposal.turnId && event.event.type === "message_update" &&
      String(event.event.deltaText ?? "").includes("response"),
    ));
    const successSession = await turnAgent.getSession(turnSession.id);
    const successMessages = (successSession.messages ?? []) as Array<Record<string, unknown>>;
    assert.ok(successMessages.some((message) => message.role === "user"));
    assert.ok(successMessages.some((message) => message.role === "assistant" && message.content === "fixture response"));
    const turnSnapshot = await client.getSnapshot(turnSession.id);
    assert.ok(turnSnapshot.events.some((event) => event.type === "turn.completed" && event.terminal));
    assert.ok(provider.requests.length >= 1);

    const readSession = await client.createSession(project, "runtime read turn");
    const deniedRead = await turnAgent.runTurn({
      sessionId: readSession.id,
      content: "read through Python Host",
      provider: provider.provider,
      projectPath: project,
    });
    assert.equal(deniedRead.result.status, "completed");
    assert.ok(deniedRead.events.some((event) => event.event.type === "tool_end" && event.event.isError === true));
    const readGrant = await client.grantCapability(readSession.id, project, "runtime-read");
    const grantedRead = await turnAgent.runTurn({
      sessionId: readSession.id,
      content: "read through Python Host",
      provider: provider.provider,
      projectPath: project,
    });
    assert.equal(grantedRead.result.status, "completed");
    assert.ok(grantedRead.events.some((event) => event.event.type === "tool_end" && event.event.isError !== true));
    const readSnapshot = await client.getSnapshot(readSession.id);
    const readAudit = readSnapshot.events
      .filter((event) => event.type === "audit.read")
      .map((event) => JSON.parse(event.payloadJson) as Record<string, unknown>);
    assert.ok(readAudit.some((event) => event.principal === "agent-runtime" && event.decision === "denied"));
    assert.ok(readAudit.some((event) => event.principal === "agent-runtime" && event.outcome === "succeeded"));

    const searchSession = await client.createSession(project, "runtime search tools");
    await client.grantCapability(searchSession.id, project, "runtime-search");
    for (const prompt of ["glob search through Python Host", "grep search through Python Host"]) {
      const searched = await turnAgent.runTurn({ sessionId: searchSession.id, content: prompt,
        provider: provider.provider, projectPath: project });
      assert.equal(searched.result.status, "completed");
      assert.ok(searched.events.some((event) => event.event.type === "tool_end" && event.event.isError !== true));
    }
    const searchSnapshot = await client.getSnapshot(searchSession.id);
    const searchAudit = searchSnapshot.events.filter((event) => event.type === "audit.read")
      .map((event) => JSON.parse(event.payloadJson) as Record<string, unknown>);
    assert.ok(searchAudit.some((event) => event.toolName === "Glob" && event.outcome === "succeeded"));
    assert.ok(searchAudit.some((event) => event.toolName === "Grep" && event.outcome === "succeeded"));
    const revokedRead = await client.revokeCapability(readSession.id, project, readGrant.id);
    assert.equal(revokedRead.revoked, true);
    const staleAdmission = await client.beginTurn(readSession.id, 44, "electron-main", "stale-read");
    await assert.rejects(
      client.executeRead(readSession.id, "stale-read-call", "README.md", "stale-read-call", {
        ...staleAdmission,
        owner: "stale-runtime",
      }),
      hasCode(9),
    );

    const failedTurn = await turnAgent.runTurn({
      sessionId: turnSession.id,
      content: "provider failure",
      provider: provider.provider,
      projectPath: project,
    });
    assert.equal(failedTurn.result.status, "error");
    assert.ok(failedTurn.result.errorCode);
    assert.ok(failedTurn.events.some((event) => event.event.type === "error"));
    const failedSnapshot = await client.getSnapshot(turnSession.id, turnSnapshot.eventRevision);
    assert.ok(failedSnapshot.events.some((event) => event.type === "turn.failed" && event.terminal));
    const finalSession = await turnAgent.getSession(turnSession.id);
    assert.ok((finalSession.messages ?? []).some((message) => JSON.stringify(message).includes("provider failure")));

    const cancelledSession = await client.createSession(project, "runtime cancellation");
    const cancelledRun = turnAgent.runTurn({
      sessionId: cancelledSession.id,
      content: "cancel this deterministic turn",
      provider: provider.provider,
      projectPath: project,
    });
    await waitFor(
      () => Boolean(turnAgent.activeTurn(cancelledSession.id)),
      "Python Host Agent did not expose the active turn",
    );
    const cancellationAdmission = turnAgent.activeTurn(cancelledSession.id);
    assert.ok(cancellationAdmission);
    await waitFor(
      () => provider?.requests.some((request) =>
        String((request.messages as Array<{ content?: unknown }> | undefined)?.at(-1)?.content ?? "")
          .includes("cancel this deterministic turn"),
      ) ?? false,
      "provider fixture did not receive the cancellable turn",
    );
    const runtimeCancellation = await turnAgent.cancelTurn({
      turnId: cancellationAdmission.turnId,
      sessionId: cancelledSession.id,
      leaseToken: cancellationAdmission.leaseToken,
      idempotencyKey: "runtime-cancel",
    });
    assert.equal(runtimeCancellation.status, "cancellation_requested");
    const cancelledResult = await cancelledRun;
    assert.equal(cancelledResult.result.status, "cancelled");
    assert.equal((await client.getTurn(cancellationAdmission.turnId)).status, "cancelled");

    const delegatedSession = await client.createSession(project, "delegated read");
    await client.grantCapability(delegatedSession.id, project);
    const sessionsBeforeTask = (await client.listSessions()).sessions.length;
    const delegated = await turnAgent.runTurn({
      sessionId: delegatedSession.id, content: "delegate fixture normal",
      provider: provider.provider, projectPath: project,
    });
    assert.equal(delegated.result.status, "completed");
    const delegatedSnapshot = await client.getSnapshot(delegatedSession.id);
    assert.equal(delegatedSnapshot.tasks.length, 1, JSON.stringify(delegated.events.filter(
      (event) => event.event.type === "tool_end",
    ).map((event) => event.event.result)));
    const completedTask = delegatedSnapshot.tasks[0];
    assert.equal(completedTask.status, "completed");
    assert.equal(completedTask.turnId, delegated.admission.turnId);
    assert.equal(completedTask.leaseToken, "");
    assert.equal((await client.listSessions()).sessions.length, sessionsBeforeTask);
    const delegatedMessages = (await turnAgent.getSession(delegatedSession.id)).messages as Array<Record<string, unknown>>;
    assert.ok(delegatedMessages.some((row) => row.toolName === "Read" && row.parentToolCallId === completedTask.parentToolCallId &&
      JSON.stringify(row.toolResult).includes("hello from the Python Host")),
    JSON.stringify(delegatedMessages.filter((row) => row.role === "tool")));
    assert.ok(delegatedMessages.some((row) => row.toolName === "Task" && JSON.stringify(row.toolResult).includes('"status":"completed"')));
    assert.ok(delegatedMessages.some((row) => row.toolName === "TaskWait" && JSON.stringify(row.toolResult).includes("fixture response")));
    assert.ok(delegatedSnapshot.events.some((event) => event.type === "task.completed" && event.terminal));
    const failedChild = await turnAgent.runTurn({
      sessionId: delegatedSession.id, content: "delegate fixture child failure",
      provider: provider.provider, projectPath: project,
    });
    assert.equal(failedChild.result.status, "completed");
    assert.equal((await client.getSnapshot(delegatedSession.id)).tasks.at(-1)?.status, "error");

    const limitedChild = await turnAgent.runTurn({
      sessionId: delegatedSession.id, content: "delegate fixture admission limit",
      provider: provider.provider, projectPath: project,
    });
    assert.equal(limitedChild.result.status, "completed");
    assert.ok(limitedChild.events.some((event) => event.event.type === "tool_end" && JSON.stringify(event.event.result).includes("TASK_LIMIT")));
    assert.equal((await client.getSnapshot(delegatedSession.id)).tasks.filter((task) => task.turnId === limitedChild.admission.turnId).length, 1);

    const delegatedCancellation = turnAgent.runTurn({
      sessionId: delegatedSession.id, content: "delegate fixture child cancellation",
      provider: provider.provider, projectPath: project,
    });
    await waitFor(() => provider?.requests.some((request) =>
      JSON.stringify(request).includes("read through Python Host child cancel after partial") &&
      (request.messages as Array<{ role: string }>).some((message) => message.role === "tool")) ?? false,
      "delegated child did not reach its actual Read result");
    const childCancellationAdmission = turnAgent.activeTurn(delegatedSession.id);
    assert.ok(childCancellationAdmission);
    await turnAgent.cancelTurn({ sessionId: delegatedSession.id, turnId: childCancellationAdmission.turnId });
    assert.equal((await delegatedCancellation).result.status, "cancelled");
    assert.equal((await client.getSnapshot(delegatedSession.id)).tasks.at(-1)?.status, "cancelled");
    await waitFor(() => provider?.activeRequests() === 0, "cancel left a provider stream alive");

    await provider.close();
    provider = undefined;

    const queueSession = await client.createSession(project, "queue cancellation");
    const active = await client.beginTurn(queueSession.id, 12, "electron-main", "first", "begin-first");
    const queued = await client.enqueueTurn(
      queueSession.id, 12, "electron-main", "second", "enqueue-second",
    );
    const nextQueued = await client.enqueueTurn(
      queueSession.id, 12, "electron-main", "third", "enqueue-third",
    );
    assert.equal(active.status, "running");
    assert.equal(queued.status, "queued");
    assert.equal(queued.queuePosition, 1);
    assert.equal(nextQueued.queuePosition, 2);

    const queuedCancellation = await client.cancelTurn({
      turnId: queued.turnId,
      sessionId: queueSession.id,
      runtimeGeneration: 12,
      owner: "electron-main",
      idempotencyKey: "cancel-second",
    });
    assert.equal(queuedCancellation.status, "cancelled");
    assert.equal(queuedCancellation.cancellationRequested, false);
    assert.deepEqual(
      await client.cancelTurn({
        turnId: queued.turnId,
        sessionId: queueSession.id,
        runtimeGeneration: 12,
        owner: "electron-main",
        idempotencyKey: "cancel-second",
      }),
      queuedCancellation,
    );

    const activeCancellation = await client.cancelTurn({
      turnId: active.turnId,
      sessionId: queueSession.id,
      runtimeGeneration: 12,
      owner: "electron-main",
      leaseToken: active.leaseToken,
      idempotencyKey: "cancel-first",
    });
    assert.equal(activeCancellation.status, "cancellation_requested");
    assert.equal(activeCancellation.cancellationRequested, true);
    await client.commitTurnResult({
      turnId: active.turnId,
      sessionId: queueSession.id,
      taskId: active.taskId,
      runtimeGeneration: 12,
      owner: "electron-main",
      leaseToken: active.leaseToken,
      status: "cancelled",
      messages: [
        { id: "queue-user-1", role: "user", content: "stop first", status: "complete" },
        { id: "queue-assistant-1", role: "assistant", content: "stopped", status: "error" },
      ],
      errorCode: "USER_CANCELLED",
    });

    const startedNext = await client.startNextTurn({
      sessionId: queueSession.id,
      runtimeGeneration: 12,
      owner: "electron-main",
      idempotencyKey: "start-third",
    });
    assert.equal(startedNext.turnId, nextQueued.turnId);
    assert.equal(startedNext.status, "running");
    assert.deepEqual(
      await client.startNextTurn({
        sessionId: queueSession.id,
        runtimeGeneration: 12,
        owner: "electron-main",
        idempotencyKey: "start-third",
      }),
      startedNext,
    );
    await client.cancelTurn({
      turnId: startedNext.turnId,
      sessionId: queueSession.id,
      runtimeGeneration: 12,
      owner: "electron-main",
      leaseToken: startedNext.leaseToken,
      idempotencyKey: "cancel-third",
    });
    await assert.rejects(
      client.commitTurnResult({
        turnId: startedNext.turnId,
        sessionId: queueSession.id,
        taskId: startedNext.taskId,
        runtimeGeneration: 12,
        owner: "electron-main",
        leaseToken: startedNext.leaseToken,
        status: "completed",
        messages: [
          { id: "late-user", role: "user", content: "late", status: "complete" },
          { id: "late-assistant", role: "assistant", content: "late", status: "complete" },
        ],
      }),
      hasCode(9),
    );
    const canceledNext = await client.commitTurnResult({
      turnId: startedNext.turnId,
      sessionId: queueSession.id,
      taskId: startedNext.taskId,
      runtimeGeneration: 12,
      owner: "electron-main",
      leaseToken: startedNext.leaseToken,
      status: "cancelled",
      messages: [
        { id: "queue-user-3", role: "user", content: "stop third", status: "complete" },
        { id: "queue-assistant-3", role: "assistant", content: "stopped", status: "error" },
      ],
      errorCode: "USER_CANCELLED",
    });
    assert.equal(canceledNext.status, "cancelled");
    const queueSnapshot = await client.getSnapshot(queueSession.id);
    assert.deepEqual(
      Object.fromEntries(queueSnapshot.turns.map((turn) => [turn.turnId, turn.status])),
      {
        [active.turnId]: "cancelled",
        [queued.turnId]: "cancelled",
        [nextQueued.turnId]: "cancelled",
      },
    );

    // Discard the response as if transport delivery was lost after commit.
    await client.createSession(project, "vertical slice", "create-session").then(() => undefined);
    const sessions = await Promise.all(Array.from({ length: 4 }, () =>
      client.createSession(join(root, "project-alias"), "vertical slice", "create-session"),
    ));
    const session = sessions[0];
    assert.ok(sessions.every((retry) => JSON.stringify(retry) === JSON.stringify(session)));
    await assert.rejects(client.createSession(project, "different", "create-session"), hasCode(6));
    await assert.rejects(client.createSession(root, "vertical slice", "create-session"), hasCode(6));
    await assert.rejects(client.executeRead(session.id, "denied", "README.md", "denied"), hasCode(7));
    await assert.rejects(client.grantCapability(session.id, root), hasCode(7));
    await client.grantCapability(session.id, project, "grant-read").then(() => undefined);
    const grants = await Promise.all(Array.from({ length: 4 }, () =>
      client.grantCapability(session.id, join(root, "project-alias"), "grant-read"),
    ));
    const grant = grants[0];
    assert.ok(grants.every((retry) => JSON.stringify(retry) === JSON.stringify(grant)));
    await assert.rejects(client.grantCapability(session.id, project, "create-session"), hasCode(6));
    const other = await client.createSession(project, "legacy caller");
    await assert.rejects(client.grantCapability(other.id, project, "grant-read"), hasCode(6));
    await assert.rejects(client.executeRead(other.id, "unapproved", "README.md", "unapproved"), hasCode(7));
    await assert.rejects(client.executeRead(session.id, "escape", "outside-link", "escape"), hasCode(7));

    const first = await client.executeRead(session.id, "call-1", "README.md", "idem-1");
    const retries = await Promise.all(
      Array.from({ length: 4 }, () => client.executeRead(session.id, "call-1", "README.md", "idem-1")),
    );
    assert.ok(retries.every((retry) => JSON.stringify(retry) === JSON.stringify(first)));
    assert.equal(first.content[0].text, "hello from the Python Host\n");
    await assert.rejects(client.executeRead(session.id, "different-call", "README.md", "idem-1"), hasCode(6));
    const snapshot = await client.getSnapshot(session.id);
    assert.deepEqual(snapshot.events.map((event) => event.type), [
      "session.created", "audit.read", "audit.capability.denied", "capability.granted",
      "audit.read", "audit.read", "tool.succeeded", "audit.read",
    ]);
    assert.equal(snapshot.session.id, session.id);
    assert.ok(snapshot.eventRevision > first.eventRevision);
    assert.equal((await nextEvent(client, session.id, 0)).type, "session.created");
    const pendingEvent = nextEvent(client, session.id, snapshot.eventRevision, "tool.succeeded");
    const next = await client.executeRead(session.id, "call-2", "README.md", "idem-2");
    const event = await pendingEvent;
    assert.equal(event.revision, next.eventRevision);
    assert.equal(event.type, "tool.succeeded");

    // Create enough committed events to exercise bounded subscriptions and pinned recovery.
    const unrelated = await client.createSession(project, "filtered revision gaps");
    for (let index = 0; index < 520; index++) {
      await client.executeRead(session.id, `recovery-${index}`, "README.md", `recovery-${index}`);
      if (index % 64 === 0) await client.createSession(project, `unrelated-${index}`);
    }
    const stale = client.subscribeEvents(session.id, snapshot.eventRevision);
    const overflow = new Promise<number>((resolveStatus, reject) => {
      const timeout = setTimeout(() => { stale.cancel(); reject(new Error("Overflow did not terminate")); }, 3_000);
      stale.on("error", () => {});
      stale.once("status", (status) => { clearTimeout(timeout); resolveStatus(status.code); });
      stale.resume();
    });
    assert.equal(await overflow, 8);
    assert.equal((await nextEvent(client, unrelated.id, 0)).type, "session.created");
    const page = await client.getSnapshot(session.id, snapshot.eventRevision);
    assert.ok(page.hasMore);
    const late = await client.executeRead(session.id, "after-snapshot", "README.md", "after-snapshot");
    const pinnedEvents = [...page.events];
    let cursor = page.nextRevision;
    while (cursor < page.eventRevision) {
      const more = await client.getSnapshot(session.id, cursor, page.eventRevision);
      assert.equal(more.eventRevision, page.eventRevision);
      pinnedEvents.push(...more.events);
      assert.ok(more.nextRevision > cursor);
      cursor = more.nextRevision;
    }
    assert.ok(pinnedEvents.length > 1_000);
    assert.equal(new Set(pinnedEvents.map((item) => item.eventId)).size, pinnedEvents.length);
    assert.equal(pinnedEvents.at(-1)?.type, "tool.succeeded");
    assert.equal(
      (await nextEvent(client, session.id, page.eventRevision, "tool.succeeded")).revision,
      late.eventRevision,
    );

    await assert.rejects(client.executeRead(other.id, "foreign", "README.md", "foreign"), hasCode(7));
    await assert.rejects(client.revokeCapability(other.id, project, grant.id), hasCode(7));
    await assert.rejects(client.revokeCapability(session.id, root, grant.id), hasCode(7));
    const revoked = await client.revokeCapability(session.id, project, grant.id);
    assert.equal(revoked.revoked, true);
    const revisionAfterRevoke = (await client.getSnapshot(session.id)).eventRevision;
    assert.deepEqual(await client.revokeCapability(session.id, project, grant.id), revoked);
    assert.equal((await client.getSnapshot(session.id)).eventRevision, revisionAfterRevoke);
    await assert.rejects(client.executeRead(session.id, "revoked", "README.md", "revoked"), hasCode(7));

    const beforeRestart = await replaySnapshot(client, session.id, snapshot.eventRevision);
    const audit = beforeRestart.events.filter((row) =>
      row.type === "audit.read" || row.type === "audit.capability.denied" || row.type === "capability.revoked",
    );
    const payloads = audit.map((row) => JSON.parse(row.payloadJson) as Record<string, unknown>);
    assert.ok(payloads.some((row) => row.decision === "allowed" && row.outcome === "succeeded"));
    assert.ok(payloads.some((row) => row.decision === "allowed" && row.outcome === "revoked"));
    assert.ok(payloads.some((row) => row.decision === "denied" && row.outcome === "denied"));
    assert.ok(payloads.every((row) => row.principal === "electron-main" && row.sessionId === session.id));
    assert.ok(audit.every((row) => Buffer.byteLength(row.payloadJson) < 2048));
    for (const secret of [host.options.authToken, "hello from the Python Host", "README.md", project]) {
      assert.ok(!JSON.stringify(payloads).includes(secret));
    }
    const foreignSnapshot = await client.getSnapshot(other.id);
    assert.ok(foreignSnapshot.events.every((row) => row.sessionId === other.id));
    assert.ok(!JSON.stringify(foreignSnapshot.events).includes(grant.id));

    const oldToken = host.options.authToken;
    assert.equal((await host.stop()).code, 0);
    host = undefined;
    await writeFile(join(project, "README.md"), "changed after restart", "utf8");
    host = await startHost(root);
    const staleClient = new PythonHostClient({ ...host.options, authToken: oldToken });
    try {
      await assert.rejects(staleClient.getSession(session.id), hasCode(16));
    } finally {
      staleClient.close();
    }
    assert.equal((await host.client.getSession(session.id)).title, session.title);
    assert.deepEqual(await host.client.createSession(project, "vertical slice", "create-session"), session);
    assert.deepEqual(await host.client.grantCapability(session.id, project, "grant-read"), grant);
    assert.deepEqual(await host.client.executeRead(session.id, "call-1", "README.md", "idem-1"), first);
    assert.deepEqual((await host.client.revokeCapability(session.id, project, grant.id)), revoked);
    const recovered = await replaySnapshot(host.client, session.id, snapshot.eventRevision);
    assert.deepEqual(recovered.events, beforeRestart.events);
    await assert.rejects(host.client.executeRead(session.id, "restart-denied", "README.md", "restart-denied"), hasCode(7));
    const live = nextEvent(host.client, session.id, recovered.revision, "tool.succeeded");
    await host.client.grantCapability(session.id, project);
    const liveResult = await host.client.executeRead(session.id, "reconnected", "README.md", "reconnected");
    assert.equal((await live).revision, liveResult.eventRevision);

    const restartQueueSession = await host.client.createSession(project, "queue restart");
    const restartActive = await host.client.beginTurn(restartQueueSession.id, 13);
    const restartQueued = await host.client.enqueueTurn(
      restartQueueSession.id, 13, "electron-main", "queued",
    );
    const restartTask = await host.client.beginTask(restartActive, "restart-child", "restart-call");
    provider = await startProviderFixture();
    const restartRuntimeSession = await host.client.createSession(project, "running child restart");
    await host.client.grantCapability(restartRuntimeSession.id, project);
    const restartAgent = new PythonHostAgent({ client: host.client, runtimeGeneration: 13 });
    const runningAtRestart = restartAgent.runTurn({
      sessionId: restartRuntimeSession.id, content: "delegate fixture child cancellation",
      provider: provider.provider, projectPath: project,
    }).then(() => "committed", () => "fenced");
    let runningTaskId: string;
    try {
      await waitFor(() => provider?.requests.some((request) =>
        JSON.stringify(request).includes("read through Python Host child cancel after partial") &&
        (request.messages as Array<{ role: string }>).some((message) => message.role === "tool")) ?? false,
      "restart child did not reach its actual Read result");
      const tasksAtRestart = (await host.client.getSnapshot(restartRuntimeSession.id)).tasks;
      assert.equal(tasksAtRestart.length, 1);
      assert.equal(tasksAtRestart[0].status, "running");
      runningTaskId = tasksAtRestart[0].taskId;
      assert.equal((await host.stop()).code, 0);
      host = undefined;
    } finally {
      // The owning supervisor disposes its actual Runtime when the Host exits.
      await restartAgent.dispose();
    }
    assert.equal(await runningAtRestart, "fenced");
    await waitFor(() => provider?.activeRequests() === 0, "restart left a child provider stream alive");
    await provider.close();
    provider = undefined;
    host = await startHost(root);
    assert.equal((await host.client.getSnapshot(restartRuntimeSession.id)).tasks
      .find((task) => task.taskId === runningTaskId)?.status, "interrupted");
    assert.equal((await host.client.getTask(restartQueueSession.id, restartTask.taskId)).status, "interrupted");
    await assert.rejects(host.client.commitTaskResult(restartTask, "completed", "stale child"), hasCode(9));
    await assert.rejects(host.client.executeRead(restartQueueSession.id, "stale-child", "README.md", "stale-child", restartTask), hasCode(9));
    assert.equal((await host.client.getTurn(restartActive.turnId)).status, "interrupted");
    assert.equal((await host.client.getTurn(restartQueued.turnId)).status, "queued");
    const explicitlyStarted = await host.client.startNextTurn({
      sessionId: restartQueueSession.id,
      runtimeGeneration: 13,
    });
    assert.equal(explicitlyStarted.turnId, restartQueued.turnId);
    await host.client.cancelTurn({
      turnId: explicitlyStarted.turnId,
      sessionId: restartQueueSession.id,
      runtimeGeneration: 13,
      leaseToken: explicitlyStarted.leaseToken,
    });
    await host.client.commitTurnResult({
      turnId: explicitlyStarted.turnId,
      sessionId: restartQueueSession.id,
      taskId: explicitlyStarted.taskId,
      runtimeGeneration: 13,
      owner: "electron-main",
      leaseToken: explicitlyStarted.leaseToken,
      status: "cancelled",
      messages: [
        { id: "restart-user", role: "user", content: "stop", status: "complete" },
        { id: "restart-assistant", role: "assistant", content: "stopped", status: "error" },
      ],
      errorCode: "USER_CANCELLED",
    });
    assert.equal((await host.stop()).code, 0);
    host = undefined;
  } finally {
    if (provider) await provider.close();
    if (host) await host.stop();
    await rm(root, { recursive: true, force: true });
  }
}
