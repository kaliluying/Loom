import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  NodeHostStore,
  SCHEMA_VERSION,
  appendMessage,
  beginTurn,
  commitTurnResult,
  createSession,
  getTurn,
  searchSessions,
  upsertTurnMessage,
} from "../dist/index.js";
import { deleteHistoryMessage, historyMessages } from "../dist/session-history.js";
import { hydrateMessageCas, readSnapshotBytes } from "../dist/cas.js";
import { querySessionTranscriptWindow } from "../dist/session-window.js";

function withTempDir(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function createLegacyV22Fixture(dbPath, projectRoot, version = 22) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      project_root TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'agent',
      permission_mode TEXT NOT NULL DEFAULT 'inherit',
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      deleted_at_ms INTEGER DEFAULT NULL
    );
    CREATE TABLE capability_grants (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      project_root TEXT NOT NULL,
      capability TEXT NOT NULL,
      capability_class TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      created_at_ms INTEGER NOT NULL
    );
    CREATE TABLE worktrees (
      id TEXT PRIMARY KEY,
      session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      delegation_id TEXT,
      path TEXT NOT NULL UNIQUE,
      common_dir TEXT NOT NULL,
      prefix TEXT NOT NULL DEFAULT '',
      branch TEXT NOT NULL,
      owner_branch TEXT NOT NULL,
      status TEXT NOT NULL,
      setup_status TEXT,
      setup_log TEXT,
      port_base INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE worktree_setup_commands (
      project_path TEXT PRIMARY KEY,
      command TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE events (
      revision INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL,
      session_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      terminal INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE idempotency (
      session_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      result_json TEXT NOT NULL,
      PRIMARY KEY (session_id, idempotency_key)
    );
    CREATE TABLE project_groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      primary_path TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0,
      last_opened_at_ms INTEGER NOT NULL,
      detached_paths_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE project_group_roots (
      group_id TEXT NOT NULL REFERENCES project_groups(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      position INTEGER NOT NULL,
      PRIMARY KEY (group_id, path),
      UNIQUE (group_id, position)
    );
    CREATE TABLE project_group_settings (
      group_id TEXT PRIMARY KEY REFERENCES project_groups(id) ON DELETE CASCADE,
      memory_json TEXT NOT NULL,
      instructions TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE project_group_session_roots (path TEXT PRIMARY KEY);
    CREATE TABLE turns (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      task_id TEXT,
      runtime_generation INTEGER NOT NULL,
      owner TEXT NOT NULL,
      lease_token TEXT NOT NULL UNIQUE,
      lease_expires_at_ms INTEGER NOT NULL,
      status TEXT NOT NULL,
      proposal_hash TEXT,
      result_json TEXT,
      usage_json TEXT,
      notification_json TEXT,
      error_code TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      turn_id TEXT NOT NULL REFERENCES turns(id),
      parent_tool_call_id TEXT NOT NULL,
      runtime_generation INTEGER NOT NULL,
      owner TEXT NOT NULL,
      lease_token TEXT NOT NULL UNIQUE,
      lease_expires_at_ms INTEGER NOT NULL,
      status TEXT NOT NULL,
      report TEXT NOT NULL DEFAULT '',
      error_code TEXT NOT NULL DEFAULT '',
      proposal_hash TEXT,
      UNIQUE(turn_id, parent_tool_call_id)
    );
    CREATE TABLE turn_messages (
      turn_id TEXT NOT NULL REFERENCES turns(id),
      sequence INTEGER NOT NULL,
      message_json TEXT NOT NULL,
      search_text TEXT,
      message_id TEXT,
      PRIMARY KEY (turn_id, sequence)
    );
    CREATE TABLE turn_usage (
      turn_id TEXT PRIMARY KEY REFERENCES turns(id),
      usage_json TEXT NOT NULL
    );
    CREATE TABLE turn_notifications (
      turn_id TEXT PRIMARY KEY REFERENCES turns(id),
      notification_json TEXT NOT NULL,
      read_at INTEGER
    );
    CREATE TABLE workspace_snapshots (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      tag TEXT NOT NULL,
      content BLOB NOT NULL,
      sha256 TEXT NOT NULL,
      seen_lines_json TEXT,
      created_at_ms INTEGER NOT NULL,
      PRIMARY KEY (session_id, path, tag)
    );
    CREATE TABLE providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      vendor_key TEXT NOT NULL DEFAULT 'custom',
      base_url TEXT,
      api_style TEXT,
      auth_kind TEXT NOT NULL DEFAULT 'api_key_and_base_url',
      secret_ref TEXT,
      models_json TEXT NOT NULL DEFAULT '[]',
      config_json TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      owner_plugin_id TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE credentials (
      id TEXT PRIMARY KEY,
      credential_type TEXT NOT NULL DEFAULT 'user',
      purpose TEXT NOT NULL,
      secret_ref TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE mcp_servers (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      transport TEXT NOT NULL,
      command TEXT NOT NULL DEFAULT '',
      args_json TEXT NOT NULL DEFAULT '[]',
      env_json TEXT NOT NULL DEFAULT '{}',
      url TEXT NOT NULL DEFAULT '',
      headers_json TEXT NOT NULL DEFAULT '{}',
      timeout_seconds INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      scope_json TEXT NOT NULL DEFAULT '{}',
      description TEXT NOT NULL DEFAULT '',
      level TEXT NOT NULL DEFAULT 'global',
      project_path TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE kv (
      ns TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (ns, key)
    );
    CREATE TABLE turn_queue (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      principal TEXT NOT NULL,
      idempotency_key TEXT,
      input_hash TEXT NOT NULL,
      content TEXT NOT NULL,
      attachments_json TEXT,
      session_message_id TEXT,
      user_message_id TEXT,
      permission_mode TEXT NOT NULL,
      position INTEGER NOT NULL,
      priority INTEGER,
      voice_origin_json TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE session_collaboration_links (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      created_by_session_id TEXT NOT NULL,
      plugin_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE session_collaboration_messages (
      id TEXT PRIMARY KEY,
      plugin_id TEXT NOT NULL,
      source_session_id TEXT NOT NULL,
      source_title TEXT NOT NULL,
      target_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      target_title TEXT NOT NULL,
      kind TEXT NOT NULL,
      content TEXT NOT NULL,
      status TEXT NOT NULL,
      notify_on_completion INTEGER NOT NULL DEFAULT 0,
      turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL,
      reply_to_message_id TEXT,
      idempotency_key TEXT NOT NULL,
      remaining_hops INTEGER NOT NULL,
      permission_ceiling TEXT NOT NULL,
      result TEXT,
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(plugin_id, source_session_id, idempotency_key)
    );
    CREATE TABLE message_revisions (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      root_user_id TEXT NOT NULL,
      revision_index INTEGER NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 0,
      messages_json TEXT NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      UNIQUE(session_id, root_user_id, revision_index)
    );
    CREATE TABLE todo_snapshots (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      todos_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE session_compactions (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      summary TEXT NOT NULL,
      first_kept_message_id TEXT,
      through_message_id TEXT NOT NULL,
      tokens_before INTEGER NOT NULL,
      usage_json TEXT,
      retained_tail_json TEXT,
      details_json TEXT,
      provider_id TEXT,
      model_id TEXT,
      created_at_ms INTEGER NOT NULL,
      sequence INTEGER NOT NULL
    );
    CREATE TABLE plan_approvals (
      request_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL DEFAULT 'plan',
      plan_json TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      question TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      action TEXT,
      target_permission_mode TEXT,
      feedback TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER,
      resolved_at INTEGER,
      error_code TEXT,
      artifact_relative_path TEXT,
      artifact_sha256 TEXT,
      artifact_size_bytes INTEGER,
      version INTEGER NOT NULL DEFAULT 1,
      execution_id TEXT UNIQUE,
      execution_state TEXT
    );
    CREATE TABLE scheduled_tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      cadence TEXT NOT NULL DEFAULT 'manual',
      enabled INTEGER NOT NULL DEFAULT 1,
      project_id TEXT,
      config_json TEXT NOT NULL DEFAULT '{}',
      last_run_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE task_runs (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
      session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'running',
      error_code TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER
    );
    CREATE TABLE artifacts (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      principal TEXT NOT NULL,
      tool_call_id TEXT NOT NULL,
      size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      media_type TEXT NOT NULL
    );
    PRAGMA user_version = ${version};
  `);

  const sysPrompt = "SYSTEM PROMPT SHARED: " + "S".repeat(2048);
  const bigToolResult = "TOOL RESULT PAYLOAD: " + "T".repeat(4096);
  const msg1 = { id: "legacy-u1", role: "user", content: "Legacy 中文检索目标 alpha", status: "complete" };
  const msg2 = {
    id: "legacy-a1",
    role: "assistant",
    content: "Legacy assistant reply beta",
    modelSystem: sysPrompt,
    status: "complete",
  };
  const msg3 = {
    id: "legacy-t1",
    role: "tool",
    toolCallId: "tc-legacy-1",
    toolName: "Read",
    toolResult: bigToolResult,
    status: "complete",
  };
  const msg4 = {
    id: "legacy-a2",
    role: "assistant",
    content: "Second turn reply gamma",
    modelSystem: sysPrompt,
    status: "complete",
  };
  const snapBytes = Buffer.from("SNAP_CONTENT_" + "B".repeat(4096), "utf8");
  const snapSha = createHash("sha256").update(snapBytes).digest("hex");

  db.prepare(
    "INSERT INTO sessions(id, project_root, title, status, created_at_ms, updated_at_ms) VALUES (?, ?, ?, 'active', 100, 200)",
  ).run("sess-legacy", projectRoot, "Legacy Session");

  db.prepare(
    `INSERT INTO turns(id, session_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, proposal_hash, result_json, created_at_ms, updated_at_ms)
     VALUES (?, ?, 1, 'agent-runtime', 'lease-1', 9999999999999, 'completed', 'hash-1', ?, 101, 102)`,
  ).run(
    "turn-legacy-1",
    "sess-legacy",
    JSON.stringify({
      turnId: "turn-legacy-1",
      sessionId: "sess-legacy",
      taskId: "",
      status: "completed",
      runtimeGeneration: 1,
      messages: [msg1, msg2, msg3],
      usage: null,
      notification: null,
      errorCode: null,
      resultHash: "hash-1",
      eventRevision: 1,
    }),
  );

  db.prepare(
    `INSERT INTO turns(id, session_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, proposal_hash, result_json, created_at_ms, updated_at_ms)
     VALUES (?, ?, 1, 'agent-runtime', 'lease-2', 9999999999999, 'completed', 'hash-2', ?, 103, 104)`,
  ).run(
    "turn-legacy-2",
    "sess-legacy",
    JSON.stringify({
      turnId: "turn-legacy-2",
      sessionId: "sess-legacy",
      taskId: "",
      status: "completed",
      runtimeGeneration: 1,
      messages: [msg4],
      usage: null,
      notification: null,
      errorCode: null,
      resultHash: "hash-2",
      eventRevision: 2,
    }),
  );

  const insertMsg = db.prepare(
    "INSERT INTO turn_messages(turn_id, sequence, message_json, search_text, message_id) VALUES (?, ?, ?, ?, ?)",
  );
  insertMsg.run("turn-legacy-1", 0, JSON.stringify(msg1), msg1.content.toLowerCase(), msg1.id);
  insertMsg.run("turn-legacy-1", 1, JSON.stringify(msg2), msg2.content.toLowerCase(), msg2.id);
  insertMsg.run("turn-legacy-1", 2, JSON.stringify(msg3), "", msg3.id);
  insertMsg.run("turn-legacy-2", 0, JSON.stringify(msg4), msg4.content.toLowerCase(), msg4.id);

  const insertSnap = db.prepare(
    "INSERT INTO workspace_snapshots(session_id, path, tag, content, sha256, seen_lines_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  insertSnap.run("sess-legacy", "/tmp/a.ts", "AAAA", snapBytes, snapSha, "[1,2]", 105);
  insertSnap.run("sess-legacy", "/tmp/b.ts", "AAAA", snapBytes, snapSha, "[1,2]", 106);
  db.close();

  return { sysPrompt, bigToolResult, snapBytes, snapSha };
}

test("schema v23 fresh init creates cas_blobs, turn_messages_fts, and unique (session_id, session_seq) index", () => {
  assert.equal(SCHEMA_VERSION, 23);
  withTempDir("loom-v23-fresh-", (dir) => {
    const dbPath = join(dir, "host.sqlite");
    const store = new NodeHostStore(dbPath);
    try {
      assert.equal(store.queryOne("PRAGMA user_version").user_version, 23);
      const tables = new Set(
        store.queryAll("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name),
      );
      assert.ok(tables.has("cas_blobs"), "cas_blobs table must exist");
      assert.ok(tables.has("turn_messages_fts"), "turn_messages_fts table must exist");
      const cols = new Set(
        store.queryAll("PRAGMA table_info(turn_messages)").map((r) => r.name),
      );
      assert.ok(cols.has("session_id"), "turn_messages.session_id must exist");
      assert.ok(cols.has("session_seq"), "turn_messages.session_seq must exist");
      const idxs = new Set(
        store.queryAll("PRAGMA index_list(turn_messages)").map((r) => r.name),
      );
      assert.ok(idxs.has("idx_turn_messages_session_seq"), "unique session_seq index must exist");
    } finally {
      store.close();
    }
  });
});

for (const legacyVersion of [21, 22]) {
  test(`in-place migration from v${legacyVersion} to v23 preserves data, deduplicates CAS, slims result_json, and syncs FTS5`, () => {
    withTempDir(`loom-v23-mig-${legacyVersion}-`, (dir) => {
      const workspace = join(dir, "project");
      mkdirSync(workspace);
      const dbPath = join(dir, "host.sqlite");
      const fixture = createLegacyV22Fixture(dbPath, workspace, legacyVersion);

      const store = new NodeHostStore(dbPath);
      try {
        assert.equal(store.queryOne("PRAGMA user_version").user_version, 23);

        // 1. Messages preserved & hydrated
        const hist = historyMessages(store, "sess-legacy");
        assert.equal(hist.length, 4);
        assert.equal(hist[0].message.id, "legacy-u1");
        assert.equal(hist[1].message.modelSystem, fixture.sysPrompt);
        assert.equal(hist[2].message.toolResult, fixture.bigToolResult);
        assert.equal(hist[3].message.modelSystem, fixture.sysPrompt);

        // 2. CAS deduplication: 1 shared modelSystem + 1 toolResult + 1 shared snapshot = 3 blobs
        const casCount = store.queryOne("SELECT COUNT(*) AS c FROM cas_blobs").c;
        assert.equal(casCount, 3);
        const snapRows = store.queryAll("SELECT content, sha256 FROM workspace_snapshots");
        assert.equal(snapRows.length, 2);
        for (const r of snapRows) {
          assert.equal(r.sha256, fixture.snapSha);
          assert.equal(Buffer.from(r.content).length, 0);
        }

        // 3. turns.result_json no longer duplicates messages array, getTurn reconstructs it
        const rawTurnResult = JSON.parse(
          store.queryOne("SELECT result_json FROM turns WHERE id = 'turn-legacy-1'").result_json,
        );
        assert.equal("messages" in rawTurnResult, false);
        const turn1 = getTurn(store, "turn-legacy-1");
        assert.equal(turn1.messagesJson.length, 3);
        assert.equal(JSON.parse(turn1.messagesJson[1]).modelSystem, fixture.sysPrompt);
        assert.equal(JSON.parse(turn1.messagesJson[2]).toolResult, fixture.bigToolResult);

        // 4. session_id & monotonic session_seq backfilled
        const seqRows = store.queryAll(
          "SELECT message_id, session_id, session_seq FROM turn_messages WHERE session_id = 'sess-legacy' ORDER BY session_seq ASC",
        );
        assert.deepEqual(
          seqRows.map((r) => [r.message_id, r.session_seq]),
          [
            ["legacy-u1", 0],
            ["legacy-a1", 1],
            ["legacy-t1", 2],
            ["legacy-a2", 3],
          ],
        );

        // 5. FTS5 search finds legacy CJK and ASCII messages
        const cjkHit = searchSessions(store, { query: "中文检索目标" });
        assert.equal(cjkHit.hits.length, 1);
        assert.equal(cjkHit.hits[0].session.id, "sess-legacy");
      } finally {
        store.close();
      }

      // 6. Re-open is idempotent and durable across restart
      const reopened = new NodeHostStore(dbPath);
      try {
        assert.equal(reopened.queryOne("PRAGMA user_version").user_version, 23);
        const hit = searchSessions(reopened, { query: "beta" });
        assert.equal(hit.hits.length, 1);
        assert.equal(reopened.queryOne("SELECT COUNT(*) AS c FROM cas_blobs").c, 3);
      } finally {
        reopened.close();
      }
    });
  });
}

test("sessionWindow around uses idx_turn_messages_session_seq with no CO-ROUTINE or TEMP B-TREE", () => {
  withTempDir("loom-v23-around-plan-", (dir) => {
    const workspace = join(dir, "project");
    mkdirSync(workspace);
    const store = new NodeHostStore(join(dir, "host.sqlite"));
    try {
      const session = createSession(store, {
        projectRoot: workspace,
        title: "plan-check",
        idempotencyKey: "",
        isolated: false,
        configurationJson: "",
      });
      const turn = beginTurn(store, {
        sessionId: session.id,
        runtimeGeneration: 1,
        owner: "agent-runtime",
      });
      for (let i = 0; i < 60; i += 1) {
        appendMessage(
          store,
          session.id,
          {
            id: `m-${i}`,
            role: i % 2 === 0 ? "user" : "assistant",
            content: `Message content ${i}`,
            status: "complete",
          },
          turn.turnId,
        );
      }
      const win = querySessionTranscriptWindow(store, session.id, undefined, "m-30", 10);
      assert.ok(win && win.focus);
      assert.equal(win.pivot, 30);
      assert.equal(win.leftRows.length, 5);
      assert.equal(win.rightRows.length, 4);

      const plan = store
        .queryAll(
          `EXPLAIN QUERY PLAN
           SELECT session_seq, message_json
           FROM turn_messages
           WHERE session_id = ? AND message_id = ?
           ORDER BY session_seq DESC
           LIMIT 1`,
          session.id,
          "m-30",
        )
        .map((r) => String(r.detail));
      assert.ok(
        plan.every((line) => !line.includes("CO-ROUTINE") && !line.includes("TEMP B-TREE")),
        `Unexpected query plan: ${JSON.stringify(plan)}`,
      );

      const rangePlan = store
        .queryAll(
          `EXPLAIN QUERY PLAN
           SELECT message_json
           FROM turn_messages
           WHERE session_id = ? AND session_seq < ?
           ORDER BY session_seq DESC
           LIMIT ?`,
          session.id,
          30,
          5,
        )
        .map((r) => String(r.detail));
      assert.ok(
        rangePlan.some((line) => line.includes("idx_turn_messages_session_seq")),
        `Expected idx_turn_messages_session_seq in range plan: ${JSON.stringify(rangePlan)}`,
      );
      assert.ok(
        rangePlan.every((line) => !line.includes("TEMP B-TREE")),
        `Unexpected TEMP B-TREE in range plan: ${JSON.stringify(rangePlan)}`,
      );
    } finally {
      store.close();
    }
  });
});

test("CAS dedup, slim turn commit replay, FTS5 sync across insert/update/delete, and DB size reduction", () => {
  withTempDir("loom-v23-workload-", (dir) => {
    const workspace = join(dir, "project");
    mkdirSync(workspace);
    const dbPath = join(dir, "host.sqlite");
    const store = new NodeHostStore(dbPath);
    try {
      const session = createSession(store, {
        projectRoot: workspace,
        title: "dedup-check",
        idempotencyKey: "",
        isolated: false,
        configurationJson: "",
      });
      const turn = beginTurn(store, {
        sessionId: session.id,
        runtimeGeneration: 1,
        owner: "agent-runtime",
      });
      const sharedSystem = "SYSTEM_PROMPT_V23\n" + "X".repeat(8192);
      const sharedTool = "TOOL_OUTPUT_V23\n" + "Y".repeat(8192);
      const msgs = [];
      for (let i = 0; i < 20; i += 1) {
        msgs.push({
          id: `a-${i}`,
          role: "assistant",
          content: `turn ${i} unique_needle_${i}`,
          modelSystem: sharedSystem,
          status: i === 0 ? "streaming" : "complete",
        });
        msgs.push({
          id: `t-${i}`,
          role: "tool",
          toolCallId: `tc-${i}`,
          toolName: "Read",
          toolResult: sharedTool,
          status: "complete",
        });
      }

      // Insert streaming message then promote -> verify FTS5 updates
      upsertTurnMessage(store, turn.turnId, msgs[0]);
      assert.equal(searchSessions(store, { query: "unique_needle_0" }).hits.length, 1);
      msgs[0] = { ...msgs[0], content: "turn 0 promoted_needle_0", status: "complete" };
      upsertTurnMessage(store, turn.turnId, msgs[0]);
      assert.equal(searchSessions(store, { query: "unique_needle_0" }).hits.length, 0);
      assert.equal(searchSessions(store, { query: "promoted_needle_0" }).hits.length, 1);

      const committed = commitTurnResult(store, {
        turnId: turn.turnId,
        sessionId: session.id,
        runtimeGeneration: 1,
        owner: "agent-runtime",
        leaseToken: turn.leaseToken,
        status: "completed",
        messages: msgs,
      });
      assert.equal(committed.messagesJson.length, 40);
      assert.equal(JSON.parse(committed.messagesJson[0]).modelSystem, sharedSystem);

      // Idempotent replay reconstructs messages from turn_messages
      const replayed = commitTurnResult(store, {
        turnId: turn.turnId,
        sessionId: session.id,
        runtimeGeneration: 1,
        owner: "agent-runtime",
        leaseToken: turn.leaseToken,
        status: "completed",
        messages: msgs,
      });
      assert.equal(replayed.messagesJson.length, 40);
      assert.equal(JSON.parse(replayed.messagesJson[1]).toolResult, sharedTool);

      // Slim result_json on disk
      const storedResult = JSON.parse(
        store.queryOne("SELECT result_json FROM turns WHERE id = ?", turn.turnId).result_json,
      );
      assert.equal("messages" in storedResult, false);

      // Only 2 CAS blobs for 20 repeated system prompts + 20 repeated tool outputs
      assert.equal(store.queryOne("SELECT COUNT(*) AS c FROM cas_blobs").c, 2);

      // Delete message removes it from FTS5
      deleteHistoryMessage(store, { sessionId: session.id, messageId: "a-0" }, false);
      assert.equal(searchSessions(store, { query: "promoted_needle_0" }).hits.length, 0);

      // Measure actual incremental DB size over empty schema baseline
      const emptyDbPath = join(dir, "empty.sqlite");
      const emptyStore = new NodeHostStore(emptyDbPath);
      emptyStore.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      emptyStore.close();
      const emptyBytes = statSync(emptyDbPath).size;

      // Raw inline payload would be ~640 KB (40 * 8KB messages + 40 * 8KB duplicated in result_json)
      store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      const dbBytes = statSync(dbPath).size;
      const growthBytes = dbBytes - emptyBytes;
      const msgJsonBytes = store.queryOne("SELECT SUM(length(message_json)) AS b FROM turn_messages").b;
      const resJsonBytes = store.queryOne("SELECT SUM(length(result_json)) AS b FROM turns").b;
      assert.ok(growthBytes < 64 * 1024, `Expected deduplicated DB growth < 64KB, got ${growthBytes} (total ${dbBytes}, empty ${emptyBytes})`);
      assert.ok(msgJsonBytes < 16 * 1024, `Expected compact message_json < 16KB, got ${msgJsonBytes}`);
      assert.ok(resJsonBytes < 1024, `Expected slim result_json < 1KB, got ${resJsonBytes}`);
    } finally {
      store.close();
    }
  });
});

test("mid-migration failure rolls back cleanly without corrupting user_version", () => {
  withTempDir("loom-v23-rollback-", (dir) => {
    const workspace = join(dir, "project");
    mkdirSync(workspace);
    const dbPath = join(dir, "host.sqlite");
    createLegacyV22Fixture(dbPath, workspace, 22);

    // Force a failure during migration by placing a conflicting trigger on turns
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TRIGGER fail_v23_mig BEFORE UPDATE ON turns
      BEGIN
        SELECT RAISE(ABORT, 'simulated mid-migration failure');
      END;
    `);
    raw.close();

    assert.throws(() => new NodeHostStore(dbPath), /simulated mid-migration failure/);

    const check = new DatabaseSync(dbPath);
    assert.equal(check.prepare("PRAGMA user_version").get().user_version, 22);
    check.exec("DROP TRIGGER fail_v23_mig");
    check.close();

    // Recovery reopen succeeds cleanly
    const recovered = new NodeHostStore(dbPath);
    try {
      assert.equal(recovered.queryOne("PRAGMA user_version").user_version, 23);
      assert.equal(historyMessages(recovered, "sess-legacy").length, 4);
    } finally {
      recovered.close();
    }
  });
});

test("hydrateMessageCas and readSnapshotBytes throw explicitly when referenced CAS blob is missing", () => {
  withTempDir("loom-v23-cas-missing-", (dir) => {
    const dbPath = join(dir, "host.sqlite");
    const store = new NodeHostStore(dbPath);
    try {
      const missingHash = "0".repeat(64);
      assert.throws(
        () =>
          hydrateMessageCas(store, {
            role: "tool",
            toolResult: {
              __loomCasRef: missingHash,
              kind: "tool_result",
              size: 2048,
              encoding: "string",
            },
          }),
        /Missing CAS blob/,
      );
      assert.throws(
        () =>
          readSnapshotBytes(store, {
            content: Buffer.alloc(0),
            sha256: missingHash,
          }),
        /Missing CAS blob/,
      );
    } finally {
      store.close();
    }
  });
});

test("querySessionTranscriptWindow around handles gaps in session_seq after deletions", () => {
  withTempDir("loom-v23-around-gaps-", (dir) => {
    const workspace = join(dir, "project");
    mkdirSync(workspace);
    const dbPath = join(dir, "host.sqlite");
    const store = new NodeHostStore(dbPath);
    try {
      const sess = createSession(store, {
        projectRoot: workspace,
        title: "gaps",
        idempotencyKey: "s-gaps",
      });
      const turn = beginTurn(store, {
        sessionId: sess.id,
        runtimeGeneration: 1,
        owner: "agent-runtime",
      });
      for (let i = 0; i < 6; i += 1) {
        appendMessage(
          store,
          sess.id,
          { id: `m-${i}`, role: "user", content: `msg-${i}`, status: "complete" },
          turn.turnId,
        );
      }
      // Delete rows 1 and 2 to introduce a gap in session_seq (remaining: 0, 3, 4, 5).
      deleteHistoryMessage(store, { sessionId: sess.id, messageId: "m-1" });
      deleteHistoryMessage(store, { sessionId: sess.id, messageId: "m-2" });

      const win = querySessionTranscriptWindow(store, sess.id, undefined, "m-4", 3);
      assert.ok(win);
      assert.equal(win.count, 4);
      assert.equal(win.pivot, 2, "dense 0-based position of m-4 among [m-0, m-3, m-4, m-5]");
      assert.equal(win.leftRows.length, 1);
      assert.equal(win.rightRows.length, 1);
      assert.equal(JSON.parse(win.leftRows[0].message_json).id, "m-3");
      assert.equal(JSON.parse(win.focus.id ? JSON.stringify(win.focus) : "{}").id, "m-4");
      assert.equal(JSON.parse(win.rightRows[0].message_json).id, "m-5");
    } finally {
      store.close();
    }
  });
});
