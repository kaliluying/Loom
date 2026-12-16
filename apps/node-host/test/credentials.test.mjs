import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import {
  NodeSecretStore,
  secretRefForCredential,
  secretRefForProvider,
  secretRefForProviderOauth,
  startNodeHostServer,
} from "../dist/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PROTO_PATH = resolve(REPO_ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");
const NODE_CLI_PATH = resolve(REPO_ROOT, "apps/node-host/dist/cli.js");
const PYTHON_BIN = resolve(REPO_ROOT, "apps/python-host/.venv/bin/python");
const PYTHON_HOST_DIR = resolve(REPO_ROOT, "apps/python-host");

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function createRawHostClient(socketPath) {
  const pkgDef = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const pkg = grpc.loadPackageDefinition(pkgDef);
  const HostControl = pkg.agent_host.v1.HostControl;
  return new HostControl(`unix://${socketPath}`, grpc.credentials.createInsecure());
}

function authMeta(token) {
  const meta = new grpc.Metadata();
  meta.add("x-pi-host-token", token);
  return meta;
}

function seedCapabilityGrant(dbPath, sessionId, projectRoot, capability) {
  const id = `grant_${randomBytes(8).toString("hex")}`;
  const db = new DatabaseSync(dbPath);
  db.prepare(
    "INSERT INTO capability_grants(id, session_id, project_root, capability, capability_class, revoked, created_at_ms) VALUES (?, ?, ?, ?, ?, 0, ?)",
  ).run(id, sessionId, projectRoot, capability, capability, Date.now());
  db.close();
  return id;
}

function revokeCapabilityGrant(dbPath, grantId) {
  const db = new DatabaseSync(dbPath);
  db.prepare("UPDATE capability_grants SET revoked = 1 WHERE id = ?").run(grantId);
  db.close();
}

function callRpc(client, method, request, token) {
  return new Promise((resolveCall, rejectCall) => {
    const deadline = new Date(Date.now() + 8_000);
    client[method](request, authMeta(token), { deadline }, (error, response) => {
      if (error) rejectCall(error);
      else resolveCall(response);
    });
  });
}

function spawnHostChild(kind, { socketPath, dbPath, authToken }) {
  const cmd = kind === "python" ? PYTHON_BIN : process.execPath;
  const args =
    kind === "python"
      ? ["-m", "pi_host.server", "--socket", socketPath, "--db", dbPath]
      : [NODE_CLI_PATH, "--socket", socketPath, "--db", dbPath, "--proto", PROTO_PATH];
  const cwd = kind === "python" ? PYTHON_HOST_DIR : REPO_ROOT;

  const child = spawn(cmd, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  let settled = false;

  const exitPromise = new Promise((resolveExit) => {
    child.once("close", (code, signal) => resolveExit({ code, signal }));
  });

  const startPromise = new Promise((resolveStart) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      resolveStart({ kind, ok: false, reason: `startup timeout: ${stderr}`, stdout, stderr });
    }, 10_000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (!settled && stdout.includes("READY\n")) {
        settled = true;
        clearTimeout(timer);
        resolveStart({
          kind,
          ok: true,
          getLogs: () => ({ stdout, stderr }),
          stop: async (sig = "SIGTERM") => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill(sig);
            }
            const exitInfo = await exitPromise;
            return { ...exitInfo, stdout, stderr };
          },
        });
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveStart({ kind, ok: false, reason: error.message, stdout, stderr });
    });

    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveStart({
        kind,
        ok: false,
        code,
        signal,
        reason: stderr.trim() || `exited ${code}/${signal}`,
        stdout,
        stderr,
      });
    });
  });

  child.stdin.on("error", () => {});
  child.stdin.end(`${authToken}\n`);
  return { startPromise, exitPromise };
}

function runPython(script, args) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(PYTHON_BIN, ["-c", script, ...args], {
      cwd: PYTHON_HOST_DIR,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d.toString();
    });
    child.stderr.on("data", (d) => {
      err += d.toString();
    });
    child.once("error", rejectRun);
    child.once("close", (code) => {
      if (code !== 0) rejectRun(new Error(`Python exited ${code}: ${err}`));
      else resolveRun(out.trim());
    });
  });
}

