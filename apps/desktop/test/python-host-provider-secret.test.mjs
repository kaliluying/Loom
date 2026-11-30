import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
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

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const pythonBin = join(repoRoot, "apps/python-host/.venv/bin/python");
const protoPath = join(repoRoot, "packages/host-protocol/proto/agent_host/v1/host.proto");
const pythonCwd = join(repoRoot, "apps/python-host");

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function hasCode(code) {
  return (error) => typeof error === "object" && error !== null && "code" in error && error.code === code;
}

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

test("Python Host rejects discovery for a previous saved endpoint or API style", async () => {
  const root = await mkdtemp(join(tmpdir(), "provider-cache-test-"));
  let host;
  try {
    host = await startHost(root);
    const id = "model-cache";
    const previous = { expectedBaseUrl: "https://old.example.test/v1", expectedApiStyle: "chat_completions" };
    const current = { expectedBaseUrl: "https://new.example.test/v1", expectedApiStyle: "responses" };
    await host.client.createProvider({
      id, name: "Cache fixture", authKind: "none", defaultModelId: "bound",
      baseUrl: previous.expectedBaseUrl, apiStyle: previous.expectedApiStyle,
    });
    assert.equal((await host.client.cacheProviderModels(id, [{ id: "old" }], true, previous)).cached, 1);
    await host.client.updateProvider({ id, baseUrl: `${current.expectedBaseUrl}/`, apiStyle: current.expectedApiStyle });
    assert.equal((await host.client.cacheProviderModels(id, [{ id: "bound" }], true, current)).cached, 1);
    for (const endpoint of [
      { ...current, expectedBaseUrl: previous.expectedBaseUrl },
      { ...current, expectedApiStyle: previous.expectedApiStyle },
    ]) {
      assert.deepEqual(await host.client.cacheProviderModels(id, [{ id: "old" }], true, endpoint), { cached: 0, models: [] });
    }
    await host.stop();
    host = undefined;
    host = await startHost(root);
    const { models } = await host.client.listProviderModels(id);
    assert.deepEqual(models.map(({ modelId, discoveryState }) => [modelId, discoveryState]), [["bound", "published"]]);
  } finally {
    await host?.stop();
    await rm(root, { recursive: true, force: true });
  }
});

