import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  NodeHostStore,
  beginTurn,
  canonicalJsonStringify,
  createSession,
  findSessionMessageRow,
  upsertTurnMessage,
} from "../dist/index.js";
import { readNumber, readString } from "../dist/store.js";

function withTempStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), "loom-t02-hotpath-"));
  chmodSync(dir, 0o700);
  const workspace = join(dir, "project");
  mkdirSync(workspace);
  const dbPath = join(dir, "host.sqlite");
  const store = new NodeHostStore(dbPath);
  try {
    return fn({ store, dbPath, workspace, dir });
  } finally {
    if (!store.isClosed()) {
      store.close();
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test("NodeHostStore caches prepared statements in a bounded LRU and disposes them on close", () => {
  withTempStore(({ store, workspace }) => {
    const session = createSession(store, {
      projectRoot: workspace,
      title: "lru-cache",
      idempotencyKey: "",
      isolated: false,
      configurationJson: "",
    });

    const origPrepare = store.db.prepare.bind(store.db);
    let prepareCalls = 0;
    let closeCalls = 0;
    const preparedSqls = [];
    store.db.prepare = (sql) => {
      prepareCalls += 1;
      preparedSqls.push(sql);
      const stmt = origPrepare(sql);
      const origClose = stmt.close.bind(stmt);
      stmt.close = () => {
        closeCalls += 1;
        return origClose();
      };
      return stmt;
    };

    const repeatedSql = "SELECT id, title FROM sessions WHERE id = ?";
    const first = store.queryOne(repeatedSql, session.id);
    const second = store.queryOne(repeatedSql, session.id);
    assert.equal(readString(first, "id"), session.id);
    assert.equal(readString(second, "title"), "lru-cache");
    assert.equal(prepareCalls, 1, "repeated query should reuse cached prepared statement");

    // Exceed the bounded LRU capacity with distinct SQL strings to force eviction.
    const distinctCount = 300;
    for (let i = 0; i < distinctCount; i += 1) {
      const row = store.queryOne(`SELECT ${i} AS n`);
      assert.equal(readNumber(row, "n"), i);
    }
    assert.ok(closeCalls > 0, "evicting old statements from the bounded LRU should close them");

    const preparesBeforeRequery = prepareCalls;
    const evictedRow = store.queryOne("SELECT 0 AS n");
    assert.equal(readNumber(evictedRow, "n"), 0);
    assert.equal(
      prepareCalls,
      preparesBeforeRequery + 1,
      "evicted statement should be re-prepared when requested again",
    );

    const closesBeforeShutdown = closeCalls;
    store.close();
    assert.ok(
      closeCalls > closesBeforeShutdown,
      "store.close() should dispose all remaining cached prepared statements",
    );
  });
});

test("NodeHostStore tracks monotonic event revision in memory to skip MAX(revision) queries", () => {
  withTempStore(({ store, dbPath, workspace }) => {
    const session = createSession(store, {
      projectRoot: workspace,
      title: "rev-cache",
      idempotencyKey: "",
      isolated: false,
      configurationJson: "",
    });

    const initialRev = store.currentRevision();
    assert.ok(initialRev >= 0);

    const origQueryOne = store.queryOne.bind(store);
    let maxRevisionQueries = 0;
    store.queryOne = (sql, ...params) => {
      if (sql.includes("MAX(revision)")) {
        maxRevisionQueries += 1;
      }
      return origQueryOne(sql, ...params);
    };

    assert.deepEqual(
      store.readEventsAfter(session.id, store.currentRevision(), () => {}),
      [],
    );
    assert.equal(store.currentRevision(), initialRev);
    assert.equal(
      maxRevisionQueries,
      0,
      "idle readEventsAfter and currentRevision must not query SELECT MAX(revision)",
    );

    // Rolled-back transaction must not advance the in-memory revision.
    assert.throws(() => {
      store.withImmediateTransaction(() => {
        store.appendEvent("test.rolled_back", session.id, { ok: false });
        throw new Error("rollback");
      });
    }, /rollback/);
    assert.equal(store.currentRevision(), initialRev);

    // Committed transaction advances revision monotonically.
    const rev1 = store.withImmediateTransaction(() =>
      store.appendEvent("test.committed", session.id, { step: 1 }),
    );
    assert.equal(store.currentRevision(), rev1);
    assert.ok(rev1 > initialRev);
    assert.equal(
      maxRevisionQueries,
      0,
      "committed appendEvent should advance in-memory revision without MAX(revision) query",
    );

    const events = store.readEventsAfter(session.id, initialRev, () => {});
    assert.equal(events.length, 1);
    assert.equal(events[0].revision, rev1);
    assert.equal(maxRevisionQueries, 0);

    // Out-of-range future revision still fails closed.
    assert.throws(
      () => store.readEventsAfter(session.id, rev1 + 100, () => {}),
      /outside the available history/,
    );

    // Reopening the database recovers the persisted revision accurately.
    store.close();
    const reopened = new NodeHostStore(dbPath);
    try {
      assert.equal(reopened.currentRevision(), rev1);
      assert.deepEqual(reopened.readEventsAfter(session.id, rev1, () => {}), []);
    } finally {
      reopened.close();
    }
  });
});

test("findSessionMessageRow and upsertTurnMessage use full composite (turn_id, message_id) index and keep NULL fallback", () => {
  withTempStore(({ store, workspace }) => {
    const session = createSession(store, {
      projectRoot: workspace,
      title: "index-plan",
      idempotencyKey: "",
      isolated: false,
      configurationJson: "",
    });
    const admission = beginTurn(store, {
      sessionId: session.id,
      runtimeGeneration: 1,
      owner: "test",
    });

    upsertTurnMessage(store, admission.turnId, {
      id: "msg-indexed-1",
      role: "assistant",
      content: "hello",
      status: "streaming",
    });

    const captured = [];
    const origQueryOne = store.queryOne.bind(store);
    store.queryOne = (sql, ...params) => {
      if (sql.includes("FROM turn_messages") && sql.includes("message_id")) {
        captured.push({ sql, params });
      }
      return origQueryOne(sql, ...params);
    };

    const found = findSessionMessageRow(store, session.id, "msg-indexed-1");
    assert.ok(found);
    assert.equal(found.turnId, admission.turnId);
    assert.equal(found.status, "streaming");

    const inserted = upsertTurnMessage(store, admission.turnId, {
      id: "msg-indexed-1",
      role: "assistant",
      content: "hello world",
      status: "complete",
    });
    assert.equal(inserted, false);

    assert.equal(captured.length, 2, "expected one fast-path query each for find and upsert");
    const findDetails = store
      .queryAll(`EXPLAIN QUERY PLAN ${captured[0].sql}`, ...captured[0].params)
      .map((row) => String(row.detail ?? ""))
      .join("\n");
    assert.match(
      findDetails,
      /idx_turn_messages_msg_id \(message_id=\?\)|idx_turn_messages_turn_msg_id \(turn_id=\? AND message_id=\?\)/,
      `expected indexed message_id lookup for findSessionMessageRow, got:\n${findDetails}`,
    );

    const upsertDetails = store
      .queryAll(`EXPLAIN QUERY PLAN ${captured[1].sql}`, ...captured[1].params)
      .map((row) => String(row.detail ?? ""))
      .join("\n");
    assert.match(
      upsertDetails,
      /idx_turn_messages_turn_msg_id \(turn_id=\? AND message_id=\?\)/,
      `expected full composite index lookup for upsertTurnMessage, got:\n${upsertDetails}`,
    );

    // Legacy row with NULL message_id must still resolve and promote cleanly.
    store.db
      .prepare(
        "INSERT INTO turn_messages(turn_id, sequence, message_json, search_text, message_id) VALUES (?, ?, ?, ?, NULL)",
      )
      .run(
        admission.turnId,
        99,
        JSON.stringify({ id: "msg-legacy-null", role: "assistant", content: "legacy", status: "streaming" }),
        "legacy",
      );
    const legacy = findSessionMessageRow(store, session.id, "msg-legacy-null");
    assert.ok(legacy);
    assert.equal(legacy.sequence, 99);
    assert.equal(legacy.status, "streaming");

    upsertTurnMessage(store, admission.turnId, {
      id: "msg-legacy-null",
      role: "assistant",
      content: "legacy promoted",
      status: "complete",
    });
    const promoted = origQueryOne(
      "SELECT message_id FROM turn_messages WHERE turn_id = ? AND sequence = 99",
      admission.turnId,
    );
    assert.equal(readString(promoted, "message_id"), "msg-legacy-null");
  });
});

test("internal storage writes use native JSON while legacy idempotency hashes stay byte-compatible", () => {
  withTempStore(({ store, workspace }) => {
    const session = createSession(store, {
      projectRoot: workspace,
      title: "json-hotpath",
      idempotencyKey: "",
      isolated: false,
      configurationJson: "",
    });
    const admission = beginTurn(store, {
      sessionId: session.id,
      runtimeGeneration: 1,
      owner: "test",
    });

    // Insert message with deliberately unsorted keys + CJK text.
    const msg = {
      role: "assistant",
      id: "msg-cjk-native",
      content: "你好世界",
      status: "complete",
    };
    upsertTurnMessage(store, admission.turnId, msg);
    const storedMsgRow = store.queryOne(
      "SELECT message_json FROM turn_messages WHERE turn_id = ? AND message_id = ?",
      admission.turnId,
      "msg-cjk-native",
    );
    const storedMsgJson = readString(storedMsgRow, "message_json");
    assert.equal(
      storedMsgJson,
      JSON.stringify(msg),
      "turn_messages.message_json should use native JSON.stringify without key sorting",
    );
    assert.ok(storedMsgJson.includes("你好世界"), "CJK text must remain raw UTF-8");

    // Stored event payloads should also use native JSON.stringify without key sorting.
    const payload = { z: 1, a: "你好" };
    const rev = store.appendEvent("test.native_json", session.id, payload);
    const eventRow = store.queryOne("SELECT payload_json FROM events WHERE revision = ?", rev);
    assert.equal(readString(eventRow, "payload_json"), JSON.stringify(payload));

    // Legacy idempotency result_json uses native JSON (raw UTF-8), while requestHash stays canonical.
    const reqA = { z: "你好", a: { d: 2, c: 1 } };
    const reqB = { a: { c: 1, d: 2 }, z: "你好" };
    const hashA = store.commandRequestHash("idem-1", reqA);
    const hashB = store.commandRequestHash("idem-1", reqB);
    assert.equal(hashA, hashB, "request hash must remain order-independent");
    const expectedLegacyHash = createHash("sha256")
      .update('{"a":{"c":1,"d":2},"z":"\\u4f60\\u597d"}', "utf8")
      .digest("hex");
    assert.equal(hashA, expectedLegacyHash, "request hash must match Python canonical JSON byte-for-byte");
    assert.equal(canonicalJsonStringify(reqA), '{"a":{"c":1,"d":2},"z":"\\u4f60\\u597d"}');

    const resultPayload = { status: "ok", text: "你好世界" };
    store.writeIdempotentResult("idem-1", hashA, resultPayload, session.id);
    const idemRow = store.queryOne(
      "SELECT result_json FROM idempotency WHERE session_id = ? AND idempotency_key = ?",
      session.id,
      "idem-1",
    );
    const storedResultJson = readString(idemRow, "result_json");
    assert.equal(
      storedResultJson,
      JSON.stringify(resultPayload),
      "idempotency result_json should use native JSON.stringify without \\uXXXX escaping",
    );
    assert.ok(storedResultJson.includes("你好世界"));
  });
});