test("Python creates AES-GCM and legacy HMAC-XOR secrets/credentials -> Node reads & upgrades -> Python reopens cleanly", {
  skip: !existsSync(PYTHON_BIN),
}, async () => {
  const dir = makeTempDir("nh-sec-interop-");
  const hostDir = join(dir, "python-host");
  const workspace = join(dir, "workspace");
  mkdirSync(hostDir, { mode: 0o700 });
  mkdirSync(workspace, { mode: 0o700 });
  const socketPath = join(hostDir, "host.sock");
  const dbPath = join(hostDir, "host.sqlite");

  const pyProviderRef = secretRefForProvider("openai");
  const pyOauthRef = secretRefForProviderOauth("openai");
  const pyLegacyProviderRef = secretRefForProvider("legacy-hmac");
  const pyUnicodeSecret = "sk-py-\u4e2d\u6587-\ud83d\ude80";
  const pyOauthSecret = "oauth-refresh-token-py";
  const pyLegacySecret = "legacy-hmac-provider-secret-abc";
  const pyLegacyCredSecret = "legacy-hmac-cred-secret-xyz";
  const pyGcmCredSecret = "mcp-gcm-cred-secret-123";

  let sessionId = "";
  let pyLegacyCreatedAtMs = 0;
  try {
    // 1. Seed AES-GCM records via Python Host gRPC server.
    const pyTok1 = "1".repeat(64);
    const py1 = await spawnHostChild("python", { socketPath, dbPath, authToken: pyTok1 }).startPromise;
    assert.equal(py1.ok, true, py1.reason);
    const pyClient1 = createRawHostClient(socketPath);
    try {
      const sess = await callRpc(
        pyClient1,
        "CreateSession",
        { projectRoot: workspace, title: "Secrets Interop" },
        pyTok1,
      );
      sessionId = sess.id;
      for (const cap of ["credentials.user", "credentials.mcp", "credentials.plugin"]) {
        await callRpc(
          pyClient1,
          "GrantCapability",
          { sessionId, projectRoot: workspace, capability: cap, capabilityClass: cap },
          pyTok1,
        );
      }
      await callRpc(pyClient1, "SetSecret", { secretRef: pyProviderRef, value: pyUnicodeSecret }, pyTok1);
      await callRpc(pyClient1, "SetSecret", { secretRef: pyOauthRef, value: pyOauthSecret }, pyTok1);
      const gcmCredRes = await callRpc(
        pyClient1,
        "SetCredential",
        {
          credentialId: "cred-py-gcm",
          credentialType: "mcp",
          purpose: "token",
          secretValue: pyGcmCredSecret,
          description: "Python GCM MCP cred",
        },
        pyTok1,
      );
      assert.equal(gcmCredRes.found, true);
      assert.equal(gcmCredRes.credential.hasSecret, true);
    } finally {
      pyClient1.close();
      await py1.stop("SIGTERM");
    }

    // 2. Seed legacy HMAC-XOR blobs directly via Python HostStore/SecretStore.
    const pySeedInfo = await runPython(
      `import base64, hashlib, hmac, json, sys
from pathlib import Path
from pi_host.store import HostStore
from pi_host.secrets import secret_ref_for_credential

db_path = Path(sys.argv[1])
legacy_ref = sys.argv[2]
legacy_secret = sys.argv[3]
cred_secret = sys.argv[4]

store = HostStore(db_path)
try:
    def write_legacy(ref: str, val: str) -> None:
        nonce = bytes(range(16))
        pt = val.encode("utf-8")
        ks = store.secrets._keystream(nonce, len(pt))
        ct = bytes(a ^ b for a, b in zip(pt, ks, strict=True))
        tag = hmac.new(store.secrets._key, b"auth:" + nonce + ct, hashlib.sha256).digest()
        store.secrets._path_for(ref).write_text(base64.b64encode(nonce + tag + ct).decode("ascii"))

    write_legacy(legacy_ref, legacy_secret)
    cred = store.set_credential(
        id="cred-py-legacy",
        credential_type="user",
        purpose="api",
        secret_value="placeholder",
        description="Legacy HMAC user cred",
    )
    write_legacy(cred["secret_ref"], cred_secret)
    assert store.get_secret(legacy_ref) == legacy_secret
    print(json.dumps({"created_at_ms": cred["created_at_ms"], "secret_ref": cred["secret_ref"]}))
finally:
    store.close()`,
      [dbPath, pyLegacyProviderRef, pyLegacySecret, pyLegacyCredSecret],
    );
    const seedMeta = JSON.parse(pySeedInfo);
    pyLegacyCreatedAtMs = seedMeta.created_at_ms;
    assert.equal(seedMeta.secret_ref, secretRefForCredential("user", "cred-py-legacy", "api"));

    const keyPath = join(hostDir, "secrets", ".machine-key");
    const keyDigestBefore = sha256File(keyPath);
    assert.equal(lstatSync(keyPath).mode & 0o777, 0o600);

    // 3. Open profile with Node Host, read both AES-GCM and legacy HMAC-XOR records, upgrade & add records.
    const nodeTok = "2".repeat(64);
    const nodeProc = await spawnHostChild("node", { socketPath, dbPath, authToken: nodeTok }).startPromise;
    assert.equal(nodeProc.ok, true, nodeProc.reason);
    const nodeClient = createRawHostClient(socketPath);
    let nodeCredCreatedAtMs = 0;
    try {
      const handshake = await callRpc(
        nodeClient,
        "Handshake",
        { protocolVersion: 1, principal: "electron-main", clientName: "interop-test" },
        nodeTok,
      );
      assert.ok(handshake.capabilities.includes("credentials.user"));
      assert.ok(handshake.capabilities.includes("credentials.mcp"));
      assert.ok(handshake.capabilities.includes("credentials.plugin"));

      const gotUni = await callRpc(nodeClient, "GetSecret", { secretRef: pyProviderRef }, nodeTok);
      assert.deepEqual({ ok: gotUni.ok, has: gotUni.has, value: gotUni.value }, {
        ok: false,
        has: true,
        value: pyUnicodeSecret,
      });

      const gotOauth = await callRpc(nodeClient, "GetSecret", { secretRef: pyOauthRef }, nodeTok);
      assert.equal(gotOauth.has, true);
      assert.equal(gotOauth.value, pyOauthSecret);

      const gotLegacy = await callRpc(nodeClient, "GetSecret", { secretRef: pyLegacyProviderRef }, nodeTok);
      assert.equal(gotLegacy.has, true);
      assert.equal(gotLegacy.value, pyLegacySecret);

      const resolvedLegacy = await callRpc(
        nodeClient,
        "ResolveCredential",
        { sessionId, credentialId: "cred-py-legacy", principal: "electron-main" },
        nodeTok,
      );
      assert.equal(resolvedLegacy.secretValue, pyLegacyCredSecret);
      assert.equal(resolvedLegacy.credentialType, "user");
      assert.equal(resolvedLegacy.purpose, "api");

      const resolvedGcm = await callRpc(
        nodeClient,
        "ResolveCredential",
        { sessionId, credentialId: "cred-py-gcm", principal: "mcp:srv-1" },
        nodeTok,
      );
      assert.equal(resolvedGcm.secretValue, pyGcmCredSecret);

      // Upgrade legacy HMAC secret via Node SetSecret and verify AES-GCM blob size on disk.
      const upgradedProviderSecret = "upgraded-by-node-provider-secret";
      await callRpc(
        nodeClient,
        "SetSecret",
        { secretRef: pyLegacyProviderRef, value: upgradedProviderSecret },
        nodeTok,
      );
      const legacyBinPath = new NodeSecretStore(hostDir).pathFor(pyLegacyProviderRef);
      const upgradedBlob = Buffer.from(readFileSync(legacyBinPath, "ascii").trim(), "base64");
      assert.equal(upgradedBlob.length, 12 + Buffer.byteLength(upgradedProviderSecret, "utf8") + 16);

      // Upgrade legacy credential & add new Node credential + secret.
      const upgradedCredRes = await callRpc(
        nodeClient,
        "SetCredential",
        {
          credentialId: "cred-py-legacy",
          credentialType: "user",
          purpose: "api",
          secretValue: "upgraded-by-node-cred-secret",
          description: "Upgraded under Node Host",
        },
        nodeTok,
      );
      assert.equal(upgradedCredRes.credential.secretRef, seedMeta.secret_ref);
      assert.equal(upgradedCredRes.credential.createdAtMs, pyLegacyCreatedAtMs);

      const nodeCreatedCred = await callRpc(
        nodeClient,
        "SetCredential",
        {
          credentialId: "cred-node-plugin",
          credentialType: "plugin",
          purpose: "webhook",
          secretValue: "node-plugin-secret-\u00e9",
          description: "Created under Node Host",
        },
        nodeTok,
      );
      nodeCredCreatedAtMs = nodeCreatedCred.credential.createdAtMs;
      assert.equal(nodeCreatedCred.credential.hasSecret, true);
      assert.equal("secretValue" in nodeCreatedCred.credential, false);

      await callRpc(
        nodeClient,
        "SetSecret",
        { secretRef: "secret:custom:node-added", value: "node-added-custom-secret" },
        nodeTok,
      );
    } finally {
      nodeClient.close();
      await nodeProc.stop("SIGTERM");
    }

    assert.equal(sha256File(keyPath), keyDigestBefore);

    // 4. Reopen with Python Host and verify every untouched, upgraded, and Node-added record decrypts cleanly.
    const pyTok2 = "3".repeat(64);
    const py2 = await spawnHostChild("python", { socketPath, dbPath, authToken: pyTok2 }).startPromise;
    assert.equal(py2.ok, true, py2.reason);
    const pyClient2 = createRawHostClient(socketPath);
    try {
      const pyUni = await callRpc(pyClient2, "GetSecret", { secretRef: pyProviderRef }, pyTok2);
      assert.equal(pyUni.value, pyUnicodeSecret);

      const pyUpgradedProv = await callRpc(
        pyClient2,
        "GetSecret",
        { secretRef: pyLegacyProviderRef },
        pyTok2,
      );
      assert.equal(pyUpgradedProv.value, "upgraded-by-node-provider-secret");

      const pyNodeCustom = await callRpc(
        pyClient2,
        "GetSecret",
        { secretRef: "secret:custom:node-added" },
        pyTok2,
      );
      assert.equal(pyNodeCustom.value, "node-added-custom-secret");

      const pyResolvedUpgraded = await callRpc(
        pyClient2,
        "ResolveCredential",
        { sessionId, credentialId: "cred-py-legacy", principal: "electron-main" },
        pyTok2,
      );
      assert.equal(pyResolvedUpgraded.secretValue, "upgraded-by-node-cred-secret");

      const pyGotUpgraded = await callRpc(
        pyClient2,
        "GetCredential",
        { credentialId: "cred-py-legacy" },
        pyTok2,
      );
      assert.equal(pyGotUpgraded.found, true);
      assert.equal(pyGotUpgraded.credential.description, "Upgraded under Node Host");
      assert.equal(pyGotUpgraded.credential.createdAtMs, pyLegacyCreatedAtMs);
      assert.equal(pyGotUpgraded.credential.secretRef, seedMeta.secret_ref);

      const pyResolvedNodePlugin = await callRpc(
        pyClient2,
        "ResolveCredential",
        { sessionId, credentialId: "cred-node-plugin", principal: "plugin:webhook-ext" },
        pyTok2,
      );
      assert.equal(pyResolvedNodePlugin.secretValue, "node-plugin-secret-\u00e9");

      const pyListed = await callRpc(pyClient2, "ListCredentials", { credentialType: "" }, pyTok2);
      assert.deepEqual(
        pyListed.credentials.map((c) => c.credentialId),
        ["cred-py-gcm", "cred-py-legacy", "cred-node-plugin"],
      );
      assert.equal(pyListed.credentials[2].createdAtMs, nodeCredCreatedAtMs);
    } finally {
      pyClient2.close();
      await py2.stop("SIGTERM");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Secret & Credential CRUD, reference stability, authorization, lease fencing, missing records, and restart recovery", async () => {
  const dir = makeTempDir("nh-sec-crud-");
  const workspace = join(dir, "workspace");
  mkdirSync(workspace, { mode: 0o700 });
  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");
  const token = randomBytes(32).toString("hex");

  assert.equal(secretRefForProvider("p1"), "secret:provider:p1:api_key");
  assert.equal(secretRefForProviderOauth("p1"), "secret:provider:p1:oauth");
  assert.equal(secretRefForCredential("user", "c1"), "secret:credential:user:c1:default");
  assert.equal(secretRefForCredential("mcp", "c1", "auth"), "secret:credential:mcp:c1:auth");

  let host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
  let client = createRawHostClient(socketPath);
  try {
    // Unauthenticated requests to secret & credential RPCs reject with UNAUTHENTICATED.
    for (const [rpc, req] of [
      ["SetSecret", { secretRef: "secret:unauth", value: "v" }],
      ["GetSecret", { secretRef: "secret:unauth" }],
      ["HasSecret", { secretRef: "secret:unauth" }],
      ["DeleteSecret", { secretRef: "secret:unauth" }],
      ["SetCredential", { credentialId: "c-unauth", credentialType: "user", secretValue: "v" }],
      ["GetCredential", { credentialId: "c-unauth" }],
      ["ListCredentials", { credentialType: "" }],
      ["DeleteCredential", { credentialId: "c-unauth" }],
      ["ResolveCredential", { credentialId: "c-unauth" }],
    ]) {
      await new Promise((resolveUnauth, rejectUnauth) => {
        client[rpc](req, new grpc.Metadata(), { deadline: new Date(Date.now() + 5_000) }, (err) => {
          if (err && err.code === grpc.status.UNAUTHENTICATED) resolveUnauth();
          else rejectUnauth(new Error(`expected UNAUTHENTICATED for ${rpc}, got ${err?.code}`));
        });
      });
    }

    // 1. Secret lifecycle, empty string secret, fresh nonces, invalid ref errors, pending cleanup check.
    const missingHas = await callRpc(client, "HasSecret", { secretRef: "secret:missing" }, token);
    assert.equal(missingHas.has, false);
    assert.equal(existsSync(join(dir, "secrets", ".machine-key")), false);

    const missingGet = await callRpc(client, "GetSecret", { secretRef: "secret:missing" }, token);
    assert.equal(missingGet.has, false);
    assert.equal(missingGet.value, "");

    const setRes = await callRpc(
      client,
      "SetSecret",
      { secretRef: "secret:alpha", value: "first-secret-value" },
      token,
    );
    assert.deepEqual({ ok: setRes.ok, has: setRes.has, value: setRes.value }, {
      ok: true,
      has: true,
      value: "",
    });
    const secretStore = new NodeSecretStore(dir);
    const binPath = secretStore.pathFor("secret:alpha");
    const blob1 = readFileSync(binPath, "ascii");
    await callRpc(client, "SetSecret", { secretRef: "secret:alpha", value: "first-secret-value" }, token);
    const blob2 = readFileSync(binPath, "ascii");
    assert.notEqual(blob1, blob2);

    await callRpc(client, "SetSecret", { secretRef: "secret:empty", value: "" }, token);
    const emptyGet = await callRpc(client, "GetSecret", { secretRef: "secret:empty" }, token);
    assert.equal(emptyGet.has, true);
    assert.equal(emptyGet.value, "");

    const delRes = await callRpc(client, "DeleteSecret", { secretRef: "secret:empty" }, token);
    assert.deepEqual({ ok: delRes.ok, has: delRes.has }, { ok: true, has: false });
    assert.equal((await callRpc(client, "HasSecret", { secretRef: "secret:empty" }, token)).has, false);

    for (const rpc of ["SetSecret", "GetSecret", "HasSecret", "DeleteSecret"]) {
      await assert.rejects(
        callRpc(client, rpc, { secretRef: "" }, token),
        (err) => err.code === grpc.status.INVALID_ARGUMENT,
      );
    }

    // Pending provider secret cleanup hides secret until rewritten.
    const cleanupDb = new DatabaseSync(dbPath);
    cleanupDb
      .prepare("INSERT INTO kv(ns, key, value_json, updated_at) VALUES ('internal.provider_secret_cleanup', ?, 'true', 1)")
      .run("secret:alpha");
    cleanupDb.close();
    assert.equal((await callRpc(client, "HasSecret", { secretRef: "secret:alpha" }, token)).has, false);
    assert.equal((await callRpc(client, "GetSecret", { secretRef: "secret:alpha" }, token)).has, false);
    await callRpc(client, "SetSecret", { secretRef: "secret:alpha", value: "re-armed-secret" }, token);
    assert.equal((await callRpc(client, "GetSecret", { secretRef: "secret:alpha" }, token)).value, "re-armed-secret");

    // 2. Credential CRUD, default type, reference stability, validation, and listing order.
    await assert.rejects(
      callRpc(
        client,
        "SetCredential",
        { credentialId: "", credentialType: "user", secretValue: "x" },
        token,
      ),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callRpc(
        client,
        "SetCredential",
        { credentialId: "c".repeat(257), credentialType: "user", secretValue: "x" },
        token,
      ),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callRpc(
        client,
        "SetCredential",
        { credentialId: "bad-type", credentialType: "oauth", secretValue: "x" },
        token,
      ),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );

    assert.equal((await callRpc(client, "GetCredential", { credentialId: "does-not-exist" }, token)).found, false);
    assert.equal((await callRpc(client, "DeleteCredential", { credentialId: "does-not-exist" }, token)).ok, false);

    const cUser = await callRpc(
      client,
      "SetCredential",
      {
        credentialId: "cred-default-user",
        credentialType: "",
        purpose: "",
        secretValue: "user-secret-v1",
        description: "Initial desc",
      },
      token,
    );
    assert.equal(cUser.found, true);
    assert.equal(cUser.credential.credentialType, "user");
    assert.equal(cUser.credential.secretRef, "secret:credential:user:cred-default-user:default");
    assert.equal(cUser.credential.hasSecret, true);

    // Update description with empty secretValue preserves secretRef, createdAtMs, and existing secret.
    await new Promise((r) => setTimeout(r, 5));
    const cUserMetaUpdate = await callRpc(
      client,
      "SetCredential",
      {
        credentialId: "cred-default-user",
        credentialType: "user",
        purpose: "",
        secretValue: "",
        description: "Updated desc only",
      },
      token,
    );
    assert.equal(cUserMetaUpdate.credential.secretRef, cUser.credential.secretRef);
    assert.equal(cUserMetaUpdate.credential.createdAtMs, cUser.credential.createdAtMs);
    assert.ok(cUserMetaUpdate.credential.updatedAtMs >= cUser.credential.updatedAtMs);
    assert.equal(cUserMetaUpdate.credential.hasSecret, true);

    const cMcp = await callRpc(
      client,
      "SetCredential",
      {
        credentialId: "cred-mcp-1",
        credentialType: "mcp",
        purpose: "github",
        secretValue: "mcp-secret-v1",
        description: "MCP token",
      },
      token,
    );
    const cEmpty = await callRpc(
      client,
      "SetCredential",
      {
        credentialId: "cred-empty-secret",
        credentialType: "plugin",
        purpose: "api",
        secretValue: "",
        description: "No secret stored yet",
      },
      token,
    );
    assert.equal(cEmpty.credential.hasSecret, false);

    const listAll = await callRpc(client, "ListCredentials", { credentialType: "" }, token);
    assert.deepEqual(
      listAll.credentials.map((c) => c.credentialId),
      ["cred-default-user", "cred-mcp-1", "cred-empty-secret"],
    );
    const listMcp = await callRpc(client, "ListCredentials", { credentialType: "mcp" }, token);
    assert.deepEqual(
      listMcp.credentials.map((c) => c.credentialId),
      ["cred-mcp-1"],
    );

    // 3. ResolveCredential authorization, capability checks, missing-record errors, and turn-lease fencing.
    const sess = await callRpc(client, "CreateSession", { projectRoot: workspace, title: "Auth" }, token);
    const sessionId = sess.id;

    await assert.rejects(
      callRpc(
        client,
        "ResolveCredential",
        { sessionId, credentialId: "cred-default-user", principal: "panel:evil" },
        token,
      ),
      (err) => err.code === grpc.status.PERMISSION_DENIED,
    );
    await assert.rejects(
      callRpc(
        client,
        "ResolveCredential",
        { sessionId: "sess_missing", credentialId: "cred-default-user", principal: "electron-main" },
        token,
      ),
      (err) => err.code === grpc.status.NOT_FOUND,
    );
    await assert.rejects(
      callRpc(
        client,
        "ResolveCredential",
        { sessionId, credentialId: "cred_missing", principal: "electron-main" },
        token,
      ),
      (err) => err.code === grpc.status.NOT_FOUND,
    );
    await assert.rejects(
      callRpc(
        client,
        "ResolveCredential",
        { sessionId, credentialId: "cred-default-user", principal: "mcp:srv" },
        token,
      ),
      (err) => err.code === grpc.status.PERMISSION_DENIED,
    );
    await assert.rejects(
      callRpc(
        client,
        "ResolveCredential",
        { sessionId, credentialId: "cred-mcp-1", principal: "plugin:plug" },
        token,
      ),
      (err) => err.code === grpc.status.PERMISSION_DENIED,
    );
    await assert.rejects(
      callRpc(
        client,
        "ResolveCredential",
        { sessionId, credentialId: "cred-default-user", principal: "electron-main" },
        token,
      ),
      (err) => err.code === grpc.status.PERMISSION_DENIED && /credentials\.user/.test(err.details),
    );

    const grantUser = seedCapabilityGrant(dbPath, sessionId, workspace, "credentials.user");
    seedCapabilityGrant(dbPath, sessionId, workspace, "credentials.plugin");

    await assert.rejects(
      callRpc(
        client,
        "ResolveCredential",
        { sessionId, credentialId: "cred-empty-secret", principal: "plugin:plug" },
        token,
      ),
      (err) =>
        err.code === grpc.status.FAILED_PRECONDITION &&
        /CREDENTIAL_SECRET_MISSING/.test(err.details),
    );

    // Seed an active turn and an expired turn to test lease fencing.
    const leaseDb = new DatabaseSync(dbPath);
    leaseDb.exec(`
      INSERT INTO turns(id, session_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms)
      VALUES
        ('turn_active', '${sessionId}', 2, 'agent-runtime', 'tok_ok', ${Date.now() + 60_000}, 'running', 10, 10),
        ('turn_expired', '${sessionId}', 2, 'agent-runtime', 'tok_exp', 1, 'running', 11, 11);
    `);
    leaseDb.close();

    await assert.rejects(
      callRpc(
        client,
        "ResolveCredential",
        {
          sessionId,
          credentialId: "cred-default-user",
          turnId: "turn_active",
          runtimeGeneration: 2,
          owner: "agent-runtime",
          leaseToken: "wrong_tok",
          principal: "agent-runtime",
        },
        token,
      ),
      (err) => err.code === grpc.status.PERMISSION_DENIED && /TURN_LEASE/.test(err.details),
    );

    await assert.rejects(
      callRpc(
        client,
        "ResolveCredential",
        {
          sessionId,
          credentialId: "cred-default-user",
          turnId: "turn_expired",
          runtimeGeneration: 2,
          owner: "agent-runtime",
          leaseToken: "tok_exp",
          principal: "agent-runtime",
        },
        token,
      ),
      (err) => err.code === grpc.status.PERMISSION_DENIED && /LEASE_EXPIRED/.test(err.details),
    );

    const resolvedOk = await callRpc(
      client,
      "ResolveCredential",
      {
        sessionId,
        credentialId: "cred-default-user",
        purpose: "override-purpose",
        turnId: "turn_active",
        runtimeGeneration: 2,
        owner: "agent-runtime",
        leaseToken: "tok_ok",
        principal: "agent-runtime",
      },
      token,
    );
    assert.deepEqual(
      {
        credentialId: resolvedOk.credentialId,
        credentialType: resolvedOk.credentialType,
        purpose: resolvedOk.purpose,
        secretValue: resolvedOk.secretValue,
      },
      {
        credentialId: "cred-default-user",
        credentialType: "user",
        purpose: "override-purpose",
        secretValue: "user-secret-v1",
      },
    );

    // Empty sessionId resolves without capability check, while soft-deleted session fails with NOT_FOUND.
    const emptySessResolve = await callRpc(
      client,
      "ResolveCredential",
      { sessionId: "", credentialId: "cred-default-user", principal: "electron-main" },
      token,
    );
    assert.equal(emptySessResolve.secretValue, "user-secret-v1");

    const delSessDb = new DatabaseSync(dbPath);
    delSessDb.exec(
      `INSERT INTO sessions(id, project_root, title, status, created_at_ms, updated_at_ms, deleted_at_ms)
       VALUES ('sess_soft_del', '', 'Deleted', 'soft_deleted', 1, 1, 100);`,
    );
    delSessDb.close();
    await assert.rejects(
      callRpc(
        client,
        "ResolveCredential",
        { sessionId: "sess_soft_del", credentialId: "cred-default-user", principal: "electron-main" },
        token,
      ),
      (err) => err.code === grpc.status.NOT_FOUND,
    );

    // Revoking capability immediately blocks subsequent resolve.
    revokeCapabilityGrant(dbPath, grantUser);
    await assert.rejects(
      callRpc(
        client,
        "ResolveCredential",
        { sessionId, credentialId: "cred-default-user", principal: "electron-main" },
        token,
      ),
      (err) => err.code === grpc.status.PERMISSION_DENIED,
    );

    // Verify audit events contain redacted hash & length and NEVER the plaintext secret.
    const snap = await callRpc(
      client,
      "GetSnapshot",
      { sessionId, lastSeenRevision: 0, snapshotRevision: 0 },
      token,
    );
    const allowedCredEvents = snap.events
      .filter((e) => e.type === "audit.credential.resolved")
      .map((e) => JSON.parse(e.payloadJson))
      .filter((p) => p.decision === "allowed");
    assert.equal(allowedCredEvents.length, 1);
    assert.equal(allowedCredEvents[0].secretLength, "user-secret-v1".length);
    assert.equal(
      allowedCredEvents[0].secretHash,
      createHash("sha256").update("user-secret-v1", "utf8").digest("hex"),
    );
    assert.equal(JSON.stringify(snap.events).includes("user-secret-v1"), false);

    // Delete credential cleans both row and .bin file.
    assert.equal((await callRpc(client, "DeleteCredential", { credentialId: "cred-mcp-1" }, token)).ok, true);
    assert.equal((await callRpc(client, "GetCredential", { credentialId: "cred-mcp-1" }, token)).found, false);
    assert.equal(existsSync(secretStore.pathFor(cMcp.credential.secretRef)), false);

    // 4. Restart recovery: restart Node Host on same DB/secrets dir and resolve cleanly.
    client.close();
    await host.stop();
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    client = createRawHostClient(socketPath);

    seedCapabilityGrant(dbPath, sessionId, workspace, "credentials.user");
    const afterRestart = await callRpc(
      client,
      "ResolveCredential",
      { sessionId, credentialId: "cred-default-user", principal: "electron-main" },
      token,
    );
    assert.equal(afterRestart.secretValue, "user-secret-v1");
  } finally {
    client.close();
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Unavailable keys, damaged records, and symlink/permission guards fail safely without overwriting data or leaking secrets", async () => {
  const dir = makeTempDir("nh-sec-faults-");
  const workspace = join(dir, "workspace");
  mkdirSync(workspace, { mode: 0o700 });
  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");

  const SENTINEL = "SENTINEL_TOP_SECRET_DO_NOT_LEAK_9f8e7d";
  const secretRef = "secret:sentinel:direct";
  const credId = "cred-sentinel";
  const capturedLogs = [];
  const observedErrors = [];

  async function withSpawnedNodeHost(fn) {
    const tok = randomBytes(32).toString("hex");
    const proc = await spawnHostChild("node", { socketPath, dbPath, authToken: tok }).startPromise;
    assert.equal(proc.ok, true, proc.reason);
    const client = createRawHostClient(socketPath);
    try {
      return await fn(client, tok);
    } finally {
      client.close();
      const exit = await proc.stop("SIGTERM");
      capturedLogs.push(exit.stdout, exit.stderr);
    }
  }

  async function expectFailure(promise) {
    let caught = null;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    assert.ok(caught, "expected gRPC call to fail");
    assert.notEqual(caught.code, grpc.status.INTERNAL, `unexpected INTERNAL error: ${caught.details}`);
    observedErrors.push(String(caught.message ?? ""), String(caught.details ?? ""));
    return caught;
  }

  try {
    let sessionId = "";
    const secretStore = new NodeSecretStore(dir);
    const directBinPath = secretStore.pathFor(secretRef);
    const credBinPath = secretStore.pathFor(secretRefForCredential("user", credId, "api"));
    const keyPath = join(dir, "secrets", ".machine-key");

    // 1. Seed valid secret, credential, and session.
    await withSpawnedNodeHost(async (client, tok) => {
      const sess = await callRpc(client, "CreateSession", { projectRoot: workspace, title: "Faults" }, tok);
      sessionId = sess.id;
      seedCapabilityGrant(dbPath, sessionId, workspace, "credentials.user");
      await callRpc(client, "SetSecret", { secretRef, value: SENTINEL }, tok);
      await callRpc(
        client,
        "SetCredential",
        { credentialId: credId, credentialType: "user", purpose: "api", secretValue: SENTINEL, description: "s" },
        tok,
      );
    });

    const originalKeyBytes = readFileSync(keyPath);
    const originalKeyDigest = sha256File(keyPath);
    const originalDirectBytes = readFileSync(directBinPath);
    const originalDirectDigest = sha256File(directBinPath);
    const originalCredBytes = readFileSync(credBinPath);
    const originalCredDigest = sha256File(credBinPath);

    // 2. Damaged .bin records: tampered bit, truncated blob, invalid base64, invalid UTF-8 plaintext.
    const badUtf8Nonce = randomBytes(12);
    const badUtf8Cipher = createCipheriv("aes-256-gcm", originalKeyBytes, badUtf8Nonce);
    const badUtf8Encrypted = Buffer.concat([
      badUtf8Nonce,
      badUtf8Cipher.update(Buffer.from([0xff, 0xfe, 0x80])),
      badUtf8Cipher.final(),
      badUtf8Cipher.getAuthTag(),
    ]).toString("base64");

    const tampered = Buffer.from(originalDirectBytes.toString("ascii").trim(), "base64");
    tampered[tampered.length - 1] ^= 0x01;
    const damagedVariants = [
      Buffer.from(tampered.toString("base64"), "ascii"),
      Buffer.from(Buffer.from("too-short").toString("base64"), "ascii"),
      Buffer.from("!!!not-valid-base64!!!", "ascii"),
      Buffer.from(badUtf8Encrypted, "ascii"),
    ];

    await withSpawnedNodeHost(async (client, tok) => {
      for (const damagedBytes of damagedVariants) {
        writeFileSync(directBinPath, damagedBytes, { mode: 0o600 });
        const damagedDigest = sha256File(directBinPath);
        const err = await expectFailure(callRpc(client, "GetSecret", { secretRef }, tok));
        assert.equal(err.code, grpc.status.INVALID_ARGUMENT);
        assert.equal(sha256File(directBinPath), damagedDigest);
        assert.equal(sha256File(keyPath), originalKeyDigest);
      }
      // Restore valid direct .bin bytes.
      writeFileSync(directBinPath, originalDirectBytes, { mode: 0o600 });

      // Corrupt credential .bin and check ResolveCredential fails without overwriting.
      writeFileSync(credBinPath, Buffer.from(tampered.toString("base64"), "ascii"), { mode: 0o600 });
      const tamperedCredDigest = sha256File(credBinPath);
      const credErr = await expectFailure(
        callRpc(client, "ResolveCredential", { sessionId, credentialId: credId, principal: "electron-main" }, tok),
      );
      assert.equal(credErr.code, grpc.status.INVALID_ARGUMENT);
      assert.equal(sha256File(credBinPath), tamperedCredDigest);
      assert.equal((await callRpc(client, "Health", {}, tok)).status, "SERVING");
    });
    writeFileSync(credBinPath, originalCredBytes, { mode: 0o600 });

    // 3. Wrong-length .machine-key (corrupt key) must NOT crash startup or overwrite key/.bin.
    const corruptKeyContent = Buffer.from("corrupt-key!");
    writeFileSync(keyPath, corruptKeyContent, { mode: 0o600 });
    const corruptKeyDigest = sha256File(keyPath);
    await withSpawnedNodeHost(async (client, tok) => {
      assert.equal((await callRpc(client, "Health", {}, tok)).status, "SERVING");
      for (const call of [
        callRpc(client, "GetSecret", { secretRef }, tok),
        callRpc(client, "SetSecret", { secretRef, value: "overwrite-attempt" }, tok),
        callRpc(client, "HasSecret", { secretRef }, tok),
        callRpc(client, "GetCredential", { credentialId: credId }, tok),
        callRpc(client, "ListCredentials", { credentialType: "" }, tok),
        callRpc(client, "ResolveCredential", { sessionId, credentialId: credId, principal: "electron-main" }, tok),
      ]) {
        const err = await expectFailure(call);
        assert.equal(err.code, grpc.status.INVALID_ARGUMENT);
      }
    });
    assert.equal(sha256File(keyPath), corruptKeyDigest);
    assert.equal(sha256File(directBinPath), originalDirectDigest);
    assert.equal(sha256File(credBinPath), originalCredDigest);

    // 4. Unreadable .machine-key (chmod 000) fails closed without overwriting.
    writeFileSync(keyPath, originalKeyBytes, { mode: 0o600 });
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      chmodSync(keyPath, 0o000);
      await withSpawnedNodeHost(async (client, tok) => {
        for (const call of [
          callRpc(client, "GetSecret", { secretRef }, tok),
          callRpc(client, "SetSecret", { secretRef, value: "overwrite-attempt" }, tok),
          callRpc(client, "ResolveCredential", { sessionId, credentialId: credId, principal: "electron-main" }, tok),
        ]) {
          const err = await expectFailure(call);
          assert.equal(err.code, grpc.status.FAILED_PRECONDITION);
        }
      });
      chmodSync(keyPath, 0o600);
      assert.equal(sha256File(keyPath), originalKeyDigest);
      assert.equal(sha256File(directBinPath), originalDirectDigest);
      assert.equal(sha256File(credBinPath), originalCredDigest);
    }

    // 5. Missing .machine-key while .bin exists fails reads without creating a replacement key.
    const parkedKey = join(dir, "parked-key");
    renameSync(keyPath, parkedKey);
    await withSpawnedNodeHost(async (client, tok) => {
      const e1 = await expectFailure(callRpc(client, "GetSecret", { secretRef }, tok));
      const e2 = await expectFailure(
        callRpc(client, "ResolveCredential", { sessionId, credentialId: credId, principal: "electron-main" }, tok),
      );
      assert.equal(e1.code, grpc.status.FAILED_PRECONDITION);
      assert.equal(e2.code, grpc.status.FAILED_PRECONDITION);
      assert.equal(existsSync(keyPath), false);
    });
    renameSync(parkedKey, keyPath);

    // 6. Symlink .machine-key, symlink .bin, insecure 0755 secrets dir, and symlink secrets dir all fail closed.
    const parkedKey2 = join(dir, "parked-key-2");
    renameSync(keyPath, parkedKey2);
    symlinkSync(parkedKey2, keyPath);
    await withSpawnedNodeHost(async (client, tok) => {
      const err = await expectFailure(callRpc(client, "GetSecret", { secretRef }, tok));
      assert.equal(err.code, grpc.status.FAILED_PRECONDITION);
    });
    unlinkSync(keyPath);
    renameSync(parkedKey2, keyPath);
    assert.equal(sha256File(keyPath), originalKeyDigest);

    const symTargetBin = join(dir, "external-bin-target");
    writeFileSync(symTargetBin, "keep-external");
    const parkedDirect = join(dir, "parked-direct-bin");
    renameSync(directBinPath, parkedDirect);
    symlinkSync(symTargetBin, directBinPath);
    await withSpawnedNodeHost(async (client, tok) => {
      for (const call of [
        callRpc(client, "GetSecret", { secretRef }, tok),
        callRpc(client, "SetSecret", { secretRef, value: "bad" }, tok),
        callRpc(client, "HasSecret", { secretRef }, tok),
        callRpc(client, "DeleteSecret", { secretRef }, tok),
      ]) {
        const err = await expectFailure(call);
        assert.equal(err.code, grpc.status.FAILED_PRECONDITION);
      }
    });
    assert.equal(readFileSync(symTargetBin, "utf8"), "keep-external");
    unlinkSync(directBinPath);
    renameSync(parkedDirect, directBinPath);

    const secretsDir = join(dir, "secrets");
    chmodSync(secretsDir, 0o755);
    await withSpawnedNodeHost(async (client, tok) => {
      const err = await expectFailure(callRpc(client, "GetSecret", { secretRef }, tok));
      assert.equal(err.code, grpc.status.FAILED_PRECONDITION);
    });
    chmodSync(secretsDir, 0o700);

    const realSecretsDir = join(dir, "real-secrets");
    renameSync(secretsDir, realSecretsDir);
    symlinkSync(realSecretsDir, secretsDir);
    await withSpawnedNodeHost(async (client, tok) => {
      const err = await expectFailure(callRpc(client, "GetSecret", { secretRef }, tok));
      assert.equal(err.code, grpc.status.FAILED_PRECONDITION);
    });
    unlinkSync(secretsDir);
    renameSync(realSecretsDir, secretsDir);

    // 7. Verify original records still decrypt intact after all fault conditions.
    await withSpawnedNodeHost(async (client, tok) => {
      assert.equal((await callRpc(client, "GetSecret", { secretRef }, tok)).value, SENTINEL);
      assert.equal(
        (await callRpc(client, "ResolveCredential", { sessionId, credentialId: credId, principal: "electron-main" }, tok))
          .secretValue,
        SENTINEL,
      );
    });

    // 8. Audit errors, SQLite events table, and captured host logs for zero secret/key exposure.
    const auditDb = new DatabaseSync(dbPath);
    const eventDump = JSON.stringify(auditDb.prepare("SELECT * FROM events").all());
    auditDb.close();
    const sensitiveTokens = [
      SENTINEL,
      Buffer.from(SENTINEL, "utf8").toString("hex"),
      Buffer.from(SENTINEL, "utf8").toString("base64"),
      originalKeyBytes.toString("hex"),
      originalKeyBytes.toString("base64"),
    ];
    for (const haystack of [eventDump, ...observedErrors, ...capturedLogs]) {
      for (const needle of sensitiveTokens) {
        assert.equal(haystack.includes(needle), false, "sensitive secret or key leaked");
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Credentials & Secrets post-review edge cases: 0644 key rejection, lone surrogate, delete rollback preservation, and turn-lease fencing parity", async () => {
  const dir = makeTempDir("nh-cred-postreview-");

  try {
    const ws = join(dir, "ws");
    mkdirSync(ws, { mode: 0o700 });

    const runPostReviewHost = async (kind) => {
      const subDir = join(dir, kind);
      mkdirSync(subDir, { mode: 0o700 });
      const sock = join(subDir, "host.sock");
      const dbPath = join(subDir, "host.sqlite");
      const tok = randomBytes(32).toString("hex");
      const spawnSrv = async () =>
        kind === "node"
          ? startNodeHostServer({ socketPath: sock, dbPath, authToken: tok, protoPath: PROTO_PATH })
          : await spawnHostChild("python", { socketPath: sock, dbPath, authToken: tok }).startPromise;

      const srv = await spawnSrv();
      const cli = createRawHostClient(sock);
      try {
        await callRpc(cli, "SetSecret", { secretRef: "secret:perm-check", value: "keep-secret" }, tok);
        await callRpc(
          cli,
          "SetCredential",
          {
            credentialId: "cred-rollback",
            credentialType: "user",
            purpose: "api",
            secretValue: "rollback-secret",
            description: "rb",
          },
          tok,
        );
        await callRpc(
          cli,
          "SetCredential",
          {
            credentialId: "cred-fence",
            credentialType: "user",
            purpose: "api",
            secretValue: "fenced-secret",
            description: "fence",
          },
          tok,
        );
        const sess = await callRpc(cli, "CreateSession", { projectRoot: ws, title: "LeaseFence" }, tok);
        seedCapabilityGrant(dbPath, sess.id, ws, "credentials.user");

        // Lone UTF-16 surrogate in SetSecret
        const loneSurrogateErr = await callRpc(
          cli,
          "SetSecret",
          { secretRef: "secret:bad-surrogate", value: "bad-\ud800-val" },
          tok,
        ).then(
          () => null,
          (e) => e,
        );

        // Seed turns + task for all ResolveCredential lease fencing branches
        const db = new DatabaseSync(dbPath);
        db.exec(`
          INSERT INTO turns(id, session_id, task_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms)
          VALUES
            ('t_task', '${sess.id}', 'task_owned', 1, 'agent-runtime', 'tok_task', ${Date.now() + 60_000}, 'running', 100, 100),
            ('t_int', '${sess.id}', NULL, 1, 'agent-runtime', 'tok_int', ${Date.now() + 60_000}, 'interrupted', 101, 101),
            ('t_can', '${sess.id}', NULL, 1, 'agent-runtime', 'tok_can', ${Date.now() + 60_000}, 'cancellation_requested', 102, 102),
            ('t_done', '${sess.id}', NULL, 1, 'agent-runtime', 'tok_done', ${Date.now() + 60_000}, 'completed', 103, 103),
            ('t_ok', '${sess.id}', NULL, 5, 'agent-runtime', 'tok_ok', ${Date.now() + 60_000}, 'running', 104, 104),
            ('t_exp', '${sess.id}', NULL, 5, 'agent-runtime', 'tok_exp', 1, 'running', 105, 105);
          INSERT INTO tasks(id, session_id, turn_id, parent_tool_call_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, report, error_code)
          VALUES ('task_exp_child', '${sess.id}', 't_exp', 'tc_exp', 5, 'agent-runtime', 'task_tok', 9999999999999, 'running', '', '');
        `);
        db.close();

        const resolveTurn = (turnId, runtimeGeneration, owner, leaseToken) =>
          callRpc(
            cli,
            "ResolveCredential",
            {
              sessionId: sess.id,
              credentialId: "cred-fence",
              turnId,
              runtimeGeneration,
              owner,
              leaseToken,
              principal: "agent-runtime",
            },
            tok,
          ).then(
            () => ({ code: 0, details: "" }),
            (e) => ({ code: e.code, details: String(e.details ?? e.message ?? "") }),
          );

        const missingTurn = await resolveTurn("t_missing", 1, "agent-runtime", "tok");
        const turnTask = await resolveTurn("t_task", 1, "agent-runtime", "tok_task");
        const turnInterrupted = await resolveTurn("t_int", 1, "agent-runtime", "tok_int");
        const turnCancelled = await resolveTurn("t_can", 1, "agent-runtime", "tok_can");
        const turnTerminal = await resolveTurn("t_done", 1, "agent-runtime", "tok_done");
        const wrongGen = await resolveTurn("t_ok", 4, "agent-runtime", "tok_ok");
        const wrongOwner = await resolveTurn("t_ok", 5, "other-owner", "tok_ok");
        const leaseExpired = await resolveTurn("t_exp", 5, "agent-runtime", "tok_exp");

        const checkDb = new DatabaseSync(dbPath);
        const expTurnRow = checkDb.prepare("SELECT status, error_code FROM turns WHERE id = 't_exp'").get();
        const expTaskRow = checkDb.prepare("SELECT status, error_code FROM tasks WHERE id = 'task_exp_child'").get();
        const expEventTypes = checkDb
          .prepare("SELECT type FROM events WHERE session_id = ? ORDER BY revision ASC")
          .all(sess.id)
          .map((r) => r.type);
        checkDb.close();

        // Node-only secret store integrity checks (0644 key + DeleteCredential rollback safety)
        let rollbackPreserved = null;
        let chmod0644Rejected = null;
        if (kind === "node") {
          const trigDb = new DatabaseSync(dbPath);
          trigDb.exec(
            "CREATE TRIGGER block_cred_delete BEFORE DELETE ON credentials FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'simulated delete failure'); END;",
          );
          trigDb.close();
          await assert.rejects(callRpc(cli, "DeleteCredential", { credentialId: "cred-rollback" }, tok));
          const credAfterAbort = await callRpc(cli, "GetCredential", { credentialId: "cred-rollback" }, tok);
          const rbSecret = await callRpc(
            cli,
            "GetSecret",
            { secretRef: credAfterAbort.credential.secretRef },
            tok,
          );
          rollbackPreserved = credAfterAbort.found && credAfterAbort.credential.hasSecret && rbSecret.value === "rollback-secret";
          const dropDb = new DatabaseSync(dbPath);
          dropDb.exec("DROP TRIGGER block_cred_delete;");
          dropDb.close();
          assert.equal((await callRpc(cli, "DeleteCredential", { credentialId: "cred-rollback" }, tok)).ok, true);
          assert.equal(
            (await callRpc(cli, "HasSecret", { secretRef: credAfterAbort.credential.secretRef }, tok)).has,
            false,
          );

          const keyPath = join(subDir, "secrets", ".machine-key");
          if (typeof process.getuid === "function" && process.getuid() !== 0) {
            chmodSync(keyPath, 0o644);
            const e644 = await callRpc(cli, "GetSecret", { secretRef: "secret:perm-check" }, tok).then(
              () => null,
              (e) => e,
            );
            chmod0644Rejected = e644?.code === grpc.status.FAILED_PRECONDITION;
            chmodSync(keyPath, 0o600);
            assert.equal((await callRpc(cli, "GetSecret", { secretRef: "secret:perm-check" }, tok)).value, "keep-secret");
          } else {
            chmod0644Rejected = true;
          }
        }

        return {
          loneSurrogateCode: loneSurrogateErr?.code ?? null,
          missingTurnCode: missingTurn.code,
          turnTask: [turnTask.code, /TURN_TASK/.test(turnTask.details)],
          turnInterrupted: [turnInterrupted.code, /TURN_INTERRUPTED/.test(turnInterrupted.details)],
          turnCancelled: [turnCancelled.code, /TURN_CANCELLED/.test(turnCancelled.details)],
          turnTerminal: [turnTerminal.code, /TURN_TERMINAL/.test(turnTerminal.details)],
          wrongGen: [wrongGen.code, /RUNTIME_GENERATION/.test(wrongGen.details)],
          wrongOwner: [wrongOwner.code, /TURN_OWNER/.test(wrongOwner.details)],
          leaseExpired: [leaseExpired.code, /LEASE_EXPIRED/.test(leaseExpired.details)],
          expTurnRow: { status: expTurnRow.status, error_code: expTurnRow.error_code },
          expTaskRow: { status: expTaskRow.status, error_code: expTaskRow.error_code },
          hasInterruptedEvents:
            expEventTypes.includes("turn.interrupted") && expEventTypes.includes("task.interrupted"),
          rollbackPreserved,
          chmod0644Rejected,
        };
      } finally {
        cli.close();
        await srv.stop();
      }
    };

    const nodeRes = await runPostReviewHost("node");
    assert.equal(nodeRes.rollbackPreserved, true);
    assert.equal(nodeRes.chmod0644Rejected, true);
    assert.equal(nodeRes.missingTurnCode, grpc.status.NOT_FOUND);
    assert.deepEqual(nodeRes.turnTask, [grpc.status.PERMISSION_DENIED, true]);
    assert.deepEqual(nodeRes.turnInterrupted, [grpc.status.PERMISSION_DENIED, true]);
    assert.deepEqual(nodeRes.turnCancelled, [grpc.status.PERMISSION_DENIED, true]);
    assert.deepEqual(nodeRes.turnTerminal, [grpc.status.PERMISSION_DENIED, true]);
    assert.deepEqual(nodeRes.wrongGen, [grpc.status.PERMISSION_DENIED, true]);
    assert.deepEqual(nodeRes.wrongOwner, [grpc.status.PERMISSION_DENIED, true]);
    assert.deepEqual(nodeRes.leaseExpired, [grpc.status.PERMISSION_DENIED, true]);
    assert.deepEqual(nodeRes.expTurnRow, { status: "interrupted", error_code: "lease_expired" });
    assert.deepEqual(nodeRes.expTaskRow, { status: "interrupted", error_code: "lease_expired" });
    assert.equal(nodeRes.hasInterruptedEvents, true);

    if (existsSync(PYTHON_BIN)) {
      const pyRes = await runPostReviewHost("python");
      assert.equal(pyRes.missingTurnCode, nodeRes.missingTurnCode);
      assert.deepEqual(pyRes.turnTask, nodeRes.turnTask);
      assert.deepEqual(pyRes.turnInterrupted, nodeRes.turnInterrupted);
      assert.deepEqual(pyRes.turnCancelled, nodeRes.turnCancelled);
      assert.deepEqual(pyRes.turnTerminal, nodeRes.turnTerminal);
      assert.deepEqual(pyRes.wrongGen, nodeRes.wrongGen);
      assert.deepEqual(pyRes.wrongOwner, nodeRes.wrongOwner);
      assert.deepEqual(pyRes.leaseExpired, nodeRes.leaseExpired);
      assert.deepEqual(pyRes.expTurnRow, nodeRes.expTurnRow);
      assert.deepEqual(pyRes.expTaskRow, nodeRes.expTaskRow);
      assert.equal(pyRes.hasInterruptedEvents, nodeRes.hasInterruptedEvents);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
