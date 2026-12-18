import assert from "node:assert/strict";
import { lookup } from "node:dns/promises";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { startNodeHostServer } from "../dist/index.js";
import { classifyDnsAnswers, isGlobalAddress, isLoopbackAddress } from "../dist/network-address.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PROTO_PATH = resolve(REPO_ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");

function tempDir() {
  const path = mkdtempSync(join(tmpdir(), "node-host-network-"));
  chmodSync(path, 0o700);
  return path;
}

function clientFor(socketPath) {
  const definition = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true,
  });
  const packageDefinition = grpc.loadPackageDefinition(definition);
  const HostControl = packageDefinition.agent_host.v1.HostControl;
  return new HostControl(`unix://${socketPath}`, grpc.credentials.createInsecure());
}

function metadata(token) {
  const value = new grpc.Metadata();
  value.add("x-pi-host-token", token);
  return value;
}

function rpc(client, method, request, token) {
  return new Promise((resolveRpc, rejectRpc) => {
    client[method](request, metadata(token), { deadline: new Date(Date.now() + 5_000) }, (error, response) => {
      if (error) rejectRpc(error);
      else resolveRpc(response);
    });
  });
}

function grant(dbPath, sessionId, projectRoot, capability) {
  const db = new DatabaseSync(dbPath);
  db.prepare(
    "INSERT INTO capability_grants(id, session_id, project_root, capability, capability_class, revoked, created_at_ms) VALUES (?, ?, ?, ?, ?, 0, ?)",
  ).run(`grant_${randomBytes(8).toString("hex")}`, sessionId, projectRoot, capability, capability, Date.now());
  db.close();
}

function insertExpiredTurn(dbPath, sessionId, id) {
  const db = new DatabaseSync(dbPath);
  db.prepare(
    "INSERT INTO turns(id, session_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms) VALUES (?, ?, 1, 'agent-runtime', ?, 1, 'running', 1, 1)",
  ).run(id, sessionId, `${id}_token`);
  db.close();
}

function auditEvents(dbPath, sessionId) {
  const db = new DatabaseSync(dbPath);
  const rows = db.prepare("SELECT type, payload_json FROM events WHERE session_id = ? ORDER BY revision").all(sessionId);
  db.close();
  return rows.map((row) => ({ type: row.type, payload: JSON.parse(row.payload_json) }));
}

test("network address classification allows global unicast and rejects special-use ranges", () => {
  for (const address of ["1.1.1.1", "8.8.8.8", "2001:4860:4860::8888", "2606:4700:4700::1111"]) {
    assert.equal(isGlobalAddress(address), true, address);
    assert.equal(isLoopbackAddress(address), false, address);
  }

  for (const address of [
    "0.0.0.1", "10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.1.1",
    "172.16.0.1", "192.0.0.1", "192.0.2.1", "192.88.99.1", "192.168.1.1",
    "198.18.0.1", "198.51.100.1", "203.0.0.1", "203.0.113.1", "224.0.0.1",
    "240.0.0.1", "255.255.255.255", "::", "::1", "::ffff:8.8.8.8",
    "::ffff:192.168.1.1", "64:ff9b::808:808", "64:ff9b:1::1", "100::1",
    "2001:0::1", "2001:10::1", "2001:db8::1", "2002:c000:201::1",
    "3fff::1", "fc00::1", "fe80::1", "ff02::1",
  ]) {
    assert.equal(isGlobalAddress(address), false, address);
  }

  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), false);
  assert.equal(classifyDnsAnswers([], false, 16), "empty");
  assert.equal(classifyDnsAnswers(Array(17).fill("1.1.1.1"), false, 16), "too-many");
  assert.equal(classifyDnsAnswers(["1.1.1.1", "10.0.0.1"], true, 16), "non-global");
  assert.equal(classifyDnsAnswers(["127.0.0.1", "::1"], false, 16), "non-global");
  assert.equal(classifyDnsAnswers(["127.0.0.1", "::1"], true, 16), "allowed");
});

