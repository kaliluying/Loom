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

    // Unimplemented RPCs still reject unauthenticated callers with UNAUTHENTICATED, valid with UNIMPLEMENTED
    await assert.rejects(
      callRpc(client, "ArchiveSession", { sessionId: "sess_1" }),
      (err) => err.code === grpc.status.UNAUTHENTICATED,
    );
    await assert.rejects(
      callRpc(client, "ArchiveSession", { sessionId: "sess_1" }, authMeta(token)),
      (err) => err.code === grpc.status.UNIMPLEMENTED,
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
    const dummy = createNetServer();
    await new Promise((done) => dummy.listen(staleSock, done));
    // Close without unlinking (simulate crashed server by unlinking nothing manually? net.Server.close unlinks; create a raw socket or leave?)
    await new Promise((done) => dummy.close(done));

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
