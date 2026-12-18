import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import {
  NodeHostStore,
  SCHEMA_VERSION,
  startNodeHostServer,
} from "../dist/index.js";
import { acquireFileLock } from "../dist/locks.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PROTO_PATH = resolve(REPO_ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");
const PYTHON_BIN = resolve(REPO_ROOT, "apps/python-host/.venv/bin/python");
const PYTHON_HOST_DIR = resolve(REPO_ROOT, "apps/python-host");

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

function callRpc(client, method, request, metadata) {
  return new Promise((resolveCall, rejectCall) => {
    const deadline = new Date(Date.now() + 5_000);
    client[method](request, metadata ?? new grpc.Metadata(), { deadline }, (error, response) => {
      if (error) rejectCall(error);
      else resolveCall(response);
    });
  });
}

function authMeta(token) {
  const meta = new grpc.Metadata();
  meta.add("x-pi-host-token", token);
  return meta;
}

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

test("auth boundaries, Handshake validation, and unimplemented RPC gating", async () => {
  const dir = makeTempDir("nh-auth-");
  const token = randomBytes(32).toString("hex");
  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");

  const host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
  const client = createRawHostClient(socketPath);
  try {
    // Health requires single valid x-pi-host-token header
    await assert.rejects(callRpc(client, "Health", {}), (err) => err.code === grpc.status.UNAUTHENTICATED);
    await assert.rejects(
      callRpc(client, "Health", {}, authMeta("0".repeat(64))),
      (err) => err.code === grpc.status.UNAUTHENTICATED,
    );
    const duplicate = new grpc.Metadata();
    duplicate.add("x-pi-host-token", token);
    duplicate.add("x-pi-host-token", token);
    await assert.rejects(
      callRpc(client, "Health", {}, duplicate),
      (err) => err.code === grpc.status.UNAUTHENTICATED,
    );

    const health = await callRpc(client, "Health", {}, authMeta(token));
    assert.equal(health.status, "SERVING");
    assert.equal(health.protocolVersion, 1);

    // Handshake protocolVersion and principal checks
    await assert.rejects(
      callRpc(client, "Handshake", { protocolVersion: 99, principal: "electron-main" }, authMeta(token)),
      (err) => err.code === grpc.status.FAILED_PRECONDITION,
    );
    await assert.rejects(
      callRpc(client, "Handshake", { protocolVersion: 1, principal: "plugin" }, authMeta(token)),
      (err) => err.code === grpc.status.PERMISSION_DENIED,
    );

    const handshake = await callRpc(
      client,
      "Handshake",
      { protocolVersion: 1, principal: "electron-main", clientName: "test" },
      authMeta(token),
    );
    assert.equal(handshake.protocolVersion, 1);
    assert.ok(handshake.serverPrincipal.length > 0);
    assert.ok(handshake.capabilities.includes("turn.durable-prompt"));
    assert.ok(handshake.capabilities.includes("sessions.history-window"));

    // Registered RPCs still enforce authentication before validating their required fields.
    await assert.rejects(
      callRpc(client, "AdmitMcpTool", { sessionId: "sess_1" }),
      (err) => err.code === grpc.status.UNAUTHENTICATED,
    );
    await assert.rejects(
      callRpc(client, "AdmitMcpTool", { sessionId: "sess_1" }, authMeta(token)),
      (err) => err.code === grpc.status.INVALID_ARGUMENT && /server_id and tool_name/.test(err.details),
    );

    // ExecuteDesktopRpc negative validation and UNIMPLEMENTED dispatch
    await assert.rejects(
      callRpc(client, "ExecuteDesktopRpc", { method: "", paramsJson: "{}" }, authMeta(token)),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callRpc(client, "ExecuteDesktopRpc", { method: "app.health", paramsJson: "[]" }, authMeta(token)),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callRpc(
        client,
        "ExecuteDesktopRpc",
        { method: "network.configureSystemProxyRelay", paramsJson: "{}" },
        authMeta(token),
      ),
      (err) => err.code === grpc.status.UNIMPLEMENTED,
    );
  } finally {
    client.close();
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Session lifecycle, symlink canonicalization, idempotency, Snapshot paging, and SubscribeEvents bounds", async () => {
  const dir = makeTempDir("nh-sessions-");
  const realWorkspace = join(dir, "real-project");
  const aliasWorkspace = join(dir, "alias-project");
  mkdirSync(realWorkspace, { mode: 0o700 });
  symlinkSync(realWorkspace, aliasWorkspace);

  const token = randomBytes(32).toString("hex");
  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");

  const host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
  const client = createRawHostClient(socketPath);
  const meta = authMeta(token);
  try {
    // Symlink alias resolves identically to realpath for idempotent retry
    const created = await callRpc(
      client,
      "CreateSession",
      {
        projectRoot: aliasWorkspace,
        title: "",
        idempotencyKey: "k-create",
        configurationJson: JSON.stringify({ mode: "plan", permissionMode: "ask", fastMode: true }),
      },
      meta,
    );
    assert.equal(created.projectRoot, realpathSync(realWorkspace));
    assert.equal(created.title, "Untitled session");
    assert.equal(created.mode, "plan");
    assert.equal(created.permissionMode, "ask");

    const retried = await Promise.all(
      Array.from({ length: 4 }, () =>
        callRpc(
          client,
          "CreateSession",
          {
            projectRoot: realWorkspace,
            title: "Untitled session",
            idempotencyKey: "k-create",
            configurationJson: JSON.stringify({ fastMode: true, mode: "plan", permissionMode: "ask" }),
          },
          meta,
        ),
      ),
    );
    assert.ok(retried.every((item) => item.id === created.id));

    await assert.rejects(
      callRpc(
        client,
        "CreateSession",
        { projectRoot: realWorkspace, title: "different", idempotencyKey: "k-create" },
        meta,
      ),
      (err) => err.code === grpc.status.ALREADY_EXISTS,
    );
    await assert.rejects(
      callRpc(client, "CreateSession", { projectRoot: "", title: "bad", isolated: true }, meta),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );

    // GetSession & RenameSession
    await assert.rejects(
      callRpc(client, "GetSession", { sessionId: "sess_missing" }, meta),
      (err) => err.code === grpc.status.NOT_FOUND,
    );
    await assert.rejects(
      callRpc(
        client,
        "GetSession",
        { sessionId: created.id, window: { messageAround: "msg_1" } },
        meta,
      ),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );

    const listed = await callRpc(client, "ListSessions", { projectRoot: aliasWorkspace }, meta);
    assert.equal(listed.sessions.length, 1);
    assert.equal(listed.sessions[0].id, created.id);

    await assert.rejects(
      callRpc(client, "RenameSession", { sessionId: created.id, title: "   " }, meta),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );

    // Live SubscribeEvents + post-commit wake on RenameSession
    const snapshotBefore = await callRpc(
      client,
      "GetSnapshot",
      { sessionId: created.id, lastSeenRevision: 0, snapshotRevision: 0 },
      meta,
    );
    assert.equal(snapshotBefore.events.length, 1);
    assert.equal(snapshotBefore.events[0].type, "session.created");

    const stream = client.SubscribeEvents(
      { sessionId: created.id, afterRevision: snapshotBefore.eventRevision },
      meta,
    );
    let streamMeta;
    const liveEvent = await new Promise((resolveEvent, rejectEvent) => {
      const timer = setTimeout(() => {
        stream.cancel();
        rejectEvent(new Error("Timed out waiting for live SubscribeEvents"));
      }, 5_000);
      stream.once("metadata", (md) => {
        streamMeta = md.get("subscription-admitted");
      });
      stream.once("data", (event) => {
        clearTimeout(timer);
        stream.cancel();
        resolveEvent(event);
      });
      stream.once("error", (err) => {
        if (err.code === grpc.status.CANCELLED) return;
        clearTimeout(timer);
        rejectEvent(err);
      });
      void callRpc(
        client,
        "RenameSession",
        { sessionId: created.id, title: "Renamed Title", idempotencyKey: "k-rename" },
        meta,
      );
    });
    assert.deepEqual(streamMeta, ["1"]);
    assert.equal(liveEvent.type, "session.renamed");

    await assert.rejects(
      callRpc(
        client,
        "RenameSession",
        { sessionId: created.id, title: "Other", idempotencyKey: "k-rename" },
        meta,
      ),
      (err) => err.code === grpc.status.ALREADY_EXISTS,
    );

    // Per-session subscription limit (MAX_SESSION_SUBSCRIPTIONS = 4)
    const heldStreams = [];
    for (let index = 0; index < 4; index += 1) {
      const held = client.SubscribeEvents({ sessionId: created.id, afterRevision: 0 }, meta);
      held.on("error", () => {});
      await new Promise((resolveAdmit, rejectAdmit) => {
        held.once("metadata", resolveAdmit);
        held.once("error", rejectAdmit);
      });
      heldStreams.push(held);
    }
    const fifth = client.SubscribeEvents({ sessionId: created.id, afterRevision: 0 }, meta);
    await assert.rejects(
      new Promise((_, rejectFifth) => {
        fifth.once("error", rejectFifth);
      }),
      (err) => err.code === grpc.status.RESOURCE_EXHAUSTED,
    );
    for (const s of heldStreams) s.cancel();

    // Seed > 512 events directly to verify GetSnapshot 256-paging and >512 lag overflow
    const db = new DatabaseSync(dbPath);
    db.exec("BEGIN IMMEDIATE");
    const insertEvent = db.prepare(
      "INSERT INTO events(event_id, type, session_id, payload_json, terminal) VALUES (?, 'test.tick', ?, '{}', 0)",
    );
    for (let i = 0; i < 520; i += 1) {
      insertEvent.run(`evt_seed_${i}`, created.id);
    }
    db.exec("COMMIT");
    db.close();

    const page1 = await callRpc(
      client,
      "GetSnapshot",
      { sessionId: created.id, lastSeenRevision: 0, snapshotRevision: 0 },
      meta,
    );
    assert.equal(page1.events.length, 256);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextRevision, page1.events[255].revision);

    const lagStream = client.SubscribeEvents({ sessionId: created.id, afterRevision: 0 }, meta);
    await assert.rejects(
      new Promise((_, rejectLag) => {
        lagStream.once("error", rejectLag);
      }),
      (err) => err.code === grpc.status.RESOURCE_EXHAUSTED && /fell behind/.test(err.details),
    );
  } finally {
    client.close();
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unsafe endpoint guards, live lock contention, incompatible DB preservation, and turn restart recovery", async () => {
  const dir = makeTempDir("nh-safety-");
  const token = randomBytes(32).toString("hex");
  const pyAvailable = existsSync(PYTHON_BIN);

  try {
    // 1. Relative socket path fails closed
    await assert.rejects(
      startNodeHostServer({
        socketPath: "relative/host.sock",
        dbPath: join(dir, "unused.sqlite"),
        authToken: token,
        protoPath: PROTO_PATH,
      }),
      /absolute/,
    );

    // 2. Public 0755 socket dir and DB dir reject without touching DB
    const publicDir = join(dir, "public");
    mkdirSync(publicDir, { mode: 0o755 });
    chmodSync(publicDir, 0o755);
    await assert.rejects(
      startNodeHostServer({
        socketPath: join(publicDir, "host.sock"),
        dbPath: join(dir, "unused2.sqlite"),
        authToken: token,
        protoPath: PROTO_PATH,
      }),
      /owner-only/,
    );
    const privSockDir = join(dir, "priv-sock");
    mkdirSync(privSockDir, { mode: 0o700 });
    await assert.rejects(
      startNodeHostServer({
        socketPath: join(privSockDir, "host.sock"),
        dbPath: join(publicDir, "host.sqlite"),
        authToken: token,
        protoPath: PROTO_PATH,
      }),
      /owner-only/,
    );
    assert.equal(existsSync(join(publicDir, "host.sqlite")), false);

    // 3. Pre-existing regular file and symlink sockets stay untouched
    const regSock = join(privSockDir, "reg.sock");
    writeFileSync(regSock, "keep-file", "utf8");
    await assert.rejects(
      startNodeHostServer({
        socketPath: regSock,
        dbPath: join(privSockDir, "reg.sqlite"),
        authToken: token,
        protoPath: PROTO_PATH,
      }),
      /non-socket/,
    );
    assert.equal(readFileSync(regSock, "utf8"), "keep-file");
    assert.equal(existsSync(join(privSockDir, "reg.sqlite")), false);

    const target = join(privSockDir, "target");
    writeFileSync(target, "keep-target", "utf8");
    const symSock = join(privSockDir, "sym.sock");
    symlinkSync(target, symSock);
    await assert.rejects(
      startNodeHostServer({
        socketPath: symSock,
        dbPath: join(privSockDir, "sym.sqlite"),
        authToken: token,
        protoPath: PROTO_PATH,
      }),
      /non-socket/,
    );
    assert.equal(lstatSync(symSock).isSymbolicLink(), true);
    assert.equal(readFileSync(target, "utf8"), "keep-target");

    // 4. Stale socket with ECONNREFUSED is reclaimed safely
    const staleSock = join(privSockDir, "stale.sock");
    const staleCreator = spawn(
      process.execPath,
      [
        "-e",
        `const net = require("node:net");
const srv = net.createServer();
srv.listen(process.argv[1], () => { process.stdout.write("READY\\n"); });`,
        staleSock,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    await new Promise((resolveBound, rejectBound) => {
      let out = "";
      staleCreator.stdout.on("data", (d) => {
        out += d.toString();
        if (out.includes("READY")) resolveBound();
      });
      staleCreator.once("error", rejectBound);
      staleCreator.once("close", (code) => {
        if (!out.includes("READY")) rejectBound(new Error(`staleCreator exited ${code}`));
      });
    });
    staleCreator.kill("SIGKILL");
    await new Promise((done) => staleCreator.once("close", done));
    assert.equal(lstatSync(staleSock).isSocket(), true);

    const staleHost = await startNodeHostServer({
      socketPath: staleSock,
      dbPath: join(privSockDir, "stale.sqlite"),
      authToken: token,
      protoPath: PROTO_PATH,
    });
    const staleClient = createRawHostClient(staleSock);
    try {
      const health = await callRpc(staleClient, "Health", {}, authMeta(token));
      assert.equal(health.status, "SERVING");
    } finally {
      staleClient.close();
      await staleHost.stop();
    }
    assert.equal(existsSync(staleSock), false);

    // 4b. Live listening socket collision without .lock fails without creating DB
    const liveSock = join(privSockDir, "live.sock");
    const liveServer = createNetServer();
    await new Promise((done) => liveServer.listen(liveSock, done));
    try {
      await assert.rejects(
        startNodeHostServer({
          socketPath: liveSock,
          dbPath: join(privSockDir, "live.sqlite"),
          authToken: token,
          protoPath: PROTO_PATH,
        }),
        /already running/,
      );
      assert.equal(existsSync(join(privSockDir, "live.sqlite")), false);
    } finally {
      await new Promise((done) => liveServer.close(done));
    }

    // 4c. Symlinked lockfiles, symlinked .artifacts, and canonical --db lock guards
    const lockTarget = join(privSockDir, "lock-target");
    writeFileSync(lockTarget, "keep-lock", "utf8");
    const symSockLock = join(privSockDir, "symlock.sock");
    symlinkSync(lockTarget, `${symSockLock}.lock`);
    await assert.rejects(
      startNodeHostServer({
        socketPath: symSockLock,
        dbPath: join(privSockDir, "symlock.sqlite"),
        authToken: token,
        protoPath: PROTO_PATH,
      }),
    );
    assert.equal(readFileSync(lockTarget, "utf8"), "keep-lock");

    const symDbPath = join(privSockDir, "symdb.sqlite");
    symlinkSync(lockTarget, `${symDbPath}.lock`);
    await assert.rejects(
      startNodeHostServer({
        socketPath: join(privSockDir, "symdb-ep.sock"),
        dbPath: symDbPath,
        authToken: token,
        protoPath: PROTO_PATH,
      }),
    );
    assert.equal(readFileSync(lockTarget, "utf8"), "keep-lock");
    assert.equal(existsSync(symDbPath), false);

    const symArtifactsDb = join(privSockDir, "sym-art.sqlite");
    const preArtStore = new NodeHostStore(symArtifactsDb);
    preArtStore.db.exec(
      "INSERT INTO sessions(id, project_root, title, status, created_at_ms, updated_at_ms) VALUES ('sess_art', '', 'Keep', 'active', 1, 1);",
    );
    preArtStore.close();
    rmSync(`${symArtifactsDb}.artifacts`, { recursive: true, force: true });
    const artTargetDir = join(privSockDir, "art-target-dir");
    mkdirSync(artTargetDir, { mode: 0o700 });
    symlinkSync(artTargetDir, `${symArtifactsDb}.artifacts`);
    assert.throws(() => new NodeHostStore(symArtifactsDb), /symlink/);
    const checkArtDb = new DatabaseSync(symArtifactsDb);
    assert.equal(checkArtDb.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
    assert.equal(checkArtDb.prepare("SELECT title FROM sessions WHERE id = 'sess_art'").get().title, "Keep");
    checkArtDb.close();

    const realDbDir = join(dir, "real-db-dir");
    mkdirSync(realDbDir, { mode: 0o700 });
    const symDbDir = join(dir, "sym-db-dir");
    symlinkSync(realDbDir, symDbDir);
    const canonHost = await startNodeHostServer({
      socketPath: join(privSockDir, "canon-a.sock"),
      dbPath: join(symDbDir, "canon.sqlite"),
      authToken: token,
      protoPath: PROTO_PATH,
    });
    try {
      await assert.rejects(
        startNodeHostServer({
          socketPath: join(privSockDir, "canon-b.sock"),
          dbPath: join(realDbDir, "canon.sqlite"),
          authToken: token,
          protoPath: PROTO_PATH,
        }),
      );
    } finally {
      await canonHost.stop();
    }

    // 5. Bidirectional Python <-> Node flock contention
    if (pyAvailable) {
      const lockDir = join(dir, "flock-interop");
      mkdirSync(lockDir, { mode: 0o700 });
      const lockSock = join(lockDir, "host.sock");
      const pyHolder = spawn(
        PYTHON_BIN,
        [
          "-c",
          `import fcntl, os, sys, time
fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
print("LOCKED", flush=True)
time.sleep(10)`,
          `${lockSock}.lock`,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      await new Promise((resolveLocked, rejectLocked) => {
        pyHolder.stdout.once("data", () => resolveLocked());
        pyHolder.once("error", rejectLocked);
        pyHolder.once("close", (code) => rejectLocked(new Error(`pyHolder exited ${code}`)));
      });
      await assert.rejects(
        startNodeHostServer({
          socketPath: lockSock,
          dbPath: join(lockDir, "host.sqlite"),
          authToken: token,
          protoPath: PROTO_PATH,
        }),
      );
      pyHolder.kill("SIGKILL");
      await new Promise((done) => pyHolder.once("close", done));

      // Now Node holds the lock, verify Python fcntl.flock fails with BlockingIOError
      const nodeHost = await startNodeHostServer({
        socketPath: lockSock,
        dbPath: join(lockDir, "host.sqlite"),
        authToken: token,
        protoPath: PROTO_PATH,
      });
      try {
        const probeResult = await new Promise((resolveProbe, rejectProbe) => {
          const child = spawn(
            PYTHON_BIN,
            [
              "-c",
              `import fcntl, os, sys
fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    print("ACQUIRED")
except BlockingIOError:
    print("BLOCKED")`,
              `${lockSock}.lock`,
            ],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          let out = "";
          child.stdout.on("data", (d) => {
            out += d.toString();
          });
          child.once("error", rejectProbe);
          child.once("close", () => resolveProbe(out.trim()));
        });
        assert.equal(probeResult, "BLOCKED");
      } finally {
        await nodeHost.stop();
        assert.equal(existsSync(lockSock), false);
        assert.equal(existsSync(`${lockSock}.lock`), true);
      }
    }

    // 6. Incompatible DB (v42 and v10 unmigrated) preserved untouched
    const v42Db = join(dir, "v42.sqlite");
    const db42 = new DatabaseSync(v42Db);
    db42.exec("CREATE TABLE unrelated (value TEXT); INSERT INTO unrelated VALUES ('keep'); PRAGMA user_version = 42;");
    db42.close();
    assert.throws(() => new NodeHostStore(v42Db), /newer/);
    const check42 = new DatabaseSync(v42Db);
    assert.equal(check42.prepare("PRAGMA user_version").get().user_version, 42);
    assert.equal(check42.prepare("SELECT value FROM unrelated").get().value, "keep");
    check42.close();

    // 7. Turn & task restart recovery + queued turn remains queued
    const recDb = join(dir, "recovery.sqlite");
    const seedStore = new NodeHostStore(recDb);
    seedStore.db.exec(`
      INSERT INTO sessions(id, project_root, title, status, created_at_ms, updated_at_ms)
      VALUES ('sess_rec', '', 'recovery', 'active', 1000, 1000);
      INSERT INTO turns(id, session_id, task_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms)
      VALUES
        ('turn_run', 'sess_rec', NULL, 3, 'agent-runtime', 'lease_1', 9999999999999, 'running', 1001, 1001),
        ('turn_queue', 'sess_rec', NULL, 3, 'agent-runtime', 'lease_2', 9999999999999, 'queued', 1002, 1002);
      INSERT INTO tasks(id, session_id, turn_id, parent_tool_call_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status)
      VALUES ('task_1', 'sess_rec', 'turn_run', 'call_1', 3, 'agent-runtime', 'lease_t1', 9999999999999, 'running');
    `);
    seedStore.close();

    const recoveredStore = new NodeHostStore(recDb);
    assert.equal(recoveredStore.db.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
    assert.deepEqual(
      { ...recoveredStore.db.prepare("SELECT status, error_code FROM turns WHERE id = 'turn_run'").get() },
      { status: "interrupted", error_code: "host_restart" },
    );
    assert.deepEqual(
      { ...recoveredStore.db.prepare("SELECT status, error_code FROM turns WHERE id = 'turn_queue'").get() },
      { status: "queued", error_code: null },
    );
    assert.deepEqual(
      { ...recoveredStore.db.prepare("SELECT status, error_code FROM tasks WHERE id = 'task_1'").get() },
      { status: "interrupted", error_code: "host_restart" },
    );
    const interruptedEvents = recoveredStore.db
      .prepare("SELECT type, terminal FROM events WHERE session_id = 'sess_rec' ORDER BY revision ASC")
      .all()
      .map((row) => ({ type: row.type, terminal: row.terminal }));
    assert.deepEqual(interruptedEvents, [
      { type: "task.interrupted", terminal: 1 },
      { type: "turn.interrupted", terminal: 1 },
    ]);
    recoveredStore.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Node Host v21 SQLite DB and SHA-256 idempotency hash interop directly with Python Host", {
  skip: !existsSync(PYTHON_BIN),
}, async () => {
  const dir = makeTempDir("nh-py-interop-");
  const workspace = join(dir, "workspace");
  mkdirSync(workspace, { mode: 0o700 });
  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");
  const unicodeTitle = "Node -> Python \u4e2d\u6587 \ud83d\ude80";
  const idempotencyKey = "cross-host-create-key";

  // 1. Node Host creates fresh v21 DB, creates a Session with Unicode title + idempotency key, then exits.
  const nodeToken = randomBytes(32).toString("hex");
  const nodeHost = await startNodeHostServer({ socketPath, dbPath, authToken: nodeToken, protoPath: PROTO_PATH });
  const nodeClient = createRawHostClient(socketPath);
  let nodeCreated;
  try {
    nodeCreated = await callRpc(
      nodeClient,
      "CreateSession",
      { projectRoot: workspace, title: unicodeTitle, idempotencyKey },
      authMeta(nodeToken),
    );
  } finally {
    nodeClient.close();
    await nodeHost.stop();
  }
  assert.ok(nodeCreated.id.startsWith("sess_"));

  // 2. Python Host opens that exact Node-created DB, reads the Session, and replays the idempotency key.
  const pyToken = randomBytes(32).toString("hex");
  const pyProc = spawn(
    PYTHON_BIN,
    ["-m", "pi_host.server", "--socket", socketPath, "--db", dbPath],
    { cwd: PYTHON_HOST_DIR, stdio: ["pipe", "pipe", "pipe"] },
  );
  let pyStderr = "";
  pyProc.stderr.on("data", (d) => {
    pyStderr += d.toString();
  });
  await new Promise((resolveReady, rejectReady) => {
    let out = "";
    const timer = setTimeout(() => rejectReady(new Error(`Python ready timeout: ${pyStderr}`)), 5_000);
    pyProc.stdout.on("data", (d) => {
      out += d.toString();
      if (out.includes("READY\n")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    pyProc.once("close", (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Python exited ${code}: ${pyStderr}`));
    });
    pyProc.stdin.end(`${pyToken}\n`);
  });

  const pyClient = createRawHostClient(socketPath);
  const pyMeta = authMeta(pyToken);
  try {
    const fetched = await callRpc(pyClient, "GetSession", { sessionId: nodeCreated.id }, pyMeta);
    assert.equal(fetched.id, nodeCreated.id);
    assert.equal(fetched.title, unicodeTitle);

    const replayed = await callRpc(
      pyClient,
      "CreateSession",
      { projectRoot: workspace, title: unicodeTitle, idempotencyKey },
      pyMeta,
    );
    assert.equal(replayed.id, nodeCreated.id);

    await assert.rejects(
      callRpc(
        pyClient,
        "CreateSession",
        { projectRoot: workspace, title: "conflict", idempotencyKey },
        pyMeta,
      ),
      (err) => err.code === grpc.status.ALREADY_EXISTS,
    );

    const snap = await callRpc(
      pyClient,
      "GetSnapshot",
      { sessionId: nodeCreated.id, lastSeenRevision: 0, snapshotRevision: 0 },
      pyMeta,
    );
    assert.equal(snap.events[0].type, "session.created");

    const renamedByPy = await callRpc(
      pyClient,
      "RenameSession",
      { sessionId: nodeCreated.id, title: "Updated by Python", idempotencyKey: "py-rename" },
      pyMeta,
    );
    assert.equal(renamedByPy.title, "Updated by Python");
  } finally {
    pyClient.close();
    pyProc.kill("SIGTERM");
    await new Promise((done) => pyProc.once("close", done));
  }

  // 3. Reopen cleanly in Node Host and verify Python-written changes are visible.
  const nodeToken2 = randomBytes(32).toString("hex");
  const nodeHost2 = await startNodeHostServer({ socketPath, dbPath, authToken: nodeToken2, protoPath: PROTO_PATH });
  const nodeClient2 = createRawHostClient(socketPath);
  try {
    const recovered = await callRpc(nodeClient2, "GetSession", { sessionId: nodeCreated.id }, authMeta(nodeToken2));
    assert.equal(recovered.title, "Updated by Python");
  } finally {
    nodeClient2.close();
    await nodeHost2.stop();
    if (existsSync(socketPath)) unlinkSync(socketPath);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JSON hardening, INVALID_ARGUMENT error mapping, concurrent stop, and Linux flock helper safety", async () => {
  const dir = makeTempDir("nh-json-lock-");
  const token = randomBytes(32).toString("hex");
  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");

  const host = await startNodeHostServer({
    socketPath,
    dbPath,
    authToken: token,
    protoPath: PROTO_PATH,
  });
  const client = createRawHostClient(socketPath);
  const meta = authMeta(token);

  try {
    // Valid JSON strings containing literal "NaN"/"Infinity"/"__proto__" succeed and do not pollute Object.prototype.
    const validNoteConfig = JSON.stringify({
      providerId: "Fix NaN and to Infinity safely",
      thinkingLevel: "low",
      ["__proto__"]: { polluted: true },
    });
    const okSession = await callRpc(
      client,
      "CreateSession",
      {
        projectRoot: "",
        title: "JSON Safety",
        configurationJson: validNoteConfig,
      },
      meta,
    );
    assert.ok(okSession.id.startsWith("sess_"));
    assert.equal(Object.prototype.polluted, undefined);

    // Malformed JSON maps to INVALID_ARGUMENT (3), not INTERNAL (13).
    await assert.rejects(
      callRpc(
        client,
        "CreateSession",
        { projectRoot: "", title: "Bad JSON", configurationJson: "{bad" },
        meta,
      ),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );

    await assert.rejects(
      callRpc(
        client,
        "ExecuteDesktopRpc",
        { method: "settings.get", paramsJson: "{bad" },
        meta,
      ),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );

    await assert.rejects(
      callRpc(
        client,
        "ExecuteDesktopRpc",
        { method: "settings.get", paramsJson: "{}" },
        meta,
      ),
      (err) => err.code === grpc.status.UNIMPLEMENTED,
    );

    // Concurrent idempotent stop resolves cleanly once and removes owned socket.
    client.close();
    await Promise.all([host.stop(), host.stop()]);
    assert.equal(existsSync(socketPath), false);

    // Linux flock helper failure & early-exit EPIPE safety.
    const failHelper = join(dir, "fail-flock.sh");
    writeFileSync(failHelper, "#!/bin/sh\necho 'custom lock failure' >&2\nexit 2\n", { mode: 0o755 });
    chmodSync(failHelper, 0o755);
    await assert.rejects(
      acquireFileLock(join(dir, "fail.lock"), { linuxHelperCommand: failHelper }),
      /custom lock failure/,
    );

    const earlyExitHelper = join(dir, "early-flock.sh");
    writeFileSync(earlyExitHelper, "#!/bin/sh\nprintf 'LOCKED\\n'\nexit 0\n", { mode: 0o755 });
    chmodSync(earlyExitHelper, 0o755);
    const held = await acquireFileLock(join(dir, "early.lock"), {
      linuxHelperCommand: earlyExitHelper,
    });
    await new Promise((r) => setTimeout(r, 40));
    await held.release();
  } finally {
    client.close();
    await host.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GetSession window projection, compactions formatting, global 16-stream cap, and shutdown abort", async () => {
  const dir = makeTempDir("nh-window-");
  const token = randomBytes(32).toString("hex");
  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");

  // Initialize fresh v21 schema first, then seed turns, messages, and compactions directly.
  const seedStore = new NodeHostStore(dbPath);
  seedStore.close();

  const seedDb = new DatabaseSync(dbPath);
  const longP = "P".repeat(120);
  const longU = "U".repeat(120);
  const longF = "F".repeat(120);
  const longT = "T".repeat(120);
  const longA = "A".repeat(120);
  const longB = "B".repeat(120);
  const longE = "E".repeat(120);
  const longR = "R".repeat(120);

  seedDb.exec(`
    INSERT INTO sessions(id, project_root, title, status, created_at_ms, updated_at_ms)
    VALUES
      ('sess_win', '', 'Windowed Session', 'active', 1000, 2000),
      ('sess_1', '', 'S1', 'active', 1001, 1001),
      ('sess_2', '', 'S2', 'active', 1002, 1002),
      ('sess_3', '', 'S3', 'active', 1003, 1003),
      ('sess_4', '', 'S4', 'active', 1004, 1004),
      ('sess_huge', '', 'Huge Session', 'active', 1005, 1005);

    INSERT INTO turns(id, session_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms)
    VALUES
      ('turn_win', 'sess_win', 1, 'agent-runtime', 'l_win', 9999999999999, 'completed', 1000, 1500),
      ('turn_huge', 'sess_huge', 1, 'agent-runtime', 'l_huge', 9999999999999, 'completed', 1005, 1505);
  `);

  const insertMsg = seedDb.prepare(
    "INSERT INTO turn_messages(turn_id, sequence, message_id, message_json) VALUES (?, ?, ?, ?)",
  );
  insertMsg.run("turn_win", 0, "m_parent", JSON.stringify({ id: "m_parent", role: "tool", toolCallId: "tc_parent", content: longP }));
  insertMsg.run("turn_win", 1, "m_1", JSON.stringify({ id: "m_1", role: "user", content: longU }));
  insertMsg.run("turn_win", 2, "m_focus", JSON.stringify({
    id: "m_focus",
    role: "assistant",
    parentToolCallId: "tc_parent",
    content: longF,
    thinking: longT,
    attachments: [{ name: longA }],
  }));
  insertMsg.run("turn_win", 3, "m_3", JSON.stringify({ id: "m_3", role: "assistant", content: longB, error: { code: "E_TEST", message: longE } }));
  insertMsg.run("turn_win", 4, "m_4", JSON.stringify({ id: "m_4", role: "tool", toolResult: { data: longR } }));
  insertMsg.run("turn_huge", 0, "m_huge", JSON.stringify({ id: "m_huge", role: "user", content: "H".repeat(4 * 1024 * 1024 + 4096) }));

  seedDb.prepare(
    `INSERT INTO session_compactions(
       id, session_id, sequence, summary, through_message_id, tokens_before,
       created_at_ms, first_kept_message_id, usage_json, retained_tail_json,
       details_json, provider_id, model_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "cmp_1",
    "sess_win",
    0,
    "Compaction " + "S".repeat(80),
    "m_1",
    4200,
    1_700_000_000_000,
    "m_focus",
    JSON.stringify({ input: 10 }),
    JSON.stringify(["tail"]),
    JSON.stringify({ kind: "manual" }),
    null,
    "gpt-test",
  );
  seedDb.close();

  const host = await startNodeHostServer({
    socketPath,
    dbPath,
    authToken: token,
    protoPath: PROTO_PATH,
  });
  const client = createRawHostClient(socketPath);
  const meta = authMeta(token);

  try {
    // 1. Full GetSession (no window): compactions include usage/retainedTail + UTC ISO createdAt without nulls.
    const full = await callRpc(client, "GetSession", { sessionId: "sess_win" }, meta);
    assert.equal(full.messagesJson.length, 5);
    assert.equal(full.activeTurnId, "");
    assert.equal(full.activeTurnStatus, "");
    const fullCmp = JSON.parse(full.compactionsJson[0]);
    assert.equal(fullCmp.createdAt, "2023-11-14T22:13:20.000Z");
    assert.equal("providerId" in fullCmp, false);
    assert.deepEqual(fullCmp.usage, { input: 10 });
    assert.deepEqual(fullCmp.retainedTail, ["tail"]);

    // 2. Window messageBefore slice.
    const beforeWin = await callRpc(
      client,
      "GetSession",
      {
        sessionId: "sess_win",
        window: { messageBefore: 4, messageLimit: 2, contentLimit: 30 },
      },
      meta,
    );
    assert.equal(beforeWin.messageCount, 5);
    assert.equal(beforeWin.messageStart, 2);
    assert.equal(beforeWin.messageEnd, 4);
    assert.equal(beforeWin.hasMoreBefore, true);
    assert.equal(beforeWin.hasMoreAfter, true);
    assert.equal(beforeWin.messagesJson.length, 2);
    const slicedCmp = JSON.parse(beforeWin.compactionsJson[0]);
    assert.equal("usage" in slicedCmp, false);
    assert.equal("retainedTail" in slicedCmp, false);
    assert.ok(slicedCmp.summary.endsWith("… [truncated]"));

    // 3. Window messageAround preserves focused user/assistant text and sets navigationParentJson.
    const aroundWin = await callRpc(
      client,
      "GetSession",
      {
        sessionId: "sess_win",
        window: { messageAround: "m_focus", messageLimit: 3, contentLimit: 40 },
      },
      meta,
    );
    assert.equal(aroundWin.messageStart, 1);
    assert.equal(aroundWin.messageEnd, 4);
    assert.equal(aroundWin.hasMoreBefore, true);
    assert.equal(aroundWin.hasMoreAfter, true);
    const aroundMsgs = aroundWin.messagesJson.map((raw) => JSON.parse(raw));
    assert.ok(aroundMsgs[0].content.endsWith("… [truncated]"));
    assert.equal(aroundMsgs[1].content, longF);
    assert.equal(aroundMsgs[1].thinking, longT);
    assert.equal("attachments" in aroundMsgs[1], false);
    assert.ok(aroundMsgs[2].content.endsWith("… [truncated]"));
    const navParent = JSON.parse(aroundWin.navigationParentJson);
    assert.equal(navParent.toolCallId, "tc_parent");
    assert.ok(navParent.content.endsWith("… [truncated]"));

    // 4. Missing messageAround target returns empty Session metadata.
    const missingAround = await callRpc(
      client,
      "GetSession",
      {
        sessionId: "sess_win",
        window: { messageAround: "does-not-exist", messageLimit: 3 },
      },
      meta,
    );
    assert.equal(missingAround.id, "");
    assert.equal(missingAround.messageCount, 0);
    assert.deepEqual(missingAround.messagesJson, []);

    // 5. Focused > 4 MiB message rejects with RESOURCE_EXHAUSTED (8).
    await assert.rejects(
      callRpc(
        client,
        "GetSession",
        {
          sessionId: "sess_huge",
          window: { messageAround: "m_huge", messageLimit: 3, contentLimit: 40 },
        },
        meta,
      ),
      (err) => err.code === grpc.status.RESOURCE_EXHAUSTED,
    );

    // 6. Global MAX_SUBSCRIPTIONS = 16 across 5 sessions + immediate abort on host.stop().
    const activeStreams = [];
    for (const sid of ["sess_1", "sess_2", "sess_3", "sess_4"]) {
      for (let i = 0; i < 4; i += 1) {
        const s = client.SubscribeEvents({ sessionId: sid, afterRevision: 0 }, meta);
        s.on("error", () => {});
        await new Promise((resolveAdmit, rejectAdmit) => {
          s.once("metadata", resolveAdmit);
          s.once("error", rejectAdmit);
        });
        activeStreams.push(s);
      }
    }
    const seventeenth = client.SubscribeEvents({ sessionId: "sess_win", afterRevision: 0 }, meta);
    await assert.rejects(
      new Promise((_, rejectSeventeenth) => {
        seventeenth.once("error", rejectSeventeenth);
      }),
      (err) => err.code === grpc.status.RESOURCE_EXHAUSTED,
    );

    activeStreams[0].cancel();
    let admittedOnWin = null;
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const candidate = client.SubscribeEvents({ sessionId: "sess_win", afterRevision: 0 }, meta);
      const outcome = await new Promise((resolveAttempt) => {
        candidate.once("metadata", () => resolveAttempt({ ok: true }));
        candidate.once("error", (err) => resolveAttempt({ ok: false, err }));
      });
      if (outcome.ok) {
        admittedOnWin = candidate;
        break;
      }
      if (outcome.err?.code !== grpc.status.RESOURCE_EXHAUSTED) {
        throw outcome.err;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(admittedOnWin, "cancelling 1 of 16 streams frees a global subscription slot");

    let streamEnded = false;
    const endedPromise = new Promise((resolveEnd) => {
      const done = () => {
        if (streamEnded) return;
        streamEnded = true;
        resolveEnd();
      };
      admittedOnWin.once("end", done);
      admittedOnWin.once("close", done);
      admittedOnWin.once("error", done);
    });
    admittedOnWin.resume();
    await host.stop();
    await endedPromise;
    assert.equal(streamEnded, true);
  } finally {
    client.close();
    await host.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