async function listenFixture(redirectTo = "", listenHost = "127.0.0.1") {
  let slowRequestAborted;
  const slowAbort = new Promise((resolveAbort) => { slowRequestAborted = resolveAbort; });
  const received = [];
  const receivedBodies = [];
  const requestWaiters = [];
  let releaseResponse;
  const responseReleased = new Promise((done) => { releaseResponse = done; });
  const server = createServer((request, response) => {
    received.push(request.headers);
    const requestBody = [];
    request.on("data", (chunk) => requestBody.push(Buffer.from(chunk)));
    request.on("end", () => receivedBodies.push(Buffer.concat(requestBody).toString("utf8")));
    requestWaiters.shift()?.();
    if (request.url === "/controlled") {
      void responseReleased.then(() => response.end("released"));
      return;
    }
    if (request.url?.startsWith("/redirect") && redirectTo) {
      response.writeHead(302, { location: redirectTo });
      response.end();
      return;
    }
    if (request.url?.startsWith("/slow")) {
      response.once("close", () => { if (!response.writableEnded) slowRequestAborted(); });
      setTimeout(() => {
        if (!response.destroyed) { response.writeHead(200); response.end("late"); }
      }, 500);
      return;
    }
    const echoedSecret = request.url?.startsWith("/echo-query") ? new URL(request.url, "http://fixture").searchParams.get("echo") ?? ""
      : request.url?.startsWith("/echo-secret") ? request.headers.authorization ?? ""
      : request.url?.startsWith("/echo-token") ? request.headers["x-token"] ?? "" : "";
    response.writeHead(200, { "content-type": "text/plain", "x-echo-secret": echoedSecret });
    response.end(echoedSecret || "fixture");
  });
  await new Promise((resolveListen) => server.listen(0, listenHost, resolveListen));
  const address = server.address();
  return {
    server,
    port: address.port,
    received,
    receivedBodies,
    releaseResponse,
    slowRequestAborted,
    slowAbort,
    waitForRequest: () => new Promise(resolveRequest => requestWaiters.push(resolveRequest)),
  };
}

