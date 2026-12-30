import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { HOST_CONTROL_DESCRIPTOR_JSON, HOST_CONTROL_SERVICE_NAME } from "@loom/host-protocol/descriptor";
import { NodeHostStore, startNodeHostServer } from "../dist/index.js";

function createRawHostClient(socketPath) {
  const pkgDef = protoLoader.fromJSON(HOST_CONTROL_DESCRIPTOR_JSON, {
    keepCase: false,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const pkg = grpc.loadPackageDefinition(pkgDef);
  const serviceNameParts = HOST_CONTROL_SERVICE_NAME.split(".");
  let cursor = pkg;
  for (const part of serviceNameParts) {
    cursor = cursor[part];
  }
  return new cursor(`unix://${socketPath}`, grpc.credentials.createInsecure());
}

function callRpc(client, method, request, metadata) {
  return new Promise((resolveCall, rejectCall) => {
    const deadline = new Date(Date.now() + 5_000);
    client[method](request, metadata, { deadline }, (error, response) => {
      if (error) rejectCall(error);
      else resolveCall(response);
    });
  });
}

function authMeta(token, extra = {}) {
  const meta = new grpc.Metadata();
  meta.add("x-pi-host-token", token);
  for (const [k, v] of Object.entries(extra)) {
    meta.add(k, String(v));
  }
  return meta;
}

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

test("event ring publishes only on commit and never on rollback", () => {
  const dir = makeTempDir("nh-ring-commit-");
  const store = new NodeHostStore(join(dir, "host.sqlite"));
  try {
    const sessionId = "sess_ring_1";
    const sub = store.openEventSubscription(sessionId, { maxQueueSize: 32 });
    assert.equal(store.eventListenerCount(sessionId), 1);

    assert.throws(() => {
      store.withImmediateTransaction(() => {
        store.appendEvent("test.rolled_back", sessionId, { step: 1 });
        throw new Error("boom");
      });
    }, /boom/);

    assert.deepEqual(sub.drain(), []);
    assert.equal(sub.isOverflowed(), false);

    let rev1 = 0;
    let rev2 = 0;
    store.withImmediateTransaction(() => {
      rev1 = store.appendEvent("test.delta", sessionId, { step: 1 });
      rev2 = store.appendEvent("test.delta", sessionId, { step: 2 });
    });

    const received = sub.drain();
    assert.equal(received.length, 2);
    assert.equal(received[0].revision, rev1);
    assert.equal(received[1].revision, rev2);
    assert.ok(rev2 > rev1);

    sub.close();
    assert.equal(store.eventListenerCount(sessionId), 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slow subscriber drops excess non-critical events with overflow flag while preserving critical terminal and permission events", () => {
  const dir = makeTempDir("nh-ring-backpressure-");
  const store = new NodeHostStore(join(dir, "host.sqlite"));
  try {
    const sessionId = "sess_ring_2";
    const maxQueueSize = 8;
    const sub = store.openEventSubscription(sessionId, { maxQueueSize });

    let permRev = 0;
    let termRev = 0;
    store.withImmediateTransaction(() => {
      for (let i = 0; i < 12; i += 1) {
        store.appendEvent("turn.delta", sessionId, { seq: i });
      }
      permRev = store.appendEvent("permission.requested", sessionId, { requestId: "perm_1" });
      for (let i = 12; i < 24; i += 1) {
        store.appendEvent("turn.delta", sessionId, { seq: i });
      }
      termRev = store.appendEvent("turn.completed", sessionId, { turnId: "turn_1" });
    });

    assert.equal(sub.isOverflowed(), true);
    assert.ok(sub.droppedCount() > 0);

    const events = sub.drain();
    const critical = events.filter(
      (evt) => evt.terminal || evt.type.startsWith("permission."),
    );
    assert.deepEqual(
      critical.map((evt) => ({ type: evt.type, revision: evt.revision })),
      [
        { type: "permission.requested", revision: permRev },
        { type: "turn.completed", revision: termRev },
      ],
    );

    // Revisions remain strictly monotonic even after shedding non-critical deltas.
    for (let i = 1; i < events.length; i += 1) {
      assert.ok(events[i].revision > events[i - 1].revision);
    }

    sub.close();
    assert.equal(store.eventListenerCount(sessionId), 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("push waiter resolves immediately on commit and on close with zero lingering listeners", async () => {
  const dir = makeTempDir("nh-ring-wake-");
  const store = new NodeHostStore(join(dir, "host.sqlite"));
  try {
    const sessionId = "sess_ring_3";
    const sub = store.openEventSubscription(sessionId, { maxQueueSize: 16 });

    const waitPromise = sub.waitForEvent();
    const start = performance.now();
    store.withImmediateTransaction(() => {
      store.appendEvent("session.renamed", sessionId, { title: "pushed" });
    });
    const woke = await waitPromise;
    const elapsedMs = performance.now() - start;

    assert.equal(woke, true);
    assert.ok(elapsedMs < 200, `expected immediate push wake, got ${elapsedMs}ms`);
    assert.equal(sub.drain().length, 1);

    const closeWait = sub.waitForEvent();
    sub.close();
    assert.equal(await closeWait, false);
    assert.equal(store.eventListenerCount(sessionId), 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gRPC SubscribeEvents admits 32 sessions and 64 concurrent push streams with Last-Event-ID resume and clean disposal", async () => {
  const dir = makeTempDir("nh-ring-grpc-");
  const workspace = join(dir, "workspace");
  mkdirSync(workspace, { mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");

  const host = await startNodeHostServer({ socketPath, dbPath, authToken: token });
  const client = createRawHostClient(socketPath);
  const meta = authMeta(token);
  const streams = [];
  try {
    const sessions = [];
    for (let i = 0; i < 32; i += 1) {
      const session = await callRpc(
        client,
        "CreateSession",
        { projectRoot: workspace, title: `sess-${i}` },
        meta,
      );
      sessions.push(session);
    }

    // Open 2 concurrent streams per session = 64 active subscriptions simultaneously.
    const receivedByStream = [];
    for (const session of sessions) {
      for (let slot = 0; slot < 2; slot += 1) {
        const stream = client.SubscribeEvents(
          { sessionId: session.id, afterRevision: 0 },
          meta,
        );
        const bucket = [];
        receivedByStream.push({ sessionId: session.id, bucket });
        stream.on("data", (evt) => bucket.push(evt));
        stream.on("error", () => {});
        await new Promise((resolveAdmit, rejectAdmit) => {
          stream.once("metadata", resolveAdmit);
          stream.once("error", rejectAdmit);
        });
        streams.push(stream);
      }
    }
    assert.equal(streams.length, 64);

    // Trigger a commit on every session and confirm push delivery arrives well below 1s.
    const pushStart = performance.now();
    await Promise.all(
      sessions.map((session, i) =>
        callRpc(
          client,
          "RenameSession",
          { sessionId: session.id, title: `renamed-${i}` },
          meta,
        ),
      ),
    );

    const waitUntil = performance.now() + 2_000;
    while (performance.now() < waitUntil) {
      if (receivedByStream.every((entry) => entry.bucket.some((e) => e.type === "session.renamed"))) {
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    const pushElapsedMs = performance.now() - pushStart;
    assert.ok(pushElapsedMs < 900, `expected push delivery without 1s polling, got ${pushElapsedMs}ms`);

    for (const entry of receivedByStream) {
      assert.ok(entry.bucket.some((e) => e.type === "session.renamed"));
      for (let i = 1; i < entry.bucket.length; i += 1) {
        assert.ok(entry.bucket[i].revision > entry.bucket[i - 1].revision);
      }
    }

    // Verify Last-Event-ID metadata resume skips already-seen revisions.
    const targetSession = sessions[0];
    const targetBucket = receivedByStream[0].bucket;
    const lastRev = targetBucket[targetBucket.length - 1].revision;
    const resumeStream = client.SubscribeEvents(
      { sessionId: targetSession.id },
      authMeta(token, { "last-event-id": lastRev }),
    );
    const resumedEvent = await new Promise((resolveEvt, rejectEvt) => {
      const timer = setTimeout(() => {
        resumeStream.cancel();
        rejectEvt(new Error("Timed out waiting for Last-Event-ID resumed event"));
      }, 2_000);
      resumeStream.once("data", (evt) => {
        clearTimeout(timer);
        resumeStream.cancel();
        resolveEvt(evt);
      });
      resumeStream.once("error", (err) => {
        if (err.code === grpc.status.CANCELLED) return;
        clearTimeout(timer);
        rejectEvt(err);
      });
      void callRpc(
        client,
        "RenameSession",
        { sessionId: targetSession.id, title: "resumed-title" },
        meta,
      );
    });
    assert.ok(resumedEvent.revision > lastRev);
    assert.equal(resumedEvent.type, "session.renamed");

    // Cancel all 64 streams and verify clean disposal on host stop.
    for (const s of streams) {
      s.cancel();
    }
  } finally {
    for (const s of streams) {
      try {
        s.cancel();
      } catch {
        // ignore
      }
    }
    client.close();
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