async function startProviderFixture({ expectedSecret } = {}) {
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
    if (expectedSecret !== undefined) {
      const authHeader = request.headers.authorization;
      if (authHeader !== `Bearer ${expectedSecret}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Invalid auth token" } }));
        return;
      }
    }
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
    writeChunk({ choices: [{ index: 0, delta: { role: "assistant", content: "secret fixture " }, finish_reason: null }] });
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
    writeChunk({ choices: [{ index: 0, delta: { content: "response" }, finish_reason: null }] });
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
    writeChunk({
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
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

test("PythonHostClient provider CRUD, secret management, fencing, and restart recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "ph-providers-wire-"));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  let host = await startHost(root);
  try {
    const { client } = host;
    const session = await client.createSession(project, "provider wire session");
    const admission = await client.beginTurn(session.id, 1, "electron-main", "", "provider-wire");

    // Create provider with secret
    const created = await client.createProvider({
      id: "wire-provider-1",
      name: "Wire Provider",
      baseUrl: "https://example.org/v1",
      apiStyle: "openai-chat",
      authKind: "api-key",
      secretValue: "initial-wire-secret",
    });
    assert.equal(created.found, true);
    assert.equal(created.provider.id, "wire-provider-1");
    assert.equal(created.provider.hasSecret, true);
    assert.ok(created.provider.secretRef.length > 0);

    // Get provider
    const got = await client.getProvider("wire-provider-1");
    assert.equal(got.found, true);
    assert.equal(got.provider?.name, "Wire Provider");
    assert.equal(got.provider?.hasSecret, true);

    // List providers
    const list = await client.listProviders();
    assert.ok(list.providers.some((p) => p.id === "wire-provider-1"));

    // Update provider
    const updated = await client.updateProvider({
      id: "wire-provider-1",
      name: "Wire Provider Updated",
    });
    assert.equal(updated.provider.name, "Wire Provider Updated");
    assert.equal(updated.provider.hasSecret, true);

    // Resolve secret with valid lease and electron-main principal
    const resolved = await client.resolveProviderSecret({
      sessionId: session.id,
      providerId: "wire-provider-1",
      purpose: "model.completion",
      turnId: admission.turnId,
      runtimeGeneration: admission.runtimeGeneration,
      owner: admission.owner,
      leaseToken: admission.leaseToken,
      principal: "electron-main",
    });
    assert.equal(resolved.providerId, "wire-provider-1");
    assert.equal(resolved.secretValue, "initial-wire-secret");

    // Unauthorized principal is rejected
    await assert.rejects(
      client.resolveProviderSecret({
        sessionId: session.id,
        providerId: "wire-provider-1",
        purpose: "model.completion",
        turnId: admission.turnId,
        runtimeGeneration: admission.runtimeGeneration,
        owner: admission.owner,
        leaseToken: admission.leaseToken,
        principal: "untrusted-plugin",
      }),
      hasCode(7),
    );

    // Update secret value
    await client.setProviderSecret("wire-provider-1", "rotated-wire-secret");
    const resolvedRotated = await client.resolveProviderSecret({
      sessionId: session.id,
      providerId: "wire-provider-1",
      purpose: "model.completion",
      turnId: admission.turnId,
      runtimeGeneration: admission.runtimeGeneration,
      owner: admission.owner,
      leaseToken: admission.leaseToken,
      principal: "electron-main",
    });
    assert.equal(resolvedRotated.secretValue, "rotated-wire-secret");

    // Restart recovery
    await host.stop();
    host = await startHost(root);
    const recovered = await host.client.getProvider("wire-provider-1");
    assert.equal(recovered.found, true);
    assert.equal(recovered.provider?.hasSecret, true);
    assert.equal(recovered.provider?.name, "Wire Provider Updated");

    // Delete provider cascades secret cleanup
    const deleted = await host.client.deleteProvider("wire-provider-1");
    assert.equal(deleted.ok, true);
    const afterDelete = await host.client.getProvider("wire-provider-1");
    assert.equal(afterDelete.found, false);
  } finally {
    await host.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("PythonHostAgent completes turn with saved provider secret, sends bearer token, and redacts plaintext", async () => {
  const root = await mkdtemp(join(tmpdir(), "ph-providers-agent-"));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  const secretKey = "super-secret-bearer-token-42";
  const fixture = await startProviderFixture({ expectedSecret: secretKey });
  let host = await startHost(root);
  let agent;
  try {
    const { client } = host;
    await client.createProvider({
      id: "fixture-with-secret",
      name: "Fixture Model",
      baseUrl: fixture.baseUrl,
      apiStyle: "openai-chat",
      authKind: "api-key",
      secretValue: secretKey,
    });

    const session = await client.createSession(project, "turn with secret");
    agent = new PythonHostAgent({ client });

    const turn = await agent.runTurn({
      sessionId: session.id,
      projectPath: project,
      content: "test secret turn",
      provider: {
        id: "fixture-with-secret",
        name: "Fixture Model",
        modelId: "fixture-model",
        baseUrl: fixture.baseUrl,
        authKind: "api-key",
        hasSecret: true,
        apiStyle: "openai-chat",
        supportsReasoning: false,
        supportedThinkingLevels: ["off"],
      },
    });

    // 1. Turn succeeds
    assert.equal(turn.result.status, "completed");

    // 2. HTTP fixture received Bearer token
    assert.ok(fixture.requests.length >= 1);
    const request = fixture.requests[0];
    assert.equal(request.headers.authorization, `Bearer ${secretKey}`);

    // 3. Plaintext secret is absent from snapshot events and messages
    const snapshot = await client.getSnapshot(session.id);
    const allEventsJson = JSON.stringify(snapshot.events);
    assert.ok(
      !allEventsJson.includes(secretKey),
      "Raw secret must never appear in session snapshot events",
    );

    const auditEvent = snapshot.events.find((e) => e.type === "audit.provider.secret");
    assert.ok(auditEvent, "audit.provider.secret event must be emitted");
    const auditPayload = JSON.parse(auditEvent.payloadJson);
    assert.equal(auditPayload.decision, "allowed");
    assert.equal(auditPayload.principal, "electron-main");
    assert.equal(auditPayload.providerId, "fixture-with-secret");
    assert.equal(auditPayload.secretLength, secretKey.length);
    assert.equal(auditPayload.secretHash, sha256(secretKey));
    assert.ok(
      !JSON.stringify(auditPayload).includes(secretKey),
      "Raw secret must not appear in audit payload",
    );

    // 4. Session transcript messages do not contain raw secret
    const sessionData = await agent.getSession(session.id);
    const messagesJson = JSON.stringify(sessionData.messages);
    assert.ok(
      !messagesJson.includes(secretKey),
      "Raw secret must never appear in session transcript messages",
    );
  } finally {
    if (agent) await agent.dispose();
    await host.stop();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("PythonHostAgent commits turn with PROVIDER_SECRET_MISSING when required secret is absent", async () => {
  const root = await mkdtemp(join(tmpdir(), "ph-providers-missing-"));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  const fixture = await startProviderFixture();
  let host = await startHost(root);
  let agent;
  try {
    const { client } = host;
    // Create provider without setting secretValue
    await client.createProvider({
      id: "fixture-no-secret",
      name: "Fixture No Secret",
      baseUrl: fixture.baseUrl,
      apiStyle: "openai-chat",
      authKind: "api-key",
    });

    const session = await client.createSession(project, "turn with missing secret");
    agent = new PythonHostAgent({ client });

    const turn = await agent.runTurn({
      sessionId: session.id,
      projectPath: project,
      content: "test missing secret turn",
      provider: {
        id: "fixture-no-secret",
        name: "Fixture No Secret",
        modelId: "fixture-model",
        baseUrl: fixture.baseUrl,
        authKind: "api-key",
        hasSecret: false,
        apiStyle: "openai-chat",
        supportsReasoning: false,
        supportedThinkingLevels: ["off"],
      },
    });

    // Turn commits with error and failureCode PROVIDER_SECRET_MISSING
    assert.equal(turn.result.status, "error");
    assert.equal(turn.result.errorCode, "PROVIDER_SECRET_MISSING");

    // Snapshot audit records denied secret resolution
    const snapshot = await client.getSnapshot(session.id);
    const auditEvent = snapshot.events.find((e) => e.type === "audit.provider.secret");
    assert.ok(auditEvent, "audit.provider.secret event must be emitted");
    const auditPayload = JSON.parse(auditEvent.payloadJson);
    assert.equal(auditPayload.decision, "denied");
    assert.equal(auditPayload.reason, "secret_missing");
    assert.equal(auditPayload.secretLength, 0);

    // Assistant message contains PROVIDER_SECRET_MISSING error
    const sessionData = await agent.getSession(session.id);
    const assistantMessage = sessionData.messages?.find((m) => m.role === "assistant");
    assert.ok(assistantMessage, "assistant message must be present");
    assert.equal(assistantMessage.status, "error");
    assert.equal(assistantMessage.error?.code, "PROVIDER_SECRET_MISSING");
  } finally {
    if (agent) await agent.dispose();
    await host.stop();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("PythonHostAgent sends a projectless turn with authKind none", async () => {
  const root = await mkdtemp(join(tmpdir(), "ph-providers-none-"));
  const fixture = await startProviderFixture();
  let host = await startHost(root);
  let agent;
  try {
    const { client } = host;
    await client.createProvider({
      id: "fixture-none",
      name: "Fixture None",
      baseUrl: fixture.baseUrl,
      apiStyle: "openai-chat",
      authKind: "none",
    });

    const session = await client.createSession("", "turn with authKind none");
    agent = new PythonHostAgent({ client });

    const turn = await agent.runTurn({
      sessionId: session.id,
      projectPath: "",
      content: "test auth none turn",
      provider: {
        id: "fixture-none",
        name: "Fixture None",
        modelId: "fixture-model",
        baseUrl: fixture.baseUrl,
        authKind: "none",
        hasSecret: false,
        apiStyle: "openai-chat",
        supportsReasoning: false,
        supportedThinkingLevels: ["off"],
      },
    });

    assert.equal(turn.result.status, "completed");
    assert.ok(fixture.requests.length >= 1);
  } finally {
    if (agent) await agent.dispose();
    await host.stop();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
});