test("network and browser loopback contracts enforce destinations, redaction, leases, and cancellation", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, ".env"), "fixture-secret");
  const token = randomBytes(32).toString("hex");
  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");
  const host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
  const client = clientFor(socketPath);
  const localhostAddresses = await lookup("localhost", { all: true, verbatim: true });
  assert.ok(localhostAddresses.length > 0);
  assert.ok(localhostAddresses.every(({ address }) => isLoopbackAddress(address)));
  const destinationFixture = await listenFixture();
  const fixture = await listenFixture("http://127.0.0.1:" + destinationFixture.port + "/redirected");
  const userinfoRedirectFixture = await listenFixture("http://user:redirect-secret@127.0.0.1:" + destinationFixture.port + "/redirected");
  const echoRedirectFixture = await listenFixture(`http://127.0.0.1:${destinationFixture.port}/echo-query?echo=header-secret`);
  const dnsFixture = await listenFixture("", localhostAddresses[0].address);
  try {
    const session = await rpc(client, "CreateSession", { projectRoot: dir, title: "network" }, token);
    grant(dbPath, session.id, dir, "network.outbound");
    grant(dbPath, session.id, dir, "browser.open");
    grant(dbPath, session.id, dir, "credentials.user");
    await rpc(client, "SetCredential", {
      credentialId: "network-credential", credentialType: "user", purpose: "network",
      secretValue: "credential-secret", description: "fixture",
    }, token);

    const allowedUrl = `http://127.0.0.1:${fixture.port}/ok?token=url-secret`;
    const allowed = await rpc(client, "ExecuteNetworkRequest", {
      sessionId: session.id, principal: "electron-main", url: allowedUrl,
      allowedDestinations: [`127.0.0.1:${fixture.port}`, "127.0.0.1"], credentialId: "network-credential",
      credentialPurpose: "network", idempotencyKey: "network-ok",
    }, token);
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body, "fixture");
    assert.equal(allowed.finalUrl, allowedUrl);
    assert.doesNotMatch(JSON.stringify(allowed), /credential-secret/);
    assert.equal(fixture.received.at(-1).authorization, "Bearer credential-secret");
    await assert.rejects(rpc(client, "ExecuteNetworkRequest", {
      sessionId: session.id, url: allowedUrl,
      allowedDestinations: [`127.0.0.1:${fixture.port}`, "127.0.0.1"], credentialId: "network-credential",
      credentialPurpose: "network", idempotencyKey: "network-ok", headers: { "X-Api-Key": "different-key" },
    }, token), error => error.code === grpc.status.ALREADY_EXISTS && /IDEMPOTENCY_CONFLICT/.test(error.details));
    const requestsBeforeUnapprovedLoopback = fixture.received.length;
    await assert.rejects(
      rpc(client, "ExecuteNetworkRequest", { sessionId: session.id, url: `http://127.0.0.1:${fixture.port}/unapproved` }, token),
      (error) => error.code === grpc.status.PERMISSION_DENIED && /not public/.test(error.details),
    );
    assert.equal(fixture.received.length, requestsBeforeUnapprovedLoopback);
    const idempotencyDb = new DatabaseSync(dbPath);
    assert.equal(idempotencyDb.prepare("SELECT COUNT(*) AS count FROM idempotency WHERE session_id = ? AND idempotency_key = ''").get(session.id).count, 0);
    idempotencyDb.close();

    const beforeUnapprovedDnsLoopback = dnsFixture.received.length;
    await assert.rejects(
      rpc(client, "ExecuteNetworkRequest", { sessionId: session.id, url: `http://localhost:${dnsFixture.port}/unapproved` }, token),
      (error) => error.code === grpc.status.PERMISSION_DENIED && /not public/.test(error.details),
    );
    assert.equal(dnsFixture.received.length, beforeUnapprovedDnsLoopback);
    const dnsLoopback = await rpc(client, "ExecuteNetworkRequest", {
      sessionId: session.id, url: `http://localhost:${dnsFixture.port}/allowed`, allowedDestinations: ["localhost"],
    }, token);
    assert.equal(dnsLoopback.status, 200);
    assert.equal(dnsFixture.received.length, 1);

    const requestsBeforePrivateDeny = fixture.received.length;
    await assert.rejects(
      rpc(client, "ExecuteNetworkRequest", {
        sessionId: session.id, url: "http://10.1.2.3/private", allowedDestinations: ["10.1.2.3"],
      }, token),
      (error) => error.code === grpc.status.PERMISSION_DENIED && /not public/.test(error.details),
    );
    assert.equal(fixture.received.length, requestsBeforePrivateDeny);

    const redirected = await rpc(client, "ExecuteNetworkRequest", {
      sessionId: session.id, url: "http://127.0.0.1:" + fixture.port + "/redirect",
      allowedDestinations: ["127.0.0.1:" + fixture.port, "127.0.0.1:" + destinationFixture.port, "127.0.0.1"],
      headers: { Authorization: "Bearer header-secret", Cookie: "cookie-secret", "Proxy-Authorization": "proxy-secret", "X-Api-Key": "api-key-secret", "X-Session-Token": "caller-session-token" },
    }, token);
    assert.equal(redirected.redirectCount, 1);
    assert.equal(destinationFixture.received.at(-1).authorization, undefined);
    assert.equal(destinationFixture.received.at(-1).cookie, undefined);
    assert.equal(destinationFixture.received.at(-1)["proxy-authorization"], undefined);
    assert.equal(destinationFixture.received.at(-1)["x-api-key"], undefined);
    assert.equal(destinationFixture.received.at(-1)["x-session-token"], undefined);
    const redirectEcho = await rpc(client, "ExecuteNetworkRequest", {
      sessionId: session.id, url: `http://127.0.0.1:${echoRedirectFixture.port}/redirect`,
      allowedDestinations: [`127.0.0.1:${echoRedirectFixture.port}`, `127.0.0.1:${destinationFixture.port}`],
      headers: { Authorization: "Bearer header-secret" },
    }, token);
    assert.equal(redirectEcho.redirectCount, 1);
    assert.equal(destinationFixture.received.at(-1).authorization, undefined);
    assert.equal(redirectEcho.body, "[redacted]");
    const requestsBeforeBodyRedirect = destinationFixture.received.length;
    await assert.rejects(rpc(client, "ExecuteNetworkRequest", {
      sessionId: session.id, url: "http://127.0.0.1:" + fixture.port + "/redirect",
      method: "POST", body: "private-request-body",
      allowedDestinations: ["127.0.0.1:" + fixture.port, "127.0.0.1:" + destinationFixture.port],
    }, token), error => error.code === grpc.status.PERMISSION_DENIED && /cross-origin redirect.*body/.test(error.details));
    assert.equal(destinationFixture.received.length, requestsBeforeBodyRedirect);
    assert.notEqual(destinationFixture.receivedBodies.at(-1), "private-request-body");
    const targetRequestsBeforeUserinfoRedirect = destinationFixture.received.length;
    await assert.rejects(rpc(client, "ExecuteNetworkRequest", {
      sessionId: session.id, url: "http://127.0.0.1:" + userinfoRedirectFixture.port + "/redirect",
      allowedDestinations: ["127.0.0.1:" + userinfoRedirectFixture.port, "127.0.0.1:" + destinationFixture.port],
    }, token), error => error.code === grpc.status.PERMISSION_DENIED && /credentials are disallowed/.test(error.details));
    assert.equal(destinationFixture.received.length, targetRequestsBeforeUserinfoRedirect);

    const echoed = await rpc(client, "ExecuteNetworkRequest", {
      sessionId: session.id, url: `http://127.0.0.1:${fixture.port}/echo-secret?token=url-secret`,
      allowedDestinations: [`127.0.0.1:${fixture.port}`], credentialId: "network-credential",
      credentialPurpose: "network",
    }, token);
    assert.doesNotMatch(JSON.stringify(echoed), /credential-secret/);
    assert.equal(echoed.finalUrl, `http://127.0.0.1:${fixture.port}/echo-secret?token=url-secret`);
    assert.equal(echoed.body, "Bearer [redacted]");
    assert.equal(echoed.headers["x-echo-secret"], "[redacted]");
    assert.doesNotMatch(JSON.stringify(echoed), /credential-secret/);

    const customHeaderEcho = await rpc(client, "ExecuteNetworkRequest", {
      sessionId: session.id, url: `http://127.0.0.1:${fixture.port}/echo-token`,
      headers: { "x-token": "caller-secret" }, allowedDestinations: [`127.0.0.1:${fixture.port}`],
    }, token);
    assert.equal(customHeaderEcho.body, "[redacted]");
    assert.equal(customHeaderEcho.headers["x-echo-secret"], "[redacted]");

    const eventsAfterAllowed = auditEvents(dbPath, session.id);
    const credentialAudits = eventsAfterAllowed.filter(({ payload }) => payload.decision === "allowed" && payload.credentialRef === "credential:network-credential");
    assert.equal(credentialAudits.length, 2);
    assert.ok(credentialAudits.every(({ payload }) => payload.url.endsWith("/[redacted]")));
    assert.doesNotMatch(JSON.stringify(eventsAfterAllowed), /credential-secret|url-secret|echo-secret|caller-session-token/);

    const deniedUrl = `http://127.0.0.1:${fixture.port}/denied?token=denied-secret#private`;
    await assert.rejects(
      rpc(client, "ExecuteNetworkRequest", {
        sessionId: session.id, url: deniedUrl,
        allowedDestinations: ["127.0.0.1:1"],
      }, token),
      (error) => error.code === grpc.status.PERMISSION_DENIED && /destination/.test(error.details),
    );
    const deniedAudit = auditEvents(dbPath, session.id).at(-1).payload;
    assert.equal(deniedAudit.decision, "denied");
    assert.equal(deniedAudit.url, `http://127.0.0.1:${fixture.port}/[redacted]`);
    assert.doesNotMatch(JSON.stringify(deniedAudit), /user|password|denied-secret|private/);

    await assert.rejects(
      rpc(client, "ExecuteNetworkRequest", {
        sessionId: session.id, url: `http://user:password@127.0.0.1:${fixture.port}/embedded`,
        allowedDestinations: [`127.0.0.1:${fixture.port}`],
      }, token),
      (error) => error.code === grpc.status.INVALID_ARGUMENT && /credentials are disallowed/.test(error.details),
    );
    const embeddedCredentialAudit = auditEvents(dbPath, session.id).at(-1).payload;
    assert.equal(embeddedCredentialAudit.url, `http://127.0.0.1:${fixture.port}/[redacted]`);
    assert.doesNotMatch(JSON.stringify(embeddedCredentialAudit), /user|password/);

    const browser = await rpc(client, "AdmitBrowserAction", {
      sessionId: session.id, action: "navigate",
      url: `http://127.0.0.1:${fixture.port}/browser?token=browser-secret`,
    }, token);
    assert.equal(browser.admitted, true);
    await assert.rejects(
      rpc(client, "AdmitBrowserAction", { sessionId: session.id, action: "navigate", url: "http://127.0.0.1/", principal: "agent-runtime" }, token),
      (error) => error.code === grpc.status.PERMISSION_DENIED && /TURN_LEASE/.test(error.details),
    );
    assert.equal(browser.target, `http://127.0.0.1:${fixture.port}/browser`);
    const browserAudit = auditEvents(dbPath, session.id).at(-1).payload;
    assert.equal(browserAudit.target, browser.target);
    assert.doesNotMatch(JSON.stringify(browserAudit), /browser-secret/);
    const localFile = join(dir, "page #1.html");
    writeFileSync(localFile, "<h1>checked target</h1>");
    const local = await rpc(client, "AdmitBrowserAction", {
      sessionId: session.id, action: "navigate", path: "page #1.html",
    }, token);
    assert.equal(local.target, pathToFileURL(realpathSync(localFile)).href);
    await assert.rejects(
      rpc(client, "AdmitBrowserAction", { sessionId: session.id, action: "navigate", url: "http://127.0.0.1/", path: ".env", toolCallId: "ambiguous-navigation" }, token),
      (error) => error.code === grpc.status.INVALID_ARGUMENT && /exactly one/.test(error.details),
    );
    assert.equal(auditEvents(dbPath, session.id).at(-1).type, "audit.browser.denied");
    assert.equal(auditEvents(dbPath, session.id).at(-1).payload.toolCallId, "ambiguous-navigation");
    const otherSession = await rpc(client, "CreateSession", { projectRoot: dir, title: "other network session" }, token);
    const artifact = await rpc(client, "RecordArtifact", {
      sessionId: session.id, toolCallId: "browser-artifact-call", data: Buffer.from("fixture artifact"), mediaType: "text/plain",
    }, token);
    const artifactDb = new DatabaseSync(dbPath);
    const artifactRow = artifactDb.prepare("SELECT session_id, principal, tool_call_id FROM artifacts WHERE id = ?").get(artifact.id);
    assert.deepEqual({ ...artifactRow }, { session_id: session.id, principal: "electron-main", tool_call_id: "browser-artifact-call" });
    artifactDb.close();
    await assert.rejects(rpc(client, "ReadArtifact", {
      sessionId: otherSession.id, artifactId: artifact.id, offset: 0, length: 64,
    }, token), error => error.code === grpc.status.PERMISSION_DENIED);
    const artifactBytes = await rpc(client, "ReadArtifact", {
      sessionId: session.id, artifactId: artifact.id, offset: 0, length: 64,
    }, token);
    assert.equal(Buffer.from(artifactBytes.data).toString(), "fixture artifact");
    const artifactPath = join(dirname(dbPath), "host.sqlite.artifacts", artifact.id);
    chmodSync(artifactPath, 0o600);
    writeFileSync(artifactPath, Buffer.alloc(1024 * 1024 + 1));
    await assert.rejects(rpc(client, "ReadArtifact", {
      sessionId: session.id, artifactId: artifact.id, offset: 0, length: 64,
    }, token), error => error.code === grpc.status.INVALID_ARGUMENT && /corrupted/.test(error.details));
    await assert.rejects(
      rpc(client, "AdmitBrowserAction", { sessionId: session.id, action: "navigate", path: ".env" }, token),
      error => error.code === grpc.status.PERMISSION_DENIED && /sensitive file/.test(error.details),
    );
    await assert.rejects(
      rpc(client, "AdmitBrowserAction", { sessionId: session.id, action: "navigate", url: "file://" + join(dir, ".env") }, token),
      error => error.code === grpc.status.PERMISSION_DENIED && /sensitive file/.test(error.details),
    );

    const pendingNetworkRequest = fixture.waitForRequest();
    const pendingNetworkCall = rpc(client, "ExecuteNetworkRequest", {
      sessionId: session.id, url: "http://127.0.0.1:" + fixture.port + "/slow",
      allowedDestinations: ["127.0.0.1:" + fixture.port], timeoutMs: 4_000,
      idempotencyKey: "network-revoked-in-flight",
    }, token);
    await pendingNetworkRequest;
    const revokeDb = new DatabaseSync(dbPath);
    revokeDb.prepare("UPDATE capability_grants SET revoked = 1 WHERE session_id = ? AND capability = 'network.outbound'").run(session.id);
    revokeDb.close();
    await assert.rejects(pendingNetworkCall, error => error.code === grpc.status.PERMISSION_DENIED && /not granted/.test(error.details));
    const noNetworkResult = new DatabaseSync(dbPath);
    assert.equal(noNetworkResult.prepare("SELECT COUNT(*) AS count FROM idempotency WHERE session_id = ? AND idempotency_key = ?").get(session.id, "network-revoked-in-flight").count, 0);
    noNetworkResult.close();
    grant(dbPath, session.id, dir, "network.outbound");

    insertExpiredTurn(dbPath, session.id, "network-expired-in-flight");
    const activeDb = new DatabaseSync(dbPath);
    activeDb.prepare("UPDATE turns SET lease_expires_at_ms = ? WHERE id = ?").run(Date.now() + 60_000, "network-expired-in-flight");
    activeDb.close();
    const inFlightRequest = fixture.waitForRequest();
    const pendingExpiryCall = rpc(client, "ExecuteNetworkRequest", {
      sessionId: session.id, turnId: "network-expired-in-flight", runtimeGeneration: 1,
      owner: "agent-runtime", leaseToken: "network-expired-in-flight_token", principal: "agent-runtime",
      url: `http://127.0.0.1:${fixture.port}/controlled`, allowedDestinations: [`127.0.0.1:${fixture.port}`],
      timeoutMs: 4_000, idempotencyKey: "network-expired-in-flight-key",
    }, token);
    await inFlightRequest;
    const expireDb = new DatabaseSync(dbPath);
    expireDb.prepare("UPDATE turns SET lease_expires_at_ms = 1 WHERE id = ?").run("network-expired-in-flight");
    expireDb.close();
    fixture.releaseResponse();
    await assert.rejects(pendingExpiryCall, error => error.code === grpc.status.PERMISSION_DENIED && /LEASE_EXPIRED/.test(error.details));
    const expiredDb = new DatabaseSync(dbPath);
    assert.equal(expiredDb.prepare(
      "SELECT COUNT(*) AS count FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
    ).get(session.id, "network-expired-in-flight-key").count, 0);
    assert.deepEqual({ ...expiredDb.prepare(
      "SELECT status, error_code FROM turns WHERE id = ?",
    ).get("network-expired-in-flight") }, { status: "interrupted", error_code: "lease_expired" });
    expiredDb.close();
    const expiryEvents = auditEvents(dbPath, session.id);
    const expiryAudits = expiryEvents.filter(event => event.type === "audit.network.request" && event.payload.turnId === "network-expired-in-flight");
    assert.equal(expiryAudits.length, 1);
    assert.equal(expiryAudits[0].payload.decision, "denied");
    assert.equal(expiryAudits[0].payload.outcome, "unknown");
    assert.ok(expiryEvents.some(event => event.type === "turn.interrupted" &&
      event.payload.turnId === "network-expired-in-flight" && event.payload.reason === "lease_expired"));

    insertExpiredTurn(dbPath, session.id, "network-expired");
    await assert.rejects(
      rpc(client, "ExecuteNetworkRequest", {
        sessionId: session.id, turnId: "network-expired", runtimeGeneration: 1,
        owner: "agent-runtime", leaseToken: "network-expired_token",
        principal: "agent-runtime", url: allowedUrl, allowedDestinations: [`127.0.0.1:${fixture.port}`],
      }, token),
      (error) => error.code === grpc.status.PERMISSION_DENIED && /LEASE_EXPIRED/.test(error.details),
    );
    const dbAfterExpiredNetwork = new DatabaseSync(dbPath);
    const expiredTurn = dbAfterExpiredNetwork
      .prepare("SELECT status, error_code FROM turns WHERE id = ?")
      .get("network-expired");
    assert.equal(expiredTurn.status, "interrupted");
    assert.equal(expiredTurn.error_code, "lease_expired");
    dbAfterExpiredNetwork.close();

    insertExpiredTurn(dbPath, session.id, "browser-expired");
    await assert.rejects(
      rpc(client, "AdmitBrowserAction", {
        sessionId: session.id, turnId: "browser-expired", runtimeGeneration: 1,
        owner: "agent-runtime", leaseToken: "browser-expired_token", principal: "agent-runtime",
        action: "navigate", url: `http://127.0.0.1:${fixture.port}/stale`,
      }, token),
      (error) => error.code === grpc.status.PERMISSION_DENIED && /LEASE_EXPIRED/.test(error.details),
    );
    assert.equal(auditEvents(dbPath, session.id).some((event) =>
      event.type.startsWith("audit.browser.") && event.payload.turnId === "browser-expired",
    ), false);

    const slowSeen = fixture.waitForRequest();
    const slowCall = new Promise((resolveCall, rejectCall) => {
      const call = client.ExecuteNetworkRequest({
        sessionId: session.id, url: `http://127.0.0.1:${fixture.port}/slow`,
        allowedDestinations: [`127.0.0.1:${fixture.port}`], timeoutMs: 4_000,
        idempotencyKey: "network-cancelled",
      }, metadata(token), { deadline: new Date(Date.now() + 5_000) }, (error, response) => {
        if (error) rejectCall(error);
        else resolveCall(response);
      });
      void slowSeen.then(() => call.cancel());
    });
    await assert.rejects(slowCall, (error) => error.code === grpc.status.CANCELLED);
    await fixture.slowAbort;
    const cancellation = auditEvents(dbPath, session.id).at(-1).payload;
    assert.equal(cancellation.decision, "cancelled");
    assert.equal(cancellation.outcome, "unknown");
    assert.ok(cancellation.url.endsWith("/[redacted]"));
    const dbAfterCancelledNetwork = new DatabaseSync(dbPath);
    assert.equal(dbAfterCancelledNetwork.prepare(
      "SELECT COUNT(*) AS count FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
    ).get(session.id, "network-cancelled").count, 0);
    dbAfterCancelledNetwork.close();
    const beforeTimeout = auditEvents(dbPath, session.id).filter(event => event.type === "audit.network.request").length;
    await assert.rejects(rpc(client, "ExecuteNetworkRequest", {
      sessionId: session.id, url: `http://127.0.0.1:${fixture.port}/slow`,
      allowedDestinations: [`127.0.0.1:${fixture.port}`], timeoutMs: 100,
      idempotencyKey: "network-timeout",
    }, token), error => error.code === grpc.status.DEADLINE_EXCEEDED);
    const timeoutAudits = auditEvents(dbPath, session.id).filter(event => event.type === "audit.network.request");
    assert.equal(timeoutAudits.length, beforeTimeout + 1);
    assert.equal(timeoutAudits.at(-1).payload.decision, "timed_out");
    assert.equal(timeoutAudits.at(-1).payload.outcome, "unknown");
    const timeoutDb = new DatabaseSync(dbPath);
    assert.equal(timeoutDb.prepare(
      "SELECT COUNT(*) AS count FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
    ).get(session.id, "network-timeout").count, 0);
    timeoutDb.close();
  } finally {
    client.close();
    await new Promise((resolveClose) => fixture.server.close(resolveClose));
    await new Promise((resolveClose) => userinfoRedirectFixture.server.close(resolveClose));
    await new Promise((resolveClose) => echoRedirectFixture.server.close(resolveClose));
    await new Promise((resolveClose) => destinationFixture.server.close(resolveClose));
    await new Promise((resolveClose) => dnsFixture.server.close(resolveClose));
    await host.stop();
  }
});
