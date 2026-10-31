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

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const pythonBin = join(repoRoot, "apps/python-host/.venv/bin/python");
const protoPath = join(repoRoot, "packages/host-protocol/proto/agent_host/v1/host.proto");
const pythonCwd = join(repoRoot, "apps/python-host");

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
  throw new Error(`Python Host did not start cleanly: ${stderr}`);
}

test("PythonHostClient network and credential capabilities, destination policy, redirects, and restart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-net-test-"));
  const projectRoot = join(root, "project");
  await mkdir(projectRoot, { recursive: true });

  // Start two loopback fixture servers to test allow, redirect, and cross-origin stripping
  let otherServerPort = 0;
  const fixtureServer1 = createServer((req, res) => {
    const auth = req.headers.authorization || "";
    if (req.url === "/echo-auth") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ auth }));
    } else if (req.url === "/redirect-same") {
      res.writeHead(302, { Location: "/echo-auth" });
      res.end();
    } else if (req.url === "/redirect-disallowed") {
      res.writeHead(302, { Location: "http://disallowed.local/other" });
      res.end();
    } else if (req.url === "/redirect-cross-origin") {
      res.writeHead(302, { Location: `http://127.0.0.1:${otherServerPort}/echo-auth` });
      res.end();
    } else if (req.url === "/slow") {
      setTimeout(() => {
        res.writeHead(200);
        res.end("slow ok");
      }, 1_000);
    } else {
      res.writeHead(200);
      res.end("ok");
    }
  });

  const fixtureServer2 = createServer((req, res) => {
    const auth = req.headers.authorization || "";
    if (req.url === "/echo-auth") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ auth }));
    } else {
      res.writeHead(200);
      res.end("ok");
    }
  });

  await new Promise((r) => fixtureServer1.listen(0, "127.0.0.1", r));
  await new Promise((r) => fixtureServer2.listen(0, "127.0.0.1", r));
  const port1 = fixtureServer1.address().port;
  const port2 = fixtureServer2.address().port;
  otherServerPort = port2;

  let host = await startHost(root);

  try {
    // 1. Handshake verifies supported capabilities
    const handshake = await host.client.handshake("electron-main");
    assert(handshake.capabilities.includes("network.outbound"));
    assert(handshake.capabilities.includes("credentials.user"));
    assert(handshake.capabilities.includes("credentials.mcp"));

    // 2. Create session and credential
    const session = await host.client.createSession(projectRoot, "Net Test Session");
    const cred = await host.client.setCredential(
      "cred-user-key",
      "user",
      "api",
      "artificial-secret-xyz-123",
      "Test User Token",
    );
    assert.equal(cred.credential.credentialId, "cred-user-key");
    assert.equal(cred.credential.hasSecret, true);
    assert(!("secretValue" in cred.credential));

    const echoUrl = `http://127.0.0.1:${port1}/echo-auth`;

    // 3. Deny: No network.outbound capability -> PERMISSION_DENIED
    await assert.rejects(
      host.client.executeNetworkRequest({ sessionId: session.id, url: echoUrl, allowedDestinations: ["127.0.0.1"] }),
      hasCode(7), // PERMISSION_DENIED
    );

    // 4. Deny: workspace.read capability alone CANNOT grant network access
    await host.client.grantCapability(session.id, projectRoot, undefined, "read");
    await assert.rejects(
      host.client.executeNetworkRequest({ sessionId: session.id, url: echoUrl, allowedDestinations: ["127.0.0.1"] }),
      hasCode(7),
    );

    // 5. Grant network.outbound -> request without credential succeeds
    const netGrant = await host.client.grantCapability(session.id, projectRoot, undefined, "network.outbound");
    const unauthRes = await host.client.executeNetworkRequest({
      sessionId: session.id,
      url: echoUrl,
      allowedDestinations: ["127.0.0.1"],
    });
    assert.equal(unauthRes.status, 200);
    assert.equal(JSON.parse(unauthRes.body).auth, "");

    // 6. Deny: Generic network grant CANNOT release credential without credentials.user capability
    await assert.rejects(
      host.client.executeNetworkRequest({
        sessionId: session.id,
        url: echoUrl,
        credentialId: "cred-user-key",
        allowedDestinations: ["127.0.0.1"],
      }),
      hasCode(7),
    );

    // 7. Grant credentials.user -> succeeds and sends Bearer token
    await host.client.grantCapability(session.id, projectRoot, undefined, "credentials.user");
    const authRes = await host.client.executeNetworkRequest({
      sessionId: session.id,
      url: echoUrl,
      credentialId: "cred-user-key",
      allowedDestinations: ["127.0.0.1"],
    });
    assert.equal(authRes.status, 200);
    assert.equal(JSON.parse(authRes.body).auth, "Bearer artificial-secret-xyz-123");

    // 8. Deny: Destination not in allowedDestinations -> PERMISSION_DENIED
    await assert.rejects(
      host.client.executeNetworkRequest({
        sessionId: session.id,
        url: echoUrl,
        allowedDestinations: ["api.github.com"],
      }),
      hasCode(7),
    );

    // 9. Deny: Cloud metadata endpoint -> PERMISSION_DENIED
    await assert.rejects(
      host.client.executeNetworkRequest({
        sessionId: session.id,
        url: "http://169.254.169.254/latest/meta-data",
        allowedDestinations: ["169.254.169.254"],
      }),
      hasCode(7),
    );

    // 10. Redirect refusal: redirectPolicy = error refuses 3xx
    await assert.rejects(
      host.client.executeNetworkRequest({
        sessionId: session.id,
        url: `http://127.0.0.1:${port1}/redirect-same`,
        redirectPolicy: "error",
        allowedDestinations: ["127.0.0.1"],
      }),
      hasCode(3), // INVALID_ARGUMENT (REDIRECT_DISALLOWED)
    );

    // 11. Redirect refusal: redirect to disallowed destination refused
    await assert.rejects(
      host.client.executeNetworkRequest({
        sessionId: session.id,
        url: `http://127.0.0.1:${port1}/redirect-disallowed`,
        redirectPolicy: "follow",
        allowedDestinations: ["127.0.0.1"],
      }),
      hasCode(7), // PERMISSION_DENIED
    );

    // 12. Cross-origin redirect strips authorization header
    const crossRes = await host.client.executeNetworkRequest({
      sessionId: session.id,
      url: `http://127.0.0.1:${port1}/redirect-cross-origin`,
      credentialId: "cred-user-key",
      redirectPolicy: "follow",
      allowedDestinations: ["127.0.0.1"],
    });
    assert.equal(crossRes.status, 200);
    // Origin changed from port1 to port2: auth header stripped!
    assert.equal(JSON.parse(crossRes.body).auth, "");

    // 13. Revoke network capability -> subsequent request immediately denied
    await host.client.revokeCapability(session.id, projectRoot, netGrant.id);
    await assert.rejects(
      host.client.executeNetworkRequest({
        sessionId: session.id,
        url: echoUrl,
        allowedDestinations: ["127.0.0.1"],
      }),
      hasCode(7),
    );

    // Re-grant network for timeout and cancellation tests
    await host.client.grantCapability(session.id, projectRoot, undefined, "network.outbound");

    // 14. Timeout
    await assert.rejects(
      host.client.executeNetworkRequest({
        sessionId: session.id,
        url: `http://127.0.0.1:${port1}/slow`,
        timeoutMs: 100,
        allowedDestinations: ["127.0.0.1"],
      }),
      hasCode(4), // DEADLINE_EXCEEDED
    );

    // 15. Cancellation via AbortSignal
    const controller = new AbortController();
    const reqPromise = host.client.executeNetworkRequest({
      sessionId: session.id,
      url: `http://127.0.0.1:${port1}/slow`,
      timeoutMs: 5000,
      allowedDestinations: ["127.0.0.1"],
    }, controller.signal);
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(reqPromise, hasCode(1)); // CANCELLED

    // 16. Restart preserves credential reference without secret in audit or snapshots
    await host.stop();

    const host2 = await startHost(root);
    try {
      const restartedRes = await host2.client.executeNetworkRequest({
        sessionId: session.id,
        url: echoUrl,
        credentialId: "cred-user-key",
        allowedDestinations: ["127.0.0.1"],
      });
      assert.equal(restartedRes.status, 200);
      assert.equal(JSON.parse(restartedRes.body).auth, "Bearer artificial-secret-xyz-123");

      // Verify snapshots do not leak secret
      const snapshot = await host2.client.getSnapshot(session.id);
      const snapshotStr = JSON.stringify(snapshot);
      assert(!snapshotStr.includes("artificial-secret-xyz-123"), "Secret must not appear in snapshot");
    } finally {
      await host2.stop();
    }
  } finally {
    try { await host.stop(); } catch {}
    await new Promise((r) => fixtureServer1.close(r));
    await new Promise((r) => fixtureServer2.close(r));
    await rm(root, { recursive: true, force: true });
  }
});
