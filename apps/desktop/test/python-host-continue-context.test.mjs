import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PythonHostClient } = await import("../electron/main/python-host-client.ts");
const { PythonHostProcess } = await import("../electron/main/python-host-process.ts");
const { PythonHostAgent } = await import("../electron/main/python-host-agent.ts");
const { PythonReadTurn } = await import("../electron/main/python-read-turn.ts");
const { AgentSidecar } = await import("../electron/main/agent-sidecar.ts");

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const pythonBin = join(repoRoot, "apps/python-host/.venv/bin/python");
const protoPath = join(repoRoot, "packages/host-protocol/proto/agent_host/v1/host.proto");
const pythonCwd = join(repoRoot, "apps/python-host");

async function startHost(root, clockFile) {
  const entry = clockFile ? ["-c", `
from functools import partial
from pathlib import Path
from pi_host import server
import sys
clock = Path(sys.argv.pop(1))
server.HostStore = partial(server.HostStore, now_ms=lambda: int(clock.read_text()))
server.main()
`, clockFile] : ["-m", "pi_host.server"];
  const authToken = randomBytes(32).toString("hex");
  const child = spawn(
    pythonBin,
    [...entry, "--socket", join(root, "host.sock"), "--db", join(root, "host.sqlite")],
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

function messageText(msg) {
  if (typeof msg?.content === "string") return msg.content;
  if (Array.isArray(msg?.content)) {
    return msg.content.map((c) => (typeof c === "string" ? c : c?.text ?? "")).join("");
  }
  return "";
}

async function startProviderFixture({ beforeFinish } = {}) {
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
    writeChunk({ choices: [{ index: 0, delta: { role: "assistant", content: `Echo ${requests.length}: OK` }, finish_reason: null }] });
    if (beforeFinish) await beforeFinish;
    writeChunk({
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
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

test("Python Host startup rejects either missing required capability and can restart with a matching Host", { timeout: 15_000 }, async (t) => {
  const root = await mkdtemp("/tmp/ph-capabilities-");
  const host = new PythonHostProcess({ dataDir: root });
  const handshake = PythonHostClient.prototype.handshake;
  try {
    for (const missing of ["turn.durable-prompt", "sessions.history-window"]) {
      const mocked = t.mock.method(PythonHostClient.prototype, "handshake", async function (...args) {
        const result = await handshake.apply(this, args);
        return { ...result, capabilities: result.capabilities.filter((value) => value !== missing) };
      });
      await assert.rejects(host.start(), new RegExp(`matching Python Host.*${missing}`));
      assert.equal(host.getClient(), null);
      assert.equal(host.isAvailable(), false);
      mocked.mock.restore();
    }
    const client = await host.start();
    assert.equal(host.isAvailable(), true);
    assert.equal((await client.createSession(root, "Matching Host")).title, "Matching Host");
  } finally {
    await host.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("Python prompt acceptance survives Host restart before sidecar dispatch", { timeout: 15_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "ph-admitted-prompt-"));
  let host;
  let readTurn;
  const dispatch = Promise.withResolvers();
  try {
    host = await startHost(root);
    const session = await host.client.createSession(root, "Interrupted prompt");
    const events = [];
    readTurn = new PythonReadTurn({
      client: host.client,
      emit: (event) => events.push(event),
      userMcp: { toolsForProject: () => dispatch.promise },
    });
    const { accepted, turnId } = await readTurn.prompt({
      sessionId: session.id, content: "  Preserve this prompt verbatim  ", messageId: "admitted-user",
    });
    assert.equal(accepted, true);
    const user = events.find((event) => event.event.type === "message_start").event.message;
    assert.equal(user.id, "admitted-user");
    assert.equal(user.content, "  Preserve this prompt verbatim  ");
    assert.deepEqual((await host.client.getSession(session.id)).messagesJson.map(JSON.parse), [user]);

    assert.equal((await host.stop()).code, 0);
    dispatch.reject(new Error("fixture stopped before dispatch"));
    await readTurn.dispose();
    host = await startHost(root);
    const reopened = new PythonReadTurn({ client: host.client, emit: () => {} });
    assert.equal((await host.client.getTurn(turnId)).status, "interrupted");
    assert.deepEqual((await reopened.getSession(session.id)).session.messages, [user]);
  } finally {
    dispatch.resolve([]);
    await readTurn?.dispose();
    await host?.stop();
    await rm(root, { recursive: true, force: true });
  }
});

for (const finishDiscoveryBeforeStopResponse of [true, false]) {
  test(finishDiscoveryBeforeStopResponse
    ? "Python Stop before Runtime dispatch settles without starting a provider request"
    : "Python Stop settles an undispatched Turn while discovery is still pending",
  { timeout: 15_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "ph-cancel-dispatch-"));
    const fixture = await startProviderFixture();
    const discovering = Promise.withResolvers();
    const finishDiscovery = Promise.withResolvers();
    const hostCancelled = Promise.withResolvers();
    const releaseCancel = Promise.withResolvers();
    const timedOut = Promise.withResolvers();
    void timedOut.promise.catch(() => {});
    const onTimeout = () => timedOut.reject(t.signal.reason);
    t.signal.addEventListener("abort", onTimeout, { once: true });
    const sidecarCall = AgentSidecar.prototype.call;
    const calls = t.mock.method(AgentSidecar.prototype, "call", function (...args) {
      return sidecarCall.apply(this, args);
    });
    let host;
    let run;
    let stop;
    try {
      host = await startHost(root);
      const { client } = host;
      const session = await client.createSession(root, "Stop before dispatch");
      const cancelTurn = client.cancelTurn.bind(client);
      t.mock.method(client, "cancelTurn", async (input) => {
        const result = await cancelTurn(input);
        hostCancelled.resolve(result);
        await releaseCancel.promise;
        return result;
      });
      const agent = new PythonHostAgent({ client, userMcp: {
        toolsForProject() {
          discovering.resolve();
          return finishDiscovery.promise;
        },
      } });
      run = agent.runTurn({
        sessionId: session.id, projectPath: root, content: "Do not send this prompt",
        provider: { id: "fixture", modelId: "fixture", baseUrl: fixture.baseUrl, authKind: "none", apiStyle: "openai-chat" },
      });
      void run.catch(() => {});
      await Promise.race([discovering.promise, run, timedOut.promise]);
      const { turnId } = agent.activeTurn(session.id);
      stop = agent.cancelTurn({ sessionId: session.id, turnId });
      void stop.catch(() => {});
      assert.equal((await Promise.race([hostCancelled.promise, stop, timedOut.promise])).status, "cancellation_requested");
      if (finishDiscoveryBeforeStopResponse) {
        finishDiscovery.resolve([]);
        await new Promise((resolve) => setImmediate(resolve));
      }
      releaseCancel.resolve();
      assert.equal((await Promise.race([run, timedOut.promise])).result.status, "cancelled");
      assert.equal((await Promise.race([stop, timedOut.promise])).status, "cancellation_requested");
      assert.equal((await client.getTurn(turnId)).status, "cancelled");
      assert.equal(agent.activeTurn(session.id), undefined);
      assert.ok(!calls.mock.calls.some(({ arguments: [method] }) => method === "agent.prompt"));
      assert.equal(fixture.requests.length, 0);
    } finally {
      t.signal.removeEventListener("abort", onTimeout);
      finishDiscovery.resolve([]);
      releaseCancel.resolve();
      await Promise.allSettled([run, stop]);
      await host?.stop();
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("Python Stop wins when Host cancellation is held at terminal settlement", { timeout: 15_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ph-cancel-terminal-"));
  const fixture = await startProviderFixture();
  const reachedDisposal = Promise.withResolvers();
  const finishDisposal = Promise.withResolvers();
  const hostCancelled = Promise.withResolvers();
  const releaseCancel = Promise.withResolvers();
  let host;
  let run;
  let stop;
  try {
    host = await startHost(root);
    const session = await host.client.createSession(root, "Cancel at completion");
    const agent = new PythonHostAgent({ client: host.client });
    const cancelTurn = host.client.cancelTurn.bind(host.client);
    t.mock.method(host.client, "cancelTurn", async (input) => {
      const result = await cancelTurn(input);
      hostCancelled.resolve(result);
      await releaseCancel.promise;
      return result;
    });
    const dispose = AgentSidecar.prototype.dispose;
    t.mock.method(AgentSidecar.prototype, "dispose", async function () {
      await dispose.call(this);
      reachedDisposal.resolve();
      await finishDisposal.promise;
    });
    run = agent.runTurn({
      sessionId: session.id, projectPath: root, content: "Complete while Stop is in flight",
      provider: { id: "fixture", modelId: "fixture", baseUrl: fixture.baseUrl, authKind: "none", apiStyle: "openai-chat" },
    });
    void run.catch(() => {});
    await reachedDisposal.promise;
    const active = agent.activeTurn(session.id);
    assert.ok(active);
    stop = agent.cancelTurn({ sessionId: session.id, turnId: active.turnId });
    void stop.catch(() => {});
    assert.equal((await hostCancelled.promise).status, "cancellation_requested");
    finishDisposal.resolve();
    // Let the finalizer reach the lease queue while the response is held.
    await new Promise((resolve) => setImmediate(resolve));
    releaseCancel.resolve();
    const turn = await run;
    assert.equal((await stop).status, "cancellation_requested");
    assert.equal(turn.result.status, "cancelled");
    assert.equal((await host.client.getTurn(active.turnId)).status, "cancelled");
    assert.equal(agent.activeTurn(session.id), undefined);
  } finally {
    finishDisposal.resolve();
    releaseCancel.resolve();
    await Promise.allSettled([run, stop]);
    await host?.stop();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
});

for (const stopDuringRenewal of [false, true]) {
  test(stopDuringRenewal
    ? "Python Stop waits for a rotated lease during runtime drain"
    : "Python Turn keeps its lease through a delayed runtime drain", { timeout: 15_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "ph-drain-"));
    const clockFile = join(root, "clock");
    const fixture = await startProviderFixture();
    const draining = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const renewed = Promise.withResolvers();
    let host;
    let run;
    let stop;
    const releaseRenewal = Promise.withResolvers();
    let leaseTimer;
    let now = Date.now();
    try {
      await writeFile(clockFile, String(now));
      host = await startHost(root, clockFile);
      const session = await host.client.createSession(root, "Delayed drain");
      const agent = new PythonHostAgent({ client: host.client });
      const dispose = AgentSidecar.prototype.dispose;
      t.mock.method(AgentSidecar.prototype, "dispose", async function () {
        draining.resolve();
        await finish.promise;
        await dispose.call(this);
      });
      const originalSetTimeout = globalThis.setTimeout;
      const originalClearTimeout = globalThis.clearTimeout;
      let leaseCallback;
      t.mock.method(Date, "now", () => now);
      t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
        if (delay !== 10_000 || leaseTimer) return originalSetTimeout(callback, delay, ...args);
        leaseCallback = () => callback(...args);
        leaseTimer = originalSetTimeout(() => {}, 60_000);
        return leaseTimer;
      });
      t.mock.method(globalThis, "clearTimeout", (timer) => {
        if (timer === leaseTimer) leaseCallback = undefined;
        originalClearTimeout(timer);
      });
      const renew = host.client.renewTurnLease.bind(host.client);
      t.mock.method(host.client, "renewTurnLease", async (lease) => {
        const result = await renew(lease);
        renewed.resolve(result);
        if (stopDuringRenewal) await releaseRenewal.promise;
        return result;
      });
      run = agent.runTurn({
        sessionId: session.id, projectPath: root, content: "Finish after a long drain",
        provider: { id: "fixture", modelId: "fixture", baseUrl: fixture.baseUrl, authKind: "none", apiStyle: "openai-chat" },
      });
      void run.catch(() => {});
      await draining.promise;
      const originalExpiry = agent.activeTurn(session.id).leaseExpiresAtMs;
      assert.equal(typeof leaseCallback, "function", "drain must not clear the renewal timer");
      now = originalExpiry - 1;
      await writeFile(clockFile, String(now));
      leaseCallback();
      const lease = await renewed.promise;
      now = originalExpiry + 1;
      await writeFile(clockFile, String(now));
      assert.ok(now < lease.leaseExpiresAtMs, "the old lease would already be expired");
      if (stopDuringRenewal) {
        const active = agent.activeTurn(session.id);
        const cancel = host.client.cancelTurn.bind(host.client);
        t.mock.method(host.client, "cancelTurn", (request) => {
          assert.ok(request.leaseToken === lease.leaseToken, "Stop must use the token already rotated by Host");
          return cancel(request);
        });
        stop = agent.cancelTurn({ sessionId: session.id, turnId: active.turnId });
        void stop.catch(() => {});
        // Let Stop enter its queue while Main has not received the new token.
        await new Promise((resolve) => setImmediate(resolve));
        releaseRenewal.resolve();
        finish.resolve();
        assert.equal((await stop).status, "cancellation_requested");
      } else {
        finish.resolve();
      }
      const { result, admission } = await run;
      const expectedStatus = stopDuringRenewal ? "cancelled" : "completed";
      assert.equal(result.status, expectedStatus);
      assert.equal((await host.client.getTurn(admission.turnId)).status, expectedStatus);
    } finally {
      finish.resolve();
      clearTimeout(leaseTimer);
      releaseRenewal.resolve();
      await Promise.allSettled([run, stop]);
      await host?.stop();
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

for (const outcome of ["renewed", "task renewed", "cancelled", "unknown"]) {
  test(`Python workspace admission handles ${outcome} without replaying a side effect`, { timeout: 15_000 }, async (t) => {
    const taskId = outcome === "task renewed" ? "lease-race-task" : undefined;
    const root = await mkdtemp(join(tmpdir(), "ph-tool-renewal-"));
    const clockFile = join(root, "clock");
    const accepted = Promise.withResolvers();
    const attempted = Promise.withResolvers();
    const rejected = Promise.withResolvers();
    const renewed = Promise.withResolvers();
    const allowAdmission = Promise.withResolvers();
    const allowResult = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const fixture = await startProviderFixture({ beforeFinish: finish.promise });
    const now = Date.now();
    let host;
    let run;
    let tool;
    let leaseTimer;
    t.signal.addEventListener("abort", () => {
      for (const deferred of [accepted, attempted, rejected, renewed]) deferred.resolve();
    }, { once: true });
    try {
      await writeFile(clockFile, String(now));
      host = await startHost(root, clockFile);
      const session = await host.client.createSession(root, "Renew during workspace admission");
      let approvals = 0;
      const agent = new PythonHostAgent({ client: host.client, beforeTool: async () => { approvals++; } });
      await host.client.grantCapability(session.id, root, undefined, "shell");
      const setTimeoutNormally = globalThis.setTimeout;
      let renewNow;
      t.mock.method(Date, "now", () => now);
      t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
        if (delay !== 10_000 || leaseTimer) return setTimeoutNormally(callback, delay, ...args);
        renewNow = () => callback(...args);
        leaseTimer = setTimeoutNormally(() => {}, 60_000);
        return leaseTimer;
      });
      const observeRenewal = (renew) => async (lease) => {
        const result = await renew(lease);
        renewed.resolve(result);
        return result;
      };
      const renewalMethod = taskId ? "renewTaskLease" : "renewTurnLease";
      t.mock.method(host.client, renewalMethod, observeRenewal(host.client[renewalMethod].bind(host.client)));
      const execute = host.client.executeBash.bind(host.client);
      let calls = 0;
      t.mock.method(host.client, "executeBash", async (id, callId, args, key, lease, signal) => {
        const sentLease = { ...lease };
        assert.equal(callId, "lease-race-tool");
        assert.equal(key, callId);
        if (++calls > 1) return execute(id, callId, args, key, sentLease, signal);
        if (outcome === "unknown") {
          // Host executes once, but its successful response never reaches Main.
          await execute(id, callId, args, key, sentLease, signal);
          attempted.resolve(sentLease.leaseToken);
          await allowResult.promise;
          throw Object.assign(new Error("Transport lost after execution"), { code: 14 });
        }
        attempted.resolve(sentLease.leaseToken);
        await allowAdmission.promise;
        try {
          return await execute(id, callId, args, key, sentLease, signal);
        } catch (error) {
          rejected.resolve({ code: error.code, details: error.details });
          await allowResult.promise;
          throw error;
        }
      });
      run = agent.runTurn({
        sessionId: session.id, projectPath: root, content: "Check a workspace tool during renewal",
        provider: { id: "fixture", modelId: "fixture", baseUrl: fixture.baseUrl, authKind: "none", apiStyle: "openai-chat" },
        onAccepted: accepted.resolve,
      });
      void run.catch(accepted.reject);
      const admission = await accepted.promise;
      const link = agent.createHostLink({ sessionId: session.id, projectPath: root }, session, admission);
      const scope = {
        sessionId: session.id, turnId: admission.turnId, taskId,
        toolCallId: "lease-race-tool",
        ...(taskId ? { agentName: "reader", permissionScope: "inherit" } : {}),
      };
      if (taskId) await link.call("tasks.begin", { ...scope, parentToolCallId: "delegate" });
      const marker = join(root, "tool-effect.txt");
      tool = link.call("tools.execute", { ...scope, toolName: "Bash", args: { command: "echo once >> tool-effect.txt" } });
      void tool.catch(attempted.reject);
      const originalToken = await attempted.promise;
      renewNow();
      assert.ok((await renewed.promise).leaseToken !== originalToken, "Host rotated the lease before releasing the tool request");
      if (outcome !== "unknown") {
        allowAdmission.resolve();
        assert.deepEqual(await rejected.promise, { code: 9, details: taskId ? "TASK_LEASE" : "TURN_LEASE" });
        await assert.rejects(readFile(marker), { code: "ENOENT" });
        if (outcome === "cancelled") await link.call("tools.abort", scope);
      }
      allowResult.resolve();
      const result = await tool;
      if (outcome === "renewed" || outcome === "task renewed") {
        assert.equal(result.ok, true, result.errorCode);
        assert.equal(await readFile(marker, "utf8"), "once\n");
        assert.equal(calls, 2);
      } else {
        assert.equal(result.ok, false);
        if (outcome === "unknown") {
          assert.equal(result.errorCode, "TOOL_UNKNOWN_OUTCOME");
          assert.equal(await readFile(marker, "utf8"), "once\n");
        } else {
          await assert.rejects(readFile(marker), { code: "ENOENT" });
        }
        assert.equal(calls, 1);
      }
      assert.equal(approvals, 1);
      if (taskId) await link.call("tasks.complete", { ...scope, status: "completed", report: "Done" });
      finish.resolve();
      assert.equal((await run).result.status, "completed");
    } finally {
      allowAdmission.resolve();
      allowResult.resolve();
      finish.resolve();
      clearTimeout(leaseTimer);
      await Promise.allSettled([tool, run]);
      await host?.stop();
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("A running Python session returns live output separately from the exact durable window", { timeout: 15_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ph-live-window-"));
  const finish = Promise.withResolvers();
  const receivedText = Promise.withResolvers();
  const ended = Promise.withResolvers();
  const fixture = await startProviderFixture({ beforeFinish: finish.promise });
  t.signal.addEventListener("abort", () => {
    receivedText.resolve();
    ended.resolve();
  }, { once: true });
  let host;
  let adapter;
  try {
    host = await startHost(root);
    const session = await host.client.createSession(root, "Live page");
    adapter = new PythonReadTurn({
      client: host.client,
      provider: { id: "fixture", modelId: "fixture", baseUrl: fixture.baseUrl, authKind: "none", apiStyle: "openai-chat" },
      emit: ({ event }) => {
        if ((event.type === "message_start" || event.type === "message_update") && event.message.role === "assistant" &&
            (event.deltaText ?? event.message.content) === "Echo 1: OK") receivedText.resolve();
        if (event.type === "agent_end") ended.resolve();
      },
    });
    await adapter.prompt({ sessionId: session.id, messageId: "current-user", content: "See a live reply" });
    await receivedText.promise;
    t.signal.throwIfAborted();
    const page = await adapter.getSession(session.id, { messageLimit: 2, contentLimit: 5 });
    // The Runtime journals its model-system checkpoint before sending the request.
    assert.deepEqual([page.session.messageStart, page.session.messageEnd, page.session.messageCount], [0, 2, 2]);
    assert.deepEqual(page.session.messages.map((row) => row.role), ["user", "system"]);
    assert.equal(page.session.messages[0].id, "current-user");
    assert.ok(page.session.messages[0].content.length <= 5);
    assert.deepEqual(page.liveMessages.map(({ role, content }) => ({ role, content })), [
      { role: "assistant", content: "Echo 1: OK" },
    ]);
    const oneRow = await adapter.getSession(session.id, { messageLimit: 1, contentLimit: 5 });
    assert.deepEqual(oneRow.session.messages.map((row) => row.role), ["system"]);
    assert.deepEqual(oneRow.liveMessages.map((row) => row.role), ["assistant"]);
    assert.equal(oneRow.liveMessagePosition.turnId, page.liveMessagePosition.turnId);
    assert.ok(oneRow.liveMessagePosition.sequence >= page.liveMessagePosition.sequence);
    assert.equal((await adapter.getSession(session.id, { messageBefore: 1, messageLimit: 1 })).liveMessages, undefined);
    assert.equal((await adapter.getSession(session.id, { messageAround: "current-user", messageLimit: 1 })).liveMessages, undefined);
    assert.equal((await adapter.getSession(session.id)).liveMessages, undefined);
    finish.resolve();
    await ended.promise;
    t.signal.throwIfAborted();
  } finally {
    finish.resolve();
    await adapter?.dispose();
    await host?.stop();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Python session history windows project before gRPC and keep lossless reads separate", { timeout: 15_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "ph-history-window-"));
  let host;
  try {
    host = await startHost(root);
    const { client } = host;
    const session = await client.createSession(root, "History");
    const createdAt = new Date(0).toISOString();
    const text = "界".repeat(70_000);
    const row = (id, content, extra) => ({ id, content, role: "assistant", createdAt, ...extra });
    const parent = row("parent", text, { role: "tool", toolName: "Task", toolCallId: "task", toolResult: { text } });
    const messages = [parent, ...Array.from({ length: 41 }, (_, i) => row(`row-${i}`, text,
      i === 19 ? { parentToolCallId: "task" } : {}))];
    const admission = await client.beginTurn(session.id, 1);
    for (const message of messages) await client.appendMessage({ sessionId: session.id, turnId: admission.turnId, message });
    const adapter = new PythonReadTurn({ client, emit: () => {} });
    const options = { messageLimit: 100, contentLimit: 64 * 1024 };
    const newest = (await adapter.getSession(session.id, options)).session;
    assert.equal(newest.messageCount, 42);
    assert.ok(newest.messageStart > 0, "dense Unicode page must be shortened before transport");
    assert.equal(newest.messageEnd, 42);
    assert.equal(newest.hasMoreAfter, false);
    assert.deepEqual(newest.messages.map((message) => message.id), messages.slice(newest.messageStart).map((message) => message.id));
    assert.ok(newest.messages.at(-1).content.length < text.length);
    const older = (await adapter.getSession(session.id, { ...options, messageBefore: newest.messageStart })).session;
    assert.equal(older.messageEnd, newest.messageStart);
    assert.ok(older.messageStart < older.messageEnd);
    assert.equal(older.hasMoreAfter, true);
    const centered = (await adapter.getSession(session.id, { ...options, messageLimit: 5, messageAround: "row-19" })).session;
    assert.deepEqual([centered.messageStart, centered.messageEnd], [18, 23]);
    assert.equal(centered.messages[2].content, text);
    assert.equal(centered.navigationParent.id, "parent");
    assert.ok(centered.navigationParent.content.length < text.length);
    assert.notDeepEqual(centered.navigationParent.toolResult, parent.toolResult);
    const defaultCap = (await adapter.getSession(session.id, { messageAround: "row-19", messageLimit: 5 })).session;
    assert.equal(defaultCap.messages[2].content, text);
    assert.equal(defaultCap.messages[1].content.length, 64 * 1024);
    assert.equal(defaultCap.navigationParent.content.length, 64 * 1024);
    assert.notDeepEqual(defaultCap.navigationParent.toolResult, parent.toolResult);
    assert.ok(!centered.messages.some((message) => message.id === "parent"));
    assert.equal((await adapter.getSession(session.id, { ...options, messageAround: "missing" })).session, null);

    const small = await client.createSession(root, "Lossless history");
    const lease = await client.beginTurn(small.id, 1);
    await client.commitTurnResult({ ...lease, status: "completed", messages: [parent] });
    assert.deepEqual((await client.getSession(small.id)).messagesJson.map(JSON.parse), [parent]);
    assert.deepEqual((await client.getSnapshot(small.id)).session.messagesJson.map(JSON.parse), [parent]);
    await adapter.dispose();
  } finally {
    await host?.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("Python history window fields cannot wrap at the protobuf boundary", { timeout: 15_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "ph-history-cursor-"));
  let host;
  try {
    host = await startHost(root);
    const { client } = host;
    const session = await client.createSession(root, "Cursor boundaries");
    const admission = await client.beginTurn(session.id, 1);
    await client.appendMessage({ sessionId: session.id, turnId: admission.turnId, message: {
      id: "first", role: "user", content: "First message", createdAt: new Date(0).toISOString(),
    } });
    const adapter = new PythonReadTurn({ client, emit: () => {} });
    const max = 0xffff_ffff;
    const beginning = await adapter.getSession(session.id, { messageBefore: 0, messageLimit: 1 });
    assert.equal(beginning.session.messageEnd, 0);
    const end = await adapter.getSession(session.id, { messageBefore: max, messageLimit: max, contentLimit: max });
    assert.deepEqual(end.session.messages.map(({ id }) => id), ["first"]);
    for (const field of ["messageBefore", "messageLimit", "contentLimit"]) {
      await assert.rejects(adapter.getSession(session.id, { messageLimit: 1, [field]: max + 1 }), {
        errorCode: "INVALID_ARGUMENT",
        message: new RegExp(field),
      });
    }
  } finally {
    await host?.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("Runtime continuation omits its admitted prompt before gRPC serialization", { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "ph-context-budget-"));
  const fixture = await startProviderFixture();
  let host;
  let admittedRead;
  try {
    host = await startHost(root);
    const { client } = host;
    const session = await client.createSession(root, "Continuation near the gRPC limit");
    const prior = { id: "prior", role: "assistant", content: "a".repeat(4_100_000), status: "complete", createdAt: new Date(0).toISOString() };
    const first = await client.beginTurn(session.id, 1);
    await client.commitTurnResult({ ...first, status: "completed", messages: [prior] });
    assert.equal((await client.getSession(session.id)).messagesJson.length, 1);
    const content = "Current prompt " + "b".repeat(110_000);
    const agent = new PythonHostAgent({ client });
    const { result } = await agent.runTurn({
      sessionId: session.id, projectPath: root, content, userMessageId: "current",
      provider: { id: "fixture", modelId: "fixture", baseUrl: fixture.baseUrl, authKind: "none", apiStyle: "openai-chat" },
      onAccepted: () => {
        // This is the unchanged lossless route; it now includes the durable row.
        admittedRead = assert.rejects(client.getSession(session.id), /Received message larger than max/);
        void admittedRead.catch(() => {});
      },
    });
    await admittedRead;
    assert.equal(result.status, "completed");
    assert.ok(fixture.requests.length, "continuation reaches the provider after restoring history");
    assert.equal(fixture.requests.at(-1).body.messages.filter((row) => row.role === "user" && messageText(row) === content).length, 1);
    const newest = await client.getSession(session.id, { messageLimit: 3, contentLimit: 64 });
    assert.equal(newest.messagesJson.map(JSON.parse).filter((row) => row.id === "current").length, 1);
  } finally {
    await host?.stop();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a delegated ask permission cannot inherit the parent's automatic approval", async () => {
  const session = {
    id: "permission-session",
    projectRoot: "/tmp",
    permissionMode: "auto",
    activeTurnId: "permission-turn",
    activeTurnStatus: "running",
  };
  const events = [];
  const grants = [];
  const client = {
    getSessionMetadata: async () => session,
    getSession: async () => session,
    grantCapability: async (...args) => {
      grants.push(args);
      return { id: "grant-1" };
    },
    revokeCapability: async () => undefined,
  };
  const turn = new PythonReadTurn({ client, emit: (event) => events.push(event) });
  const pending = turn.confirmTool({
    toolName: "Bash",
    sessionId: session.id,
    turnId: session.activeTurnId,
    toolCallId: "tool-1",
    args: { command: "true" },
    signal: new AbortController().signal,
    permissionScope: "ask",
  });
  await Promise.resolve();
  const request = events.find((event) => event.event.type === "tool_permission_request")?.event.request;
  assert.ok(request, "ask-scoped subagent must wait for a user decision even in an auto session");
  assert.deepEqual(grants, []);
  await turn.resolvePermission({ requestId: request.requestId, decision: "allow-once" });
  const release = await pending;
  assert.equal(grants.length, 1);
  await release?.();
});

test("a session approval does not leak across subagent permission scopes", async () => {
  const session = {
    id: "permission-session",
    projectRoot: "/tmp",
    permissionMode: "ask",
    activeTurnId: "permission-turn",
    activeTurnStatus: "running",
  };
  const events = [];
  const client = {
    getSessionMetadata: async () => session,
    getSession: async () => session,
    getState: async () => ({ permissionMode: "ask" }),
    getSettings: async () => ({ defaultPermissionMode: "ask" }),
    grantCapability: async () => ({ id: "grant" }),
    revokeCapability: async () => undefined,
  };
  const turn = new PythonReadTurn({ client, emit: (event) => events.push(event) });
  const input = (scope, toolCallId) => ({
    toolName: "Bash",
    sessionId: session.id,
    turnId: session.activeTurnId,
    toolCallId,
    args: { command: "true" },
    signal: new AbortController().signal,
    permissionScope: scope,
  });
  const inherited = turn.confirmTool(input("inherit", "parent-tool"));
  await new Promise(setImmediate);
  const inheritedRequest = events.find((event) => event.event.type === "tool_permission_request")?.event.request;
  assert.ok(inheritedRequest);
  await turn.resolvePermission({ requestId: inheritedRequest.requestId, decision: "allow-session" });
  await inherited;

  const delegated = turn.confirmTool(input("ask", "worker-tool"));
  await new Promise(setImmediate);
  const requests = events.filter((event) => event.event.type === "tool_permission_request");
  assert.equal(requests.length, 2, "the parent's session grant cannot satisfy the delegate's own scope");
  await turn.resolvePermission({ requestId: requests[1].event.request.requestId, decision: "deny" });
  await assert.rejects(delegated, /permission denied/);
});

test("Python Host routes explicit @agent mentions into the configured delegation prompt", { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "ph-agent-mention-"));
  const fixture = await startProviderFixture();
  let host;
  try {
    host = await startHost(root);
    const session = await host.client.createSession(root, "Mentioned subagent");
    const agent = new PythonHostAgent({
      client: host.client,
      sessionLaunchParams: async () => ({
        thinkingLevel: "off",
        subagents: [{
          name: "reviewer",
          description: "Review code changes.",
          tools: ["Read"],
          prompt: "Review the requested code changes.",
          source: "user",
        }],
        subagentProviders: {},
        subagentModelKeys: [],
      }),
    });
    const { result } = await agent.runTurn({
      sessionId: session.id,
      projectPath: root,
      content: "Ask @reviewer to review this change.",
      userMessageId: "mention-user",
      provider: {
        id: "fixture", modelId: "fixture", baseUrl: fixture.baseUrl,
        authKind: "none", apiStyle: "openai-chat", supportsReasoning: false,
        supportedThinkingLevels: ["off"],
      },
    });
    assert.equal(result.status, "completed");
    assert.match(JSON.stringify(fixture.requests.at(-1)?.body.messages), /Start each named subagent with the Task tool/);
    assert.match(JSON.stringify(fixture.requests.at(-1)?.body.messages), /@reviewer/);
  } finally {
    await host?.stop();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Python host conversation continuation, compaction persistence, model context recovery across restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "ph-continue-context-"));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  const fixture = await startProviderFixture();
  let host = await startHost(root);

  try {
    const { client } = host;
    const providerConfig = {
      id: "fixture-continue",
      name: "Fixture Provider",
      modelId: "fixture-model",
      baseUrl: fixture.baseUrl,
      authKind: "none",
      hasSecret: false,
      apiStyle: "openai-chat",
      supportsReasoning: false,
      supportedThinkingLevels: ["off"],
    };

    const session = await client.createSession(project, "Context Continuation Session");
    const agent = new PythonHostAgent({ client });

    // 1. Run Turn 1
    const turn1 = await agent.runTurn({
      sessionId: session.id,
      projectPath: project,
      content: "Hello from turn 1",
      provider: providerConfig,
      userMessageId: "user-msg-turn-1",
    });

    assert.equal(turn1.result.status, "completed");
    assert.equal(fixture.requests.length, 1);
    const req1Messages = fixture.requests[0].body.messages;
    assert.equal(req1Messages.filter((m) => m.role === "user" && messageText(m).includes("Hello from turn 1")).length, 1);

    // Durable turn 1 messages
    const snap1 = await client.getSnapshot(session.id);
    const snap1Messages = snap1.session.messagesJson?.map((j) => JSON.parse(j)) ?? [];
    assert.ok(snap1Messages.length >= 2);
    const users = snap1Messages.filter((m) => m.role === "user");
    assert.equal(users.length, 1);
    assert.deepEqual(turn1.result.messagesJson.map(JSON.parse).filter((m) => m.role === "user"), users);
    const asst1 = snap1Messages.find((m) => m.role === "assistant");
    assert.ok(asst1, "Assistant message committed");
    assert.ok(asst1.turnUsage, "Turn usage persisted durably");

    // 2. Append compaction checkpoint summarizing turn 1
    const compactionRecord = await client.appendCompaction(session.id, {
      id: "compaction-checkpoint-1",
      summary: "Compacted summary of turn 1 conversation",
      throughMessageId: asst1.id,
      tokensBefore: 500,
      retainedTail: [
        { role: "user", content: "Retained user preference" },
      ],
      details: { generation: 1, retainedTailShape: "recent_window" },
    });

    assert.equal(compactionRecord.id, "compaction-checkpoint-1");
    assert.equal(compactionRecord.throughMessageId, asst1.id);

    // Verify session now has compaction in protobuf projection
    const snapWithCompaction = await client.getSnapshot(session.id);
    assert.ok(snapWithCompaction.session.compactionsJson?.length === 1);
    const readBackCompaction = JSON.parse(snapWithCompaction.session.compactionsJson[0]);
    assert.equal(readBackCompaction.id, "compaction-checkpoint-1");
    assert.equal(readBackCompaction.summary, "Compacted summary of turn 1 conversation");

    // 3. Run Turn 2: continuation
    const turn2 = await agent.runTurn({
      sessionId: session.id,
      projectPath: project,
      content: "Continuation turn 2 query",
      provider: providerConfig,
      userMessageId: "user-msg-turn-2",
    });

    assert.equal(turn2.result.status, "completed");
    assert.equal(fixture.requests.length, 2);

    // Context assembly check: Turn 2 request context uses compaction checkpoint
    const req2Messages = fixture.requests[1].body.messages;
    const summaryMsg = req2Messages.find((m) => messageText(m).includes("Compacted summary of turn 1"));
    assert.ok(summaryMsg, "Compacted summary present in model context assembly");
    assert.ok(req2Messages.some((m) => messageText(m).includes("Continuation turn 2 query")), "New query present");

    // Visible transcript check: Full visible messages are kept intact, not truncated
    const snap2 = await client.getSnapshot(session.id);
    const snap2Messages = snap2.session.messagesJson?.map((j) => JSON.parse(j)) ?? [];
    const userMsgIds = snap2Messages.filter((m) => m.role === "user").map((m) => m.id);
    assert.deepEqual(userMsgIds, ["user-msg-turn-1", "user-msg-turn-2"]);
    assert.equal(new Set(snap2Messages.map((m) => m.id)).size, snap2Messages.length, "No duplicate messages");

    // 4. Test restart recovery: restart Python host and continue
    await host.stop();
    host = await startHost(root);

    const client2 = host.client;
    const sessionRestored = await client2.getSession(session.id);
    assert.ok(sessionRestored.compactionsJson?.length === 1);
    const restoredCompaction = JSON.parse(sessionRestored.compactionsJson[0]);
    assert.equal(restoredCompaction.id, "compaction-checkpoint-1");

    // PythonReadTurn desktop route projection
    const readTurn = new PythonReadTurn({
      client: client2,
      provider: providerConfig,
      emit: () => {},
    });

    const readTurnDetail = await readTurn.getSession(session.id);
    assert.equal(readTurnDetail.session.id, session.id);
    assert.equal(readTurnDetail.session.compaction?.id, "compaction-checkpoint-1");
    assert.equal(readTurnDetail.session.compactions?.length, 1);
    assert.equal(readTurnDetail.session.messages.length, snap2Messages.length);

    // 5. Run Turn 3 on restored session
    const agent2 = new PythonHostAgent({ client: client2 });
    const turn3 = await agent2.runTurn({
      sessionId: session.id,
      projectPath: project,
      content: "Continuation turn 3 after restart",
      provider: providerConfig,
      userMessageId: "user-msg-turn-3",
    });

    assert.equal(turn3.result.status, "completed");
    assert.equal(fixture.requests.length, 3);
    const req3Messages = fixture.requests[2].body.messages;
    assert.ok(req3Messages.some((m) => messageText(m).includes("Continuation turn 3 after restart")));

    const finalSnap = await client2.getSnapshot(session.id);
    const finalMessages = finalSnap.session.messagesJson?.map((j) => JSON.parse(j)) ?? [];
    const finalUserIds = finalMessages.filter((m) => m.role === "user").map((m) => m.id);
    assert.deepEqual(finalUserIds, ["user-msg-turn-1", "user-msg-turn-2", "user-msg-turn-3"]);
    assert.equal(new Set(finalMessages.map((m) => m.id)).size, finalMessages.length, "No duplicate messages after restart");

    // 6. Compaction failure recovery: invalid compaction rejects safely
    await assert.rejects(
      client2.appendCompaction(session.id, {
        id: "",
        summary: "Invalid",
        throughMessageId: "m1",
        tokensBefore: -10,
      }),
      /INVALID_ARGUMENT|invalid compaction record/i,
    );

    // Verify session state remains intact after rejection
    const afterFailedCompaction = await client2.getSession(session.id);
    assert.equal(afterFailedCompaction.messagesJson?.length, finalMessages.length);
  } finally {
    await fixture.close();
    await host.stop();
    await rm(root, { recursive: true, force: true });
  }
});
