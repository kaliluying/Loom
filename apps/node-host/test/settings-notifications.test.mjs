import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import {
  HostControlRegistry,
  NodeHostStore,
  createHostControlGrpcServer,
  emitHostNotification,
  registerSettingsNotificationsModule,
  startNodeHostServer,
} from "../dist/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PROTO_PATH = resolve(REPO_ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");
const PYTHON_BIN = resolve(REPO_ROOT, "apps/python-host/.venv/bin/python");
const PYTHON_HOST_DIR = resolve(REPO_ROOT, "apps/python-host");

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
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

function callRpc(client, method, request, metadata) {
  return new Promise((resolveCall, rejectCall) => {
    const deadline = new Date(Date.now() + 5_000);
    client[method](request, metadata ?? new grpc.Metadata(), { deadline }, (error, response) => {
      if (error) rejectCall(error);
      else resolveCall(response);
    });
  });
}

async function startPythonHost(socketPath, dbPath, authToken) {
  const proc = spawn(
    PYTHON_BIN,
    ["-m", "pi_host.server", "--socket", socketPath, "--db", dbPath],
    { cwd: PYTHON_HOST_DIR, stdio: ["pipe", "pipe", "pipe"] },
  );
  let stderr = "";
  proc.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  await new Promise((resolveReady, rejectReady) => {
    let stdout = "";
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      rejectReady(new Error(`Python Host startup timeout: ${stderr}`));
    }, 8_000);
    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (stdout.includes("READY\n")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    proc.once("error", (err) => {
      clearTimeout(timer);
      rejectReady(err);
    });
    proc.once("close", (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Python Host exited early (${code}): ${stderr}`));
    });
    proc.stdin.end(`${authToken}\n`);
  });

  return {
    stop: async () => {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGTERM");
      }
      await new Promise((done) => proc.once("close", done));
    },
  };
}

function waitForStreamMetadata(stream) {
  return new Promise((resolveMeta, rejectMeta) => {
    const timer = setTimeout(() => rejectMeta(new Error("Timed out waiting for stream metadata")), 5_000);
    stream.once("metadata", (md) => {
      clearTimeout(timer);
      resolveMeta(md);
    });
    stream.once("error", (err) => {
      clearTimeout(timer);
      rejectMeta(err);
    });
  });
}

function collectStreamItems(stream, count) {
  return new Promise((resolveItems, rejectItems) => {
    const items = [];
    const timer = setTimeout(() => {
      rejectItems(new Error(`Timed out waiting for ${count} stream items (got ${items.length})`));
    }, 5_000);
    const onData = (item) => {
      items.push(item);
      if (items.length >= count) {
        clearTimeout(timer);
        stream.off("data", onData);
        stream.off("error", onError);
        resolveItems(items);
      }
    };
    const onError = (err) => {
      clearTimeout(timer);
      stream.off("data", onData);
      rejectItems(err);
    };
    stream.on("data", onData);
    stream.once("error", onError);
  });
}

test("Settings and scoped State round-trip, validation, restart recovery, and Node-vs-Python parity", async () => {
  const dir = makeTempDir("nh-settings-state-");
  try {
  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");
  const token1 = randomBytes(32).toString("hex");
  const pyAvailable = existsSync(PYTHON_BIN);

  // Pre-seed legacy/unrelated kv rows and malformed settings row to verify resilient fallback & preservation.
  const seedStore = new NodeHostStore(dbPath);
  seedStore.db
    .prepare("INSERT INTO kv(ns, key, value_json, updated_at) VALUES (?, ?, ?, ?)")
    .run("config", "configSyncS3", JSON.stringify({ stateId: "legacy-1", enabled: true }), 100);
  seedStore.db
    .prepare("INSERT INTO kv(ns, key, value_json, updated_at) VALUES (?, ?, ?, ?)")
    .run("app", "providers.order", JSON.stringify(["prov-b", "prov-a"]), 100);
  seedStore.db
    .prepare("INSERT INTO kv(ns, key, value_json, updated_at) VALUES (?, ?, ?, ?)")
    .run("app", "app", "{corrupted", 100);
  seedStore.close();

  const host1 = await startNodeHostServer({ socketPath, dbPath, authToken: token1, protoPath: PROTO_PATH });
  const client1 = createRawHostClient(socketPath);
  const meta1 = authMeta(token1);

  try {
    // 1. Auth checks on all 5 RPCs
    for (const [method, req] of [
      ["GetSettings", {}],
      ["SetSettings", { settingsJson: "{}" }],
      ["GetState", { namespace: "workspace", key: "current" }],
      ["UpdateState", { namespace: "workspace", key: "current", valueJson: "null" }],
      ["DeleteState", { namespace: "workspace", key: "current" }],
    ]) {
      await assert.rejects(
        callRpc(client1, method, req),
        (err) => err.code === grpc.status.UNAUTHENTICATED,
      );
    }

    // 2. Internal provider secret cleanup namespace is denied
    for (const [method, req] of [
      ["GetState", { namespace: "internal.provider_secret_cleanup", key: "ref" }],
      ["UpdateState", { namespace: "internal.provider_secret_cleanup", key: "ref", valueJson: "true" }],
      ["DeleteState", { namespace: "internal.provider_secret_cleanup", key: "ref" }],
    ]) {
      await assert.rejects(
        callRpc(client1, method, req, meta1),
        (err) => err.code === grpc.status.PERMISSION_DENIED,
      );
    }

    // 3. GetSettings defaults to {} even when prior kv row was corrupted
    const initialSettings = await callRpc(client1, "GetSettings", {}, meta1);
    assert.deepEqual(JSON.parse(initialSettings.settingsJson), {});

    // 4. SetSettings merges and validates JSON objects atomically
    const firstWrite = await callRpc(
      client1,
      "SetSettings",
      { settingsJson: JSON.stringify({ theme: "light", feature: true }) },
      meta1,
    );
    assert.deepEqual(JSON.parse(firstWrite.settingsJson), { theme: "light", feature: true });

    await Promise.all([
      callRpc(client1, "SetSettings", { settingsJson: JSON.stringify({ language: "en" }) }, meta1),
      callRpc(client1, "SetSettings", { settingsJson: JSON.stringify({ fontScale: 1.1 }) }, meta1),
      callRpc(
        client1,
        "SetSettings",
        { settingsJson: JSON.stringify({ greeting: "中文 🚀" }) },
        meta1,
      ),
    ]);
    assert.deepEqual(JSON.parse((await callRpc(client1, "GetSettings", {}, meta1)).settingsJson), {
      theme: "light",
      feature: true,
      language: "en",
      fontScale: 1.1,
      greeting: "中文 🚀",
    });

    for (const badSettings of ["", "not-json", "[]", "null", "42", '"str"', '{"score":NaN}']) {
      await assert.rejects(
        callRpc(client1, "SetSettings", { settingsJson: badSettings }, meta1),
        (err) => err.code === grpc.status.INVALID_ARGUMENT,
      );
    }

    // 5. Scoped state: missing -> overwrite -> merge -> delete -> falsy values -> invalid merge
    const missing = await callRpc(
      client1,
      "GetState",
      { namespace: "session_meta", key: "sess_1" },
      meta1,
    );
    assert.equal(missing.found, false);
    assert.equal(missing.valueJson, "");

    const overwritten = await callRpc(
      client1,
      "UpdateState",
      {
        namespace: "session_meta",
        key: "sess_1",
        valueJson: JSON.stringify({ mode: "agent", fastMode: false }),
        mergeObject: false,
      },
      meta1,
    );
    assert.equal(overwritten.found, true);
    assert.deepEqual(JSON.parse(overwritten.valueJson), { mode: "agent", fastMode: false });

    await Promise.all([
      callRpc(
        client1,
        "UpdateState",
        {
          namespace: "session_meta",
          key: "sess_1",
          valueJson: JSON.stringify({ providerId: "prov-1" }),
          mergeObject: true,
        },
        meta1,
      ),
      callRpc(
        client1,
        "UpdateState",
        {
          namespace: "session_meta",
          key: "sess_1",
          valueJson: JSON.stringify({ modelId: "model-a" }),
          mergeObject: true,
        },
        meta1,
      ),
    ]);

    const mergedRead = await callRpc(
      client1,
      "GetState",
      { namespace: "session_meta", key: "sess_1" },
      meta1,
    );
    assert.equal(mergedRead.found, true);
    assert.deepEqual(JSON.parse(mergedRead.valueJson), {
      mode: "agent",
      fastMode: false,
      providerId: "prov-1",
      modelId: "model-a",
    });

    // Reject non-object merge and invalid JSON without corrupting existing value
    for (const badMerge of ["[]", "null", "123", '"abc"', "true", "NaN", "{bad", ""]) {
      await assert.rejects(
        callRpc(
          client1,
          "UpdateState",
          { namespace: "session_meta", key: "sess_1", valueJson: badMerge, mergeObject: true },
          meta1,
        ),
        (err) => err.code === grpc.status.INVALID_ARGUMENT,
      );
    }
    assert.deepEqual(
      JSON.parse(
        (await callRpc(client1, "GetState", { namespace: "session_meta", key: "sess_1" }, meta1))
          .valueJson,
      ),
      { mode: "agent", fastMode: false, providerId: "prov-1", modelId: "model-a" },
    );

    // Merging into an existing non-object state falls back to {} + patch (Python parity)
    await callRpc(
      client1,
      "UpdateState",
      { namespace: "state_nonobj", key: "k", valueJson: "[1,2]", mergeObject: false },
      meta1,
    );
    const mergedOverNonObj = await callRpc(
      client1,
      "UpdateState",
      { namespace: "state_nonobj", key: "k", valueJson: '{"fresh":true}', mergeObject: true },
      meta1,
    );
    assert.deepEqual(JSON.parse(mergedOverNonObj.valueJson), { fresh: true });
    await callRpc(client1, "DeleteState", { namespace: "state_nonobj", key: "k" }, meta1);

    // Overwrite mode replaces object completely, and delete removes it
    await callRpc(
      client1,
      "UpdateState",
      { namespace: "session_meta", key: "sess_1", valueJson: JSON.stringify({ only: 1 }), mergeObject: false },
      meta1,
    );
    assert.deepEqual(
      JSON.parse(
        (await callRpc(client1, "GetState", { namespace: "session_meta", key: "sess_1" }, meta1))
          .valueJson,
      ),
      { only: 1 },
    );

    const del1 = await callRpc(
      client1,
      "DeleteState",
      { namespace: "session_meta", key: "sess_1" },
      meta1,
    );
    assert.equal(del1.deleted, true);
    const del2 = await callRpc(
      client1,
      "DeleteState",
      { namespace: "session_meta", key: "sess_1" },
      meta1,
    );
    assert.equal(del2.deleted, false);
    const afterDel = await callRpc(
      client1,
      "GetState",
      { namespace: "session_meta", key: "sess_1" },
      meta1,
    );
    assert.equal(afterDel.found, false);
    assert.equal(afterDel.valueJson, "");

    // Falsy/empty JSON primitives and __proto__ safety
    for (const primitive of [null, false, 0, "", []]) {
      const key = `prim_${JSON.stringify(primitive)}`;
      await callRpc(
        client1,
        "UpdateState",
        { namespace: "state_prim", key, valueJson: JSON.stringify(primitive), mergeObject: false },
        meta1,
      );
      const readBack = await callRpc(client1, "GetState", { namespace: "state_prim", key }, meta1);
      assert.equal(readBack.found, true);
      assert.deepEqual(JSON.parse(readBack.valueJson), primitive);
    }

    await callRpc(
      client1,
      "UpdateState",
      {
        namespace: "proto_test",
        key: "safe",
        valueJson: '{"__proto__":{"polluted":true},"ok":1}',
        mergeObject: true,
      },
      meta1,
    );
    assert.equal(Object.prototype.polluted, undefined);

    // Scoped state to keep across restart
    await callRpc(
      client1,
      "UpdateState",
      {
        namespace: "workspace",
        key: "current",
        valueJson: JSON.stringify({ path: "/tmp/proj", name: "proj" }),
        mergeObject: false,
      },
      meta1,
    );
  } finally {
    client1.close();
    await host1.stop();
  }

  // 6. Reopen in fresh Node Host and verify persistence + unrelated kv preservation
  const token2 = randomBytes(32).toString("hex");
  const host2 = await startNodeHostServer({ socketPath, dbPath, authToken: token2, protoPath: PROTO_PATH });
  const client2 = createRawHostClient(socketPath);
  const meta2 = authMeta(token2);
  try {
    const settings2 = await callRpc(client2, "GetSettings", {}, meta2);
    assert.deepEqual(JSON.parse(settings2.settingsJson), {
      theme: "light",
      feature: true,
      language: "en",
      fontScale: 1.1,
      greeting: "中文 🚀",
    });
    const ws2 = await callRpc(client2, "GetState", { namespace: "workspace", key: "current" }, meta2);
    assert.equal(ws2.found, true);
    assert.deepEqual(JSON.parse(ws2.valueJson), { path: "/tmp/proj", name: "proj" });
    const legacySync = await callRpc(client2, "GetState", { namespace: "config", key: "configSyncS3" }, meta2);
    assert.equal(legacySync.found, true);
    assert.deepEqual(JSON.parse(legacySync.valueJson), { stateId: "legacy-1", enabled: true });
    const provOrder = await callRpc(client2, "GetState", { namespace: "app", key: "providers.order" }, meta2);
    assert.equal(provOrder.found, true);
    assert.deepEqual(JSON.parse(provOrder.valueJson), ["prov-b", "prov-a"]);
  } finally {
    client2.close();
    await host2.stop();
  }

  // 7. Reopen the same SQLite DB in Python Host and compare parity, then reopen in Node Host
  if (pyAvailable) {
    const pyToken = randomBytes(32).toString("hex");
    const pyHost = await startPythonHost(socketPath, dbPath, pyToken);
    const pyClient = createRawHostClient(socketPath);
    const pyMeta = authMeta(pyToken);
    try {
      const pySettings = await callRpc(pyClient, "GetSettings", {}, pyMeta);
      assert.deepEqual(JSON.parse(pySettings.settingsJson), {
        theme: "light",
        feature: true,
        language: "en",
        fontScale: 1.1,
        greeting: "中文 🚀",
      });

      const pyNullState = await callRpc(
        pyClient,
        "GetState",
        { namespace: "state_prim", key: "prim_null" },
        pyMeta,
      );
      assert.equal(pyNullState.found, true);
      assert.equal(JSON.parse(pyNullState.valueJson), null);

      await assert.rejects(
        callRpc(
          pyClient,
          "GetState",
          { namespace: "internal.provider_secret_cleanup", key: "ref" },
          pyMeta,
        ),
        (err) => err.code === grpc.status.PERMISSION_DENIED,
      );

      // Mutate via Python Host and verify back in Node Host
      await callRpc(
        pyClient,
        "SetSettings",
        { settingsJson: JSON.stringify({ theme: "dark", pyAdded: true }) },
        pyMeta,
      );
      await callRpc(
        pyClient,
        "UpdateState",
        {
          namespace: "workspace",
          key: "current",
          valueJson: JSON.stringify({ branch: "main" }),
          mergeObject: true,
        },
        pyMeta,
      );
      await callRpc(
        pyClient,
        "DeleteState",
        { namespace: "state_prim", key: "prim_false" },
        pyMeta,
      );
    } finally {
      pyClient.close();
      await pyHost.stop();
    }

    const token3 = randomBytes(32).toString("hex");
    const host3 = await startNodeHostServer({ socketPath, dbPath, authToken: token3, protoPath: PROTO_PATH });
    const client3 = createRawHostClient(socketPath);
    const meta3 = authMeta(token3);
    try {
      assert.deepEqual(JSON.parse((await callRpc(client3, "GetSettings", {}, meta3)).settingsJson), {
        theme: "dark",
        feature: true,
        language: "en",
        fontScale: 1.1,
        greeting: "中文 🚀",
        pyAdded: true,
      });
      assert.deepEqual(
        JSON.parse((await callRpc(client3, "GetState", { namespace: "workspace", key: "current" }, meta3)).valueJson),
        { path: "/tmp/proj", name: "proj", branch: "main" },
      );
      assert.equal(
        (await callRpc(client3, "GetState", { namespace: "state_prim", key: "prim_false" }, meta3)).found,
        false,
      );
    } finally {
      client3.close();
      await host3.stop();
    }
  }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function seedNotificationFixtures(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    INSERT INTO sessions(id, project_root, title, status, created_at_ms, updated_at_ms)
    VALUES
      ('sess_n1', '', 'Alpha Session', 'active', 1000, 1000),
      ('sess_n2', '', 'Beta Session', 'active', 1001, 1001);

    INSERT INTO turns(id, session_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, error_code, created_at_ms, updated_at_ms)
    VALUES
      ('turn_a', 'sess_n1', 1, 'electron-main', 'l_a', 9999999999999, 'completed', NULL, 1000, 1700000001000),
      ('turn_b', 'sess_n2', 1, 'electron-main', 'l_b', 9999999999999, 'error', 'PROVIDER_FAIL', 1001, 1700000002000),
      ('turn_c', 'sess_n2', 1, 'electron-main', 'l_c', 9999999999999, 'completed', NULL, 1002, 1700000002000),
      ('turn_d', 'sess_n1', 1, 'electron-main', 'l_d', 9999999999999, 'completed', NULL, 1003, 1700000000500);

    INSERT INTO turn_notifications(turn_id, notification_json, read_at)
    VALUES
      ('turn_a', '{"status":"completed"}', NULL),
      ('turn_b', '{"status":"error","errorCode":"PROVIDER_FAIL"}', NULL),
      ('turn_c', '{"unread":true}', NULL),
      ('turn_d', '{"status":"completed"}', 1700000000900);
  `);
  db.close();
}

test("Notifications inbox RPCs, SubscribeNotifications stream lifecycle, and Node-vs-Python parity", async () => {
  const dir = makeTempDir("nh-notifications-");
  try {
  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");
  const token = randomBytes(32).toString("hex");
  const pyAvailable = existsSync(PYTHON_BIN);

  const store = new NodeHostStore(dbPath);
  const server = await createHostControlGrpcServer({
    socketPath,
    authToken: token,
    protoPath: PROTO_PATH,
    store,
  });
  const client = createRawHostClient(socketPath);
  const meta = authMeta(token);

  try {
    // 1. Auth checks on all 5 notification RPCs
    for (const [method, req] of [
      ["ListNotifications", {}],
      ["MarkNotificationRead", { id: "turn:turn_a" }],
      ["MarkAllNotificationsRead", {}],
      ["ClearNotifications", {}],
    ]) {
      await assert.rejects(
        callRpc(client, method, req),
        (err) => err.code === grpc.status.UNAUTHENTICATED,
      );
    }

    const unauthStream = client.SubscribeNotifications({});
    await assert.rejects(
      new Promise((_, rejectUnauth) => unauthStream.once("error", rejectUnauth)),
      (err) => err.code === grpc.status.UNAUTHENTICATED,
    );

    // 2. Empty inbox
    const emptyList = await callRpc(client, "ListNotifications", {}, meta);
    assert.deepEqual(emptyList.notifications, []);
    assert.equal(emptyList.unreadCount, 0);

    // 3. Seed notifications and verify ListNotifications ordering, unreadOnly, limit, and fields
    seedNotificationFixtures(dbPath);

    const fullList = await callRpc(client, "ListNotifications", {}, meta);
    assert.equal(fullList.unreadCount, 3);
    assert.deepEqual(
      fullList.notifications.map((n) => n.id),
      ["turn:turn_c", "turn:turn_b", "turn:turn_a", "turn:turn_d"],
    );
    assert.equal(fullList.notifications[0].kind, "task.completed");
    assert.equal(fullList.notifications[0].sessionId, "sess_n2");
    assert.equal(fullList.notifications[0].sessionTitle, "Beta Session");
    assert.equal(fullList.notifications[0].readAt, "");
    assert.equal(fullList.notifications[1].kind, "task.failed");
    assert.equal(fullList.notifications[1].errorCode, "PROVIDER_FAIL");
    assert.equal(fullList.notifications[3].readAt, new Date(1700000000900).toISOString());

    const limitedUnread = await callRpc(
      client,
      "ListNotifications",
      { unreadOnly: true, limit: 2 },
      meta,
    );
    assert.equal(limitedUnread.unreadCount, 3);
    assert.deepEqual(
      limitedUnread.notifications.map((n) => n.id),
      ["turn:turn_c", "turn:turn_b"],
    );

    const cappedList = await callRpc(client, "ListNotifications", { limit: 999 }, meta);
    assert.equal(cappedList.notifications.length, 4);

    // 4. MarkNotificationRead (invalid, missing, valid, idempotent preservation of readAt)
    assert.equal((await callRpc(client, "MarkNotificationRead", { id: "" }, meta)).ok, false);
    assert.equal((await callRpc(client, "MarkNotificationRead", { id: "turn_b" }, meta)).ok, false);
    assert.equal((await callRpc(client, "MarkNotificationRead", { id: "turn:missing" }, meta)).ok, false);

    assert.equal((await callRpc(client, "MarkNotificationRead", { id: "turn:turn_b" }, meta)).ok, true);
    const afterOneRead = await callRpc(client, "ListNotifications", {}, meta);
    assert.equal(afterOneRead.unreadCount, 2);
    const turnBFirstReadAt = afterOneRead.notifications.find((n) => n.id === "turn:turn_b").readAt;
    assert.ok(turnBFirstReadAt.length > 0);

    await new Promise((r) => setTimeout(r, 10));
    assert.equal((await callRpc(client, "MarkNotificationRead", { id: "turn:turn_b" }, meta)).ok, true);
    const afterSecondRead = await callRpc(client, "ListNotifications", {}, meta);
    assert.equal(
      afterSecondRead.notifications.find((n) => n.id === "turn:turn_b").readAt,
      turnBFirstReadAt,
    );

    // 5. MarkAllNotificationsRead & ClearNotifications
    assert.equal((await callRpc(client, "MarkAllNotificationsRead", {}, meta)).ok, true);
    const afterAllRead = await callRpc(client, "ListNotifications", { unreadOnly: true }, meta);
    assert.equal(afterAllRead.unreadCount, 0);
    assert.deepEqual(afterAllRead.notifications, []);

    assert.equal((await callRpc(client, "ClearNotifications", {}, meta)).ok, true);
    const afterClear = await callRpc(client, "ListNotifications", {}, meta);
    assert.equal(afterClear.unreadCount, 0);
    assert.deepEqual(afterClear.notifications, []);

    // 6. SubscribeNotifications: multi-subscriber fanout, bounded queue (>64), cancel & reconnect, stop abort
    const sub1 = client.SubscribeNotifications({}, meta);
    const sub1Twin = client.SubscribeNotifications({}, meta);
    sub1.on("error", () => {});
    sub1Twin.on("error", () => {});
    await Promise.all([waitForStreamMetadata(sub1), waitForStreamMetadata(sub1Twin)]);

    const batchPromise = collectStreamItems(sub1, 2);
    const twinPromise = collectStreamItems(sub1Twin, 2);
    emitHostNotification(store, "plans.changed", { sessionId: "sess_n1", status: "pending" });
    emitHostNotification(store, "todos.changed", { sessionId: "sess_n2", count: 3 });
    const [received1, receivedTwin] = await Promise.all([batchPromise, twinPromise]);
    const expectedFanout = [
      { method: "plans.changed", paramsJson: '{"sessionId":"sess_n1","status":"pending"}' },
      { method: "todos.changed", paramsJson: '{"count":3,"sessionId":"sess_n2"}' },
    ];
    assert.deepEqual(received1, expectedFanout);
    assert.deepEqual(receivedTwin, expectedFanout);

    sub1.cancel();
    sub1Twin.cancel();
    // Emitting while disconnected does not error or buffer for old stream
    emitHostNotification(store, "backgroundTasks.changed", { droppedWhileOffline: true });

    // Reconnect and verify bounded queue (maxsize=64) keeps first 64 and drops overflow cleanly
    const sub2 = client.SubscribeNotifications({}, meta);
    sub2.on("error", () => {});
    await waitForStreamMetadata(sub2);

    const overflowPromise = collectStreamItems(sub2, 64);
    for (let i = 0; i < 70; i += 1) {
      emitHostNotification(store, "plugin.installProgress", { index: i });
    }
    const overflowItems = await overflowPromise;
    assert.equal(overflowItems.length, 64);
    assert.deepEqual(JSON.parse(overflowItems[0].paramsJson), { index: 0 });
    assert.deepEqual(JSON.parse(overflowItems[63].paramsJson), { index: 63 });

    // Verify server.stop() aborts active SubscribeNotifications immediately
    const endedPromise = new Promise((resolveEnd) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolveEnd();
      };
      sub2.once("end", finish);
      sub2.once("close", finish);
      sub2.once("error", finish);
    });
    const stopStart = Date.now();
    await server.stop();
    await endedPromise;
    assert.ok(Date.now() - stopStart < 800, "server.stop() should abort SubscribeNotifications without 1s timeout");
    client.close();
  } finally {
    client.close();
    await server.stop().catch(() => {});
    store.close();
  }

  // 7. Re-seed fresh DB and verify Node-vs-Python parity for notification inbox & SubscribeNotifications cancel
  if (pyAvailable) {
    const pyDbPath = join(dir, "py-parity.sqlite");
    const nodeCompareDbPath = join(dir, "node-parity.sqlite");
    const s1 = new NodeHostStore(pyDbPath);
    s1.close();
    const s2 = new NodeHostStore(nodeCompareDbPath);
    s2.close();
    seedNotificationFixtures(pyDbPath);
    seedNotificationFixtures(nodeCompareDbPath);

    const pySock = join(dir, "py.sock");
    const nodeSock = join(dir, "node.sock");
    const pyTok = randomBytes(32).toString("hex");
    const nodeTok = randomBytes(32).toString("hex");

    const pyHost = await startPythonHost(pySock, pyDbPath, pyTok);
    const nodeHost = await startNodeHostServer({
      socketPath: nodeSock,
      dbPath: nodeCompareDbPath,
      authToken: nodeTok,
      protoPath: PROTO_PATH,
    });
    const pyClient = createRawHostClient(pySock);
    const nodeClient = createRawHostClient(nodeSock);
    const pyMeta = authMeta(pyTok);
    const nodeMeta = authMeta(nodeTok);

    const normalizeNotification = (n) => ({
      id: n.id,
      kind: n.kind,
      sessionId: n.sessionId,
      sessionTitle: n.sessionTitle,
      turnId: n.turnId,
      errorCode: n.errorCode,
      createdAtMs: Date.parse(n.createdAt),
      isRead: Boolean(n.readAt),
    });

    try {
      const pyList = await callRpc(pyClient, "ListNotifications", { limit: 10 }, pyMeta);
      const nodeList = await callRpc(nodeClient, "ListNotifications", { limit: 10 }, nodeMeta);
      assert.equal(nodeList.unreadCount, pyList.unreadCount);
      assert.deepEqual(
        nodeList.notifications.map(normalizeNotification),
        pyList.notifications.map(normalizeNotification),
      );

      for (const id of ["bad-id", "turn:missing", "turn:turn_a"]) {
        const pyMark = await callRpc(pyClient, "MarkNotificationRead", { id }, pyMeta);
        const nodeMark = await callRpc(nodeClient, "MarkNotificationRead", { id }, nodeMeta);
        assert.equal(nodeMark.ok, pyMark.ok);
      }

      const pyUnread = await callRpc(pyClient, "ListNotifications", { unreadOnly: true }, pyMeta);
      const nodeUnread = await callRpc(nodeClient, "ListNotifications", { unreadOnly: true }, nodeMeta);
      assert.equal(nodeUnread.unreadCount, pyUnread.unreadCount);
      assert.deepEqual(
        nodeUnread.notifications.map(normalizeNotification),
        pyUnread.notifications.map(normalizeNotification),
      );

      assert.equal(
        (await callRpc(nodeClient, "MarkAllNotificationsRead", {}, nodeMeta)).ok,
        (await callRpc(pyClient, "MarkAllNotificationsRead", {}, pyMeta)).ok,
      );
      assert.equal(
        (await callRpc(nodeClient, "ClearNotifications", {}, nodeMeta)).ok,
        (await callRpc(pyClient, "ClearNotifications", {}, pyMeta)).ok,
      );

      assert.deepEqual(
        await callRpc(nodeClient, "ListNotifications", {}, nodeMeta),
        await callRpc(pyClient, "ListNotifications", {}, pyMeta),
      );

      // Both hosts reject unauthenticated SubscribeNotifications and cancel clean streams without errors
      for (const [c, m] of [
        [pyClient, pyMeta],
        [nodeClient, nodeMeta],
      ]) {
        const unauth = c.SubscribeNotifications({});
        await assert.rejects(
          new Promise((_, rej) => unauth.once("error", rej)),
          (err) => err.code === grpc.status.UNAUTHENTICATED,
        );
        const okStream = c.SubscribeNotifications({}, m);
        const statusPromise = new Promise((resolveStatus) => {
          okStream.once("status", resolveStatus);
        });
        okStream.on("error", () => {});
        await new Promise((r) => setTimeout(r, 40));
        okStream.cancel();
        const status = await statusPromise;
        assert.equal(status.code, grpc.status.CANCELLED);
      }
    } finally {
      pyClient.close();
      nodeClient.close();
      await pyHost.stop();
      await nodeHost.stop();
    }
  }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GetSnapshot and SubscribeEvents reconcile by revision across disconnects, paging, and cancellation", async () => {
  const dir = makeTempDir("nh-reconcile-");
  try {
  const workspace = join(dir, "workspace");
  mkdirSync(workspace, { mode: 0o700 });
  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");
  const token = randomBytes(32).toString("hex");
  const pyAvailable = existsSync(PYTHON_BIN);

  const host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
  const client = createRawHostClient(socketPath);
  const meta = authMeta(token);

  try {
    const sessA = await callRpc(
      client,
      "CreateSession",
      { projectRoot: workspace, title: "Session A" },
      meta,
    );
    const sessB = await callRpc(
      client,
      "CreateSession",
      { projectRoot: workspace, title: "Session B" },
      meta,
    );

    // Seed 299 more events on sessA (total 300 events on sessA) interleaved with 20 events on sessB
    const seedDb = new DatabaseSync(dbPath);
    seedDb.exec("BEGIN IMMEDIATE");
    const insertEvent = seedDb.prepare(
      "INSERT INTO events(event_id, type, session_id, payload_json, terminal) VALUES (?, ?, ?, ?, 0)",
    );
    for (let i = 1; i <= 299; i += 1) {
      insertEvent.run(`evt_a_${i}`, "test.step", sessA.id, JSON.stringify({ step: i }));
      if (i % 15 === 0) {
        insertEvent.run(`evt_b_${i}`, "test.other", sessB.id, JSON.stringify({ step: i }));
      }
    }
    seedDb.exec("COMMIT");
    seedDb.close();

    // 1. Bounded GetSnapshot pagination pinned at snapshotRevision even while new events arrive mid-paging
    const page1 = await callRpc(
      client,
      "GetSnapshot",
      { sessionId: sessA.id, lastSeenRevision: 0, snapshotRevision: 0 },
      meta,
    );
    assert.equal(page1.events.length, 256);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextRevision, page1.events[255].revision);
    assert.ok(page1.events.every((e) => e.sessionId === sessA.id));

    // Rename sessA while page 2 is still pinned to page1.eventRevision
    await callRpc(client, "RenameSession", { sessionId: sessA.id, title: "Session A Mid-Page" }, meta);

    const page2 = await callRpc(
      client,
      "GetSnapshot",
      { sessionId: sessA.id, lastSeenRevision: page1.nextRevision, snapshotRevision: page1.eventRevision },
      meta,
    );
    assert.equal(page2.hasMore, false);
    assert.equal(page2.events.length, 44);
    assert.equal(page2.nextRevision, page1.eventRevision);
    assert.ok(page2.events.every((e) => e.sessionId === sessA.id));

    const combinedPageRevisions = [...page1.events, ...page2.events].map((e) => e.revision);
    assert.equal(combinedPageRevisions.length, 300);
    for (let i = 1; i < combinedPageRevisions.length; i += 1) {
      assert.ok(combinedPageRevisions[i] > combinedPageRevisions[i - 1], "revisions must strictly increase");
    }
    assert.equal(new Set(combinedPageRevisions).size, 300, "zero duplicate events across pages");

    // 2. Resume SubscribeEvents from page2.nextRevision -> receives ONLY the mid-page RenameSession event (> nextRevision)
    const sub1 = client.SubscribeEvents({ sessionId: sessA.id, afterRevision: page2.nextRevision }, meta);
    await waitForStreamMetadata(sub1);
    const live1 = await collectStreamItems(sub1, 1);
    assert.equal(live1[0].type, "session.renamed");
    assert.ok(live1[0].revision > page2.nextRevision);

    // 3. Disconnect, emit more events (interleaved with sessB), reconnect -> duplicate suppression & monotonic ordering
    let lastRevision = live1[0].revision;
    sub1.cancel();

    await callRpc(client, "RenameSession", { sessionId: sessB.id, title: "Session B Noise" }, meta);
    await callRpc(client, "RenameSession", { sessionId: sessA.id, title: "Session A Offline 1" }, meta);
    await callRpc(client, "RenameSession", { sessionId: sessA.id, title: "Session A Offline 2" }, meta);

    const sub2 = client.SubscribeEvents({ sessionId: sessA.id, afterRevision: lastRevision }, meta);
    await waitForStreamMetadata(sub2);
    const offlineCatchup = await collectStreamItems(sub2, 2);
    assert.deepEqual(
      offlineCatchup.map((e) => JSON.parse(e.payloadJson).title),
      ["Session A Offline 1", "Session A Offline 2"],
    );
    assert.ok(offlineCatchup[0].revision > lastRevision);
    assert.ok(offlineCatchup[1].revision > offlineCatchup[0].revision);
    lastRevision = offlineCatchup[1].revision;
    sub2.cancel();

    // 4. Invalid out-of-history revisions fail with INVALID_ARGUMENT
    await assert.rejects(
      callRpc(client, "GetSnapshot", { sessionId: sessA.id, lastSeenRevision: lastRevision + 999, snapshotRevision: 0 }, meta),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    const badSub = client.SubscribeEvents({ sessionId: sessA.id, afterRevision: lastRevision + 999 }, meta);
    await assert.rejects(
      new Promise((_, rej) => badSub.once("error", rej)),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );

    // 5. >512 lag overflow -> recover via GetSnapshot pagination -> resume SubscribeEvents
    const lagDb = new DatabaseSync(dbPath);
    lagDb.exec("BEGIN IMMEDIATE");
    const insertLag = lagDb.prepare(
      "INSERT INTO events(event_id, type, session_id, payload_json, terminal) VALUES (?, 'test.lag', ?, '{}', 0)",
    );
    for (let i = 0; i < 530; i += 1) {
      insertLag.run(`evt_lag_${i}`, sessA.id);
    }
    lagDb.exec("COMMIT");
    lagDb.close();

    const overflowSub = client.SubscribeEvents({ sessionId: sessA.id, afterRevision: lastRevision }, meta);
    await assert.rejects(
      new Promise((_, rej) => overflowSub.once("error", rej)),
      (err) => err.code === grpc.status.RESOURCE_EXHAUSTED,
    );

    let cursor = lastRevision;
    let pinnedRevision = 0;
    const recovered = [];
    for (;;) {
      const snap = await callRpc(
        client,
        "GetSnapshot",
        { sessionId: sessA.id, lastSeenRevision: cursor, snapshotRevision: pinnedRevision },
        meta,
      );
      if (!pinnedRevision) pinnedRevision = snap.eventRevision;
      recovered.push(...snap.events);
      cursor = snap.nextRevision;
      if (!snap.hasMore) break;
    }
    assert.equal(recovered.length, 530);
    assert.ok(recovered[0].revision > lastRevision);

    const sub3 = client.SubscribeEvents({ sessionId: sessA.id, afterRevision: cursor }, meta);
    await waitForStreamMetadata(sub3);
    const liveFinalPromise = collectStreamItems(sub3, 1);
    await callRpc(client, "RenameSession", { sessionId: sessA.id, title: "Session A Resumed" }, meta);
    const [finalEvt] = await liveFinalPromise;
    assert.ok(finalEvt.revision > cursor);
    assert.equal(JSON.parse(finalEvt.payloadJson).title, "Session A Resumed");
    sub3.cancel();

    lastRevision = finalEvt.revision;
  } finally {
    client.close();
    await host.stop();
  }

  // 6. Verify Python Host can reconcile the exact same DB from a mid-history revision cleanly
  if (pyAvailable) {
    const pyToken = randomBytes(32).toString("hex");
    const pyHost = await startPythonHost(socketPath, dbPath, pyToken);
    const pyClient = createRawHostClient(socketPath);
    const pyMeta = authMeta(pyToken);
    try {
      const sessions = await callRpc(pyClient, "ListSessions", {}, pyMeta);
      const sessA = sessions.sessions.find((s) => s.title === "Session A Resumed");
      assert.ok(sessA);

      const pyPage1 = await callRpc(
        pyClient,
        "GetSnapshot",
        { sessionId: sessA.id, lastSeenRevision: 0, snapshotRevision: 0 },
        pyMeta,
      );
      assert.equal(pyPage1.events.length, 256);
      assert.equal(pyPage1.hasMore, true);

      // Reconcile remaining pages up to current revision
      let rev = pyPage1.nextRevision;
      const totalEvents = [...pyPage1.events];
      for (;;) {
        const nextSnap = await callRpc(
          pyClient,
          "GetSnapshot",
          { sessionId: sessA.id, lastSeenRevision: rev, snapshotRevision: pyPage1.eventRevision },
          pyMeta,
        );
        totalEvents.push(...nextSnap.events);
        rev = nextSnap.nextRevision;
        if (!nextSnap.hasMore) break;
      }
      assert.equal(rev, pyPage1.eventRevision);
      assert.equal(totalEvents.length, 834);

      const pySub = pyClient.SubscribeEvents({ sessionId: sessA.id, afterRevision: rev }, pyMeta);
      await waitForStreamMetadata(pySub);
      const pyLivePromise = collectStreamItems(pySub, 1);
      await callRpc(pyClient, "RenameSession", { sessionId: sessA.id, title: "Python Final" }, pyMeta);
      const [pyEvt] = await pyLivePromise;
      assert.ok(pyEvt.revision > rev);
      assert.equal(JSON.parse(pyEvt.payloadJson).title, "Python Final");
      pySub.cancel();
    } finally {
      pyClient.close();
      await pyHost.stop();
    }
  }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Notifications post-review edge cases: restart persistence, malformed JSON fallback, GetSnapshot turns/tasks redaction, and SubscribeNotifications backpressure timeout", async () => {
  const dir = makeTempDir("nh-notif-postreview-");
  const pyAvailable = existsSync(PYTHON_BIN);

  try {
    const dbPath = join(dir, "host.sqlite");
    const socketPath = join(dir, "host.sock");
    const initStore = new NodeHostStore(dbPath);
    initStore.close();
    seedNotificationFixtures(dbPath);

    // Malformed notification_json + queued/running turns & secret task lease for GetSnapshot inspection
    const db = new DatabaseSync(dbPath);
    db.exec(`
      INSERT INTO turns(id, session_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms)
      VALUES
        ('turn_bad_notif', 'sess_n1', 1, 'agent-runtime', 'turn-secret-lease', 9999999999999, 'completed', 1700000000950, 1700000000950),
        ('turn_queued_1', 'sess_n1', 1, 'agent-runtime', 'queued-secret-lease', 9999999999999, 'queued', 1700000000960, 1700000000960),
        ('turn_queued_2', 'sess_n1', 1, 'agent-runtime', 'queued-secret-lease-2', 9999999999999, 'queued', 1700000000961, 1700000000961);
      UPDATE turns SET result_json = '{"resultHash":"hash_turn_bad_950"}' WHERE id = 'turn_bad_notif';
      INSERT INTO turn_notifications(turn_id, notification_json, read_at)
      VALUES ('turn_bad_notif', '{corrupted-json', NULL);
      INSERT INTO tasks(id, session_id, turn_id, parent_tool_call_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, report, error_code)
      VALUES ('task_n1', 'sess_n1', 'turn_a', 'tc_1', 3, 'agent-runtime', 'super-secret-task-lease', 9999999999999, 'running', 'working', '');
    `);
    db.close();

    // 1. Mark read, MarkAllRead, and ClearNotifications survive restart + malformed fallback
    const tok1 = randomBytes(32).toString("hex");
    const h1 = await startNodeHostServer({ socketPath, dbPath, authToken: tok1, protoPath: PROTO_PATH });
    const c1 = createRawHostClient(socketPath);
    try {
      const m1 = authMeta(tok1);
      const initialList = await callRpc(c1, "ListNotifications", { limit: 20 }, m1);
      assert.ok(initialList.notifications.length >= 4);
      const badRow = initialList.notifications.find((n) => n.turnId === "turn_bad_notif");
      assert.ok(badRow);
      assert.equal(badRow.kind, "task.completed");

      const snap = await callRpc(c1, "GetSnapshot", { sessionId: "sess_n1", lastSeenRevision: 0, snapshotRevision: 0 }, m1);
      const q1 = snap.turns.find((t) => t.turnId === "turn_queued_1");
      const q2 = snap.turns.find((t) => t.turnId === "turn_queued_2");
      const tBad = snap.turns.find((t) => t.turnId === "turn_bad_notif");
      assert.equal(q1.queuePosition, 1);
      assert.equal(q2.queuePosition, 2);
      assert.equal(tBad.resultHash, "hash_turn_bad_950");
      assert.equal(Object.hasOwn(tBad, "leaseToken"), false);
      assert.equal(snap.tasks.length, 1);
      assert.equal(snap.tasks[0].taskId, "task_n1");
      assert.equal(snap.tasks[0].leaseToken, "");
      assert.equal(JSON.stringify(snap).includes("super-secret-task-lease"), false);
      assert.equal(JSON.stringify(snap).includes("turn-secret-lease"), false);

      await callRpc(c1, "MarkNotificationRead", { id: "turn:turn_a" }, m1);
    } finally {
      c1.close();
      await h1.stop();
    }

    if (pyAvailable) {
      const pyTok = randomBytes(32).toString("hex");
      const pyH = await startPythonHost(socketPath, dbPath, pyTok);
      const pyC = createRawHostClient(socketPath);
      try {
        const pySnap = await callRpc(
          pyC,
          "GetSnapshot",
          { sessionId: "sess_n1", lastSeenRevision: 0, snapshotRevision: 0 },
          authMeta(pyTok),
        );
        const pyQ1 = pySnap.turns.find((t) => t.turnId === "turn_queued_1");
        const pyBad = pySnap.turns.find((t) => t.turnId === "turn_bad_notif");
        assert.equal(pyQ1.queuePosition, 1);
        assert.equal(pyBad.resultHash, "hash_turn_bad_950");
        assert.equal(pySnap.tasks[0].leaseToken, "");
      } finally {
        pyC.close();
        await pyH.stop();
      }
    }

    const tok2 = randomBytes(32).toString("hex");
    const h2 = await startNodeHostServer({ socketPath, dbPath, authToken: tok2, protoPath: PROTO_PATH });
    const c2 = createRawHostClient(socketPath);
    try {
      const m2 = authMeta(tok2);
      const afterRestart = await callRpc(c2, "ListNotifications", { limit: 20 }, m2);
      const aAfter = afterRestart.notifications.find((n) => n.id === "turn:turn_a");
      assert.ok(aAfter?.readAt);
      await callRpc(c2, "MarkAllNotificationsRead", {}, m2);
    } finally {
      c2.close();
      await h2.stop();
    }

    const tok3 = randomBytes(32).toString("hex");
    const h3 = await startNodeHostServer({ socketPath, dbPath, authToken: tok3, protoPath: PROTO_PATH });
    const c3 = createRawHostClient(socketPath);
    try {
      const m3 = authMeta(tok3);
      assert.equal((await callRpc(c3, "ListNotifications", { unreadOnly: true }, m3)).notifications.length, 0);
      await callRpc(c3, "ClearNotifications", {}, m3);
    } finally {
      c3.close();
      await h3.stop();
    }

    const tok4 = randomBytes(32).toString("hex");
    const h4 = await startNodeHostServer({ socketPath, dbPath, authToken: tok4, protoPath: PROTO_PATH });
    const c4 = createRawHostClient(socketPath);
    try {
      assert.equal((await callRpc(c4, "ListNotifications", {}, authMeta(tok4))).notifications.length, 0);
    } finally {
      c4.close();
      await h4.stop();
    }

    // 2. SubscribeNotifications 1s backpressure timeout yields RESOURCE_EXHAUSTED
    const bpDb = new NodeHostStore(join(dir, "bp.sqlite"));
    const registry = new HostControlRegistry();
    registerSettingsNotificationsModule(registry, {
      store: bpDb,
      registerStreamAborter: () => () => {},
    });
    const bpToken = randomBytes(32).toString("hex");
    const hostPkgDef = protoLoader.loadSync(PROTO_PATH, {
      keepCase: false,
      longs: Number,
      enums: String,
      defaults: true,
      oneofs: true,
    });
    const hostServiceDef = grpc.loadPackageDefinition(hostPkgDef).agent_host.v1.HostControl.service;
    const serviceImpl = registry.buildServiceImplementation(hostServiceDef, bpToken);
    const mockStream = Object.assign(new EventEmitter(), {
      cancelled: false,
      destroyed: false,
      metadata: authMeta(bpToken),
      sendMetadata: () => {},
      write: () => false,
      end: () => {},
    });
    const errPromise = new Promise((resolveErr) => {
      mockStream.once("error", resolveErr);
    });
    try {
      serviceImpl.SubscribeNotifications(mockStream);
      emitHostNotification(bpDb, "test.backpressure", { seq: 1 });
      const err = await errPromise;
      assert.equal(err.code, grpc.status.RESOURCE_EXHAUSTED);
    } finally {
      mockStream.destroyed = true;
      mockStream.emit("close");
      bpDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
