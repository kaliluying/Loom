import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import {
  AlreadyExistsError,
  FailedPreconditionError,
  InvalidArgumentError,
  NodeHostStore,
  NotFoundError,
  archiveSession,
  createSession,
  deleteSession,
  moveSessionProject,
  restoreSession,
  searchSessions,
  startNodeHostServer,
} from "../dist/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PROTO_PATH = resolve(REPO_ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");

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
    const deadline = new Date(Date.now() + 8_000);
    client[method](request, metadata ?? new grpc.Metadata(), { deadline }, (error, response) => {
      if (error) rejectCall(error);
      else resolveCall(response);
    });
  });
}

async function expectGrpcCode(promise, expectedCode) {
  let caught = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `expected gRPC error with code ${expectedCode}, but call succeeded`);
  assert.equal(caught.code, expectedCode, `expected gRPC code ${expectedCode}, got ${caught.code}: ${caught.details}`);
  return caught;
}

function seedTranscriptRows(dbPath, sessionId, turnId, createdAtMs, messages, { omitSearchText = false } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;");
  try {
    db.prepare(
      `INSERT INTO turns(
         id, session_id, runtime_generation, owner, lease_token,
         lease_expires_at_ms, status, created_at_ms, updated_at_ms
       ) VALUES (?, ?, 1, 'agent-runtime', ?, 9999999999999, 'completed', ?, ?)`,
    ).run(turnId, sessionId, `lease_${turnId}`, createdAtMs, createdAtMs + 50);

    const insertMsg = db.prepare(
      "INSERT INTO turn_messages(turn_id, sequence, message_json, search_text, message_id) VALUES (?, ?, ?, ?, ?)",
    );
    messages.forEach((msg, idx) => {
      const jsonText = JSON.stringify(msg);
      let searchText = null;
      if (!omitSearchText) {
        if (typeof msg.content === "string") {
          searchText = msg.content.toLowerCase();
        } else if (Array.isArray(msg.content)) {
          searchText = msg.content
            .filter((part) => part && typeof part === "object" && "text" in part)
            .map((part) => String(part.text ?? ""))
            .join(" ")
            .toLowerCase();
        } else {
          searchText = "";
        }
      }
      insertMsg.run(turnId, idx, jsonText, searchText, typeof msg.id === "string" ? msg.id : null);
    });
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  } finally {
    db.close();
  }
}

function normalizeSnapshotForParity(snapshot, rootMap) {
  const rewriteRoot = (val) => {
    let out = val;
    for (const [from, to] of Object.entries(rootMap)) {
      if (from) out = out.replaceAll(from, to);
    }
    return out;
  };
  return {
    hasMore: snapshot.hasMore,
    requiresFullRefresh: snapshot.requiresFullRefresh,
    session: {
      projectRoot: rewriteRoot(snapshot.session.projectRoot),
      title: snapshot.session.title,
      status: snapshot.session.status,
      deletedAtMs: snapshot.session.deletedAtMs,
      mode: snapshot.session.mode,
      permissionMode: snapshot.session.permissionMode,
      scheduledRun: snapshot.session.scheduledRun,
      activeTurnId: snapshot.session.activeTurnId,
      activeTurnStatus: snapshot.session.activeTurnStatus,
    },
    events: snapshot.events.map((evt) => {
      const payload = JSON.parse(evt.payloadJson);
      if (typeof payload.sessionId === "string") payload.sessionId = "<sid>";
      if (typeof payload.projectRoot === "string") payload.projectRoot = rewriteRoot(payload.projectRoot);
      if (typeof payload.oldProjectRoot === "string") payload.oldProjectRoot = rewriteRoot(payload.oldProjectRoot);
      if (typeof payload.newProjectRoot === "string") payload.newProjectRoot = rewriteRoot(payload.newProjectRoot);
      return {
        type: evt.type,
        terminal: evt.terminal,
        payload,
      };
    }),
  };
}

test("Create, list, rename, search, and move Sessions across fixture projects and survive restart", async () => {
  const dir = makeTempDir("nh-lc-org-");
  const projAlpha = join(dir, "alpha-workspace");
  const projBeta = join(dir, "beta-workspace");
  const projBetaAlias = join(dir, "beta-alias");
  mkdirSync(projAlpha, { mode: 0o700 });
  mkdirSync(projBeta, { mode: 0o700 });
  symlinkSync(projBeta, projBetaAlias);
  const notADirFile = join(dir, "plain-file.txt");
  writeFileSync(notADirFile, "file", "utf8");

  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");
  const token = randomBytes(32).toString("hex");

  let host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
  let client = createRawHostClient(socketPath);
  let meta = authMeta(token);

  let sAlpha;
  let sBeta;
  let sMovable;
  let sArchived;
  try {
    sAlpha = await callRpc(client, "CreateSession", { projectRoot: projAlpha, title: "Alpha Initial" }, meta);
    await new Promise((r) => setTimeout(r, 5));
    sBeta = await callRpc(client, "CreateSession", { projectRoot: projBeta, title: "Beta Billing" }, meta);
    await new Promise((r) => setTimeout(r, 5));
    sMovable = await callRpc(client, "CreateSession", { projectRoot: projAlpha, title: "Movable Worker" }, meta);
    await new Promise((r) => setTimeout(r, 5));
    sArchived = await callRpc(client, "CreateSession", { projectRoot: projAlpha, title: "Archived Needle Title" }, meta);

    // Rename validation + idempotency + conflict
    await expectGrpcCode(
      callRpc(client, "RenameSession", { sessionId: sAlpha.id, title: "   " }, meta),
      grpc.status.INVALID_ARGUMENT,
    );
    await expectGrpcCode(
      callRpc(client, "RenameSession", { sessionId: sAlpha.id, title: "x".repeat(257) }, meta),
      grpc.status.INVALID_ARGUMENT,
    );
    const renamedAlpha = await callRpc(
      client,
      "RenameSession",
      { sessionId: sAlpha.id, title: "Alpha Gateway", idempotencyKey: "k-ren-1" },
      meta,
    );
    assert.equal(renamedAlpha.title, "Alpha Gateway");
    const replayRename = await callRpc(
      client,
      "RenameSession",
      { sessionId: sAlpha.id, title: "Alpha Gateway", idempotencyKey: "k-ren-1" },
      meta,
    );
    assert.equal(replayRename.updatedAtMs, renamedAlpha.updatedAtMs);
    await expectGrpcCode(
      callRpc(
        client,
        "RenameSession",
        { sessionId: sAlpha.id, title: "Conflict", idempotencyKey: "k-ren-1" },
        meta,
      ),
      grpc.status.ALREADY_EXISTS,
    );

    // Seed rich transcripts across string, array, fallback NULL search_text, and >2 matches
    const longPrefix = "prefix ".repeat(15);
    const longSuffix = " suffix".repeat(30);
    seedTranscriptRows(dbPath, sAlpha.id, "turn_a1", 1_700_000_001_000, [
      { id: "m_a1", role: "user", content: `${longPrefix}The NEEDLE Phrase${longSuffix}`, createdAt: "2026-01-02T03:04:05+00:00" },
      { id: "m_a2", role: "assistant", content: [{ type: "text", text: "Second needle" }, { type: "tool_use", name: "read" }, { type: "text", text: "with array parts" }] },
      { id: "m_a3", role: "assistant", content: "Third needle should count in messageCount but not exceed 2 snippets" },
    ]);
    seedTranscriptRows(
      dbPath,
      sBeta.id,
      "turn_b1",
      1_700_000_002_000,
      [
        { id: "m_b1", role: "user", content: "Fallback needle without search_text index" },
        { id: "m_b2", role: "assistant", content: "Plain reply" },
      ],
      { omitSearchText: true },
    );

    // Seed a capability grant + project group row to verify move revokes grant and preserves project groups
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    db.prepare(
      "INSERT INTO capability_grants(id, session_id, project_root, capability, capability_class, revoked, created_at_ms) VALUES ('grant_mov', ?, ?, 'read', 'workspace.read', 0, 1000)",
    ).run(sMovable.id, realpathSync(projAlpha));
    db.prepare(
      "INSERT INTO project_groups(id, name, primary_path, created_at_ms, updated_at_ms, last_opened_at_ms) VALUES ('grp_alpha', 'alpha-workspace', ?, 100, 100, 100)",
    ).run(realpathSync(projAlpha));
    db.close();

    // Archive one session after a brief pause so updated_at_ms ordering is strictly sArchived > sAlpha > sBeta
    await new Promise((r) => setTimeout(r, 5));
    await callRpc(client, "ArchiveSession", { sessionId: sArchived.id }, meta);

    // Empty & >500-char SearchSessions queries
    const emptySearch = await callRpc(client, "SearchSessions", { query: "   " }, meta);
    assert.deepEqual(emptySearch, { hits: [], nextOffset: 0, hasMore: false });
    await expectGrpcCode(
      callRpc(client, "SearchSessions", { query: "q".repeat(501) }, meta),
      grpc.status.INVALID_ARGUMENT,
    );

    // Search string + array + NULL fallback + snippet window + case-insensitivity + pagination
    const page1 = await callRpc(
      client,
      "SearchSessions",
      { query: "needle", offset: 0, limit: 1, includeArchived: false },
      meta,
    );
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextOffset, 1);
    assert.equal(page1.hits.length, 1);
    assert.equal(page1.hits[0].session.id, sAlpha.id);
    assert.equal(page1.hits[0].projectName, "alpha-workspace");
    assert.equal(page1.hits[0].metadataMatch, false);
    assert.equal(page1.hits[0].messageCount, 3);
    assert.equal(page1.hits[0].matches.length, 2);
    assert.ok(page1.hits[0].matches[0].snippet.startsWith("…"));
    assert.ok(page1.hits[0].matches[0].snippet.endsWith("…"));
    assert.ok(page1.hits[0].matches[0].snippet.includes("The NEEDLE Phrase"));
    assert.equal(page1.hits[0].matches[0].createdAt, "2026-01-02T03:04:05+00:00");
    assert.ok(page1.hits[0].matches[1].snippet.includes("Second needle with array parts"));

    const page2 = await callRpc(
      client,
      "SearchSessions",
      { query: "needle", offset: 1, limit: 1, includeArchived: false },
      meta,
    );
    assert.equal(page2.hasMore, false);
    assert.equal(page2.nextOffset, 0);
    assert.equal(page2.hits.length, 1);
    assert.equal(page2.hits[0].session.id, sBeta.id);
    assert.equal(page2.hits[0].projectName, "beta-workspace");
    assert.equal(page2.hits[0].metadataMatch, false);
    assert.equal(page2.hits[0].messageCount, 1);
    assert.equal(page2.hits[0].matches[0].messageId, "m_b1");
    assert.ok(Date.parse(page2.hits[0].matches[0].createdAt) > 0);

    // includeArchived: true surfaces archived title match
    const withArchived = await callRpc(
      client,
      "SearchSessions",
      { query: "needle", offset: 0, limit: 10, includeArchived: true },
      meta,
    );
    assert.deepEqual(
      withArchived.hits.map((h) => h.session.id),
      [sArchived.id, sAlpha.id, sBeta.id],
    );
    assert.equal(withArchived.hits[0].metadataMatch, true);

    // Search metadata by projectName (basename)
    const byProjectName = await callRpc(
      client,
      "SearchSessions",
      { query: "beta-workspace", includeArchived: true },
      meta,
    );
    assert.equal(byProjectName.hits.length, 1);
    assert.equal(byProjectName.hits[0].session.id, sBeta.id);
    assert.equal(byProjectName.hits[0].metadataMatch, true);

    // Fallback query that matches JSON key ("role") but not content when search_text is NULL
    const jsonKeyFallback = await callRpc(
      client,
      "SearchSessions",
      { query: "role", includeArchived: false },
      meta,
    );
    assert.equal(jsonKeyFallback.hits.length, 1);
    assert.equal(jsonKeyFallback.hits[0].session.id, sBeta.id);
    assert.equal(jsonKeyFallback.hits[0].messageCount, 2);
    assert.deepEqual(jsonKeyFallback.hits[0].matches, []);

    // MoveSessionProject validation + active turn rejection + symlink idempotency + grant revocation
    await expectGrpcCode(
      callRpc(client, "MoveSessionProject", { sessionId: sMovable.id, projectRoot: join(dir, "missing") }, meta),
      grpc.status.INVALID_ARGUMENT,
    );
    await expectGrpcCode(
      callRpc(client, "MoveSessionProject", { sessionId: sMovable.id, projectRoot: notADirFile }, meta),
      grpc.status.INVALID_ARGUMENT,
    );

    const activeDb = new DatabaseSync(dbPath);
    activeDb.exec("PRAGMA busy_timeout = 5000;");
    activeDb.prepare(
      "INSERT INTO turns(id, session_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms) VALUES ('turn_mov_run', ?, 1, 'agent-runtime', 'lease_mov_run', 9999999999999, 'running', 1000, 1000)",
    ).run(sMovable.id);
    activeDb.close();

    await expectGrpcCode(
      callRpc(client, "MoveSessionProject", { sessionId: sMovable.id, projectRoot: projBeta }, meta),
      grpc.status.FAILED_PRECONDITION,
    );

    const finishDb = new DatabaseSync(dbPath);
    finishDb.exec("PRAGMA busy_timeout = 5000;");
    finishDb.prepare("UPDATE turns SET status = 'completed' WHERE id = 'turn_mov_run'").run();
    finishDb.close();

    const moved = await callRpc(
      client,
      "MoveSessionProject",
      { sessionId: sMovable.id, projectRoot: projBetaAlias, idempotencyKey: "k-move-1" },
      meta,
    );
    assert.equal(moved.projectRoot, realpathSync(projBeta));
    const replayMove = await callRpc(
      client,
      "MoveSessionProject",
      { sessionId: sMovable.id, projectRoot: projBeta, idempotencyKey: "k-move-1" },
      meta,
    );
    assert.equal(replayMove.updatedAtMs, moved.updatedAtMs);
    await expectGrpcCode(
      callRpc(
        client,
        "MoveSessionProject",
        { sessionId: sMovable.id, projectRoot: projAlpha, idempotencyKey: "k-move-1" },
        meta,
      ),
      grpc.status.ALREADY_EXISTS,
    );

    // Check capability grant revoked & project_groups untouched
    const verifyDb = new DatabaseSync(dbPath);
    assert.equal(
      verifyDb.prepare("SELECT revoked FROM capability_grants WHERE id = 'grant_mov'").get().revoked,
      1,
    );
    assert.equal(
      verifyDb.prepare("SELECT primary_path FROM project_groups WHERE id = 'grp_alpha'").get().primary_path,
      realpathSync(projAlpha),
    );
    verifyDb.close();

    // Restart Node Host and verify titles, updated_at_ms ordering, project scope, and search survive
    client.close();
    await host.stop();

    const token2 = randomBytes(32).toString("hex");
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token2, protoPath: PROTO_PATH });
    client = createRawHostClient(socketPath);
    meta = authMeta(token2);

    const alphaList = await callRpc(
      client,
      "ListSessions",
      { projectRoot: projAlpha, includeArchived: true },
      meta,
    );
    assert.deepEqual(
      alphaList.sessions.map((s) => s.id),
      [sArchived.id, sAlpha.id],
    );
    assert.equal(alphaList.sessions[1].title, "Alpha Gateway");

    const betaList = await callRpc(
      client,
      "ListSessions",
      { projectRoot: projBeta, includeArchived: false },
      meta,
    );
    assert.deepEqual(
      betaList.sessions.map((s) => s.id),
      [sMovable.id, sBeta.id],
    );
    assert.ok(betaList.sessions[0].updatedAtMs >= betaList.sessions[1].updatedAtMs);

    const movedSnap = await callRpc(
      client,
      "GetSnapshot",
      { sessionId: sMovable.id, lastSeenRevision: 0, snapshotRevision: 0 },
      meta,
    );
    assert.equal(movedSnap.session.projectRoot, realpathSync(projBeta));
    assert.equal(movedSnap.events.at(-1).type, "session.moved");
    assert.deepEqual(JSON.parse(movedSnap.events.at(-1).payloadJson), {
      newProjectRoot: realpathSync(projBeta),
      oldProjectRoot: realpathSync(projAlpha),
      sessionId: sMovable.id,
    });

    // Domain helper projectRoot-scoped search check
    const store = new NodeHostStore(dbPath);
    try {
      const scoped = searchSessions(store, {
        query: "needle",
        includeArchived: false,
        projectRoot: projAlpha,
      });
      assert.deepEqual(scoped.hits.map((h) => h.session.id), [sAlpha.id]);
    } finally {
      store.close();
    }
  } finally {
    client.close();
    await host.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Archive, restore, trash, and permanent delete preserve unrelated Sessions, transcripts, and artifacts", async () => {
  const dir = makeTempDir("nh-lc-del-");
  const project = join(dir, "repo");
  mkdirSync(project, { mode: 0o700 });
  const dbPath = join(dir, "host.sqlite");
  const primaryArtDir = `${dbPath}.artifacts`;
  const legacyArtDir = join(dir, "artifacts");
  mkdirSync(legacyArtDir, { mode: 0o700 });

  const store = new NodeHostStore(dbPath);
  try {
    const keeper = createSession(store, {
      projectRoot: project,
      title: "Keeper Session",
      idempotencyKey: "",
      isolated: false,
      configurationJson: "",
    });
    const disposable = createSession(store, {
      projectRoot: project,
      title: "Disposable Session",
      idempotencyKey: "",
      isolated: false,
      configurationJson: "",
    });

    // Archive and restore flow
    const archived = archiveSession(store, { sessionId: disposable.id, idempotencyKey: "k-arch" });
    assert.equal(archived.status, "archived");
    assert.equal(archiveSession(store, { sessionId: disposable.id, idempotencyKey: "k-arch" }).status, "archived");
    assert.throws(
      () => restoreSession(store, { sessionId: disposable.id, idempotencyKey: "k-arch" }),
      AlreadyExistsError,
    );

    const restored = restoreSession(store, { sessionId: disposable.id, idempotencyKey: "k-rest" });
    assert.equal(restored.status, "active");

    // Seed full relational footprint for both keeper and disposable
    const keeperArtId = `artifact_${"1".repeat(32)}`;
    const dispPrimaryArtId = `artifact_${"2".repeat(32)}`;
    const dispLegacyArtId = `artifact_${"3".repeat(32)}`;
    const keeperArtPath = join(primaryArtDir, keeperArtId);
    const dispPrimaryArtPath = join(primaryArtDir, dispPrimaryArtId);
    const dispLegacyArtPath = join(legacyArtDir, dispLegacyArtId);
    writeFileSync(keeperArtPath, "keeper-artifact", { mode: 0o400 });
    writeFileSync(dispPrimaryArtPath, "disp-primary", { mode: 0o400 });
    writeFileSync(dispLegacyArtPath, "disp-legacy", { mode: 0o400 });

    store.db.exec(`
      INSERT INTO project_groups(id, name, primary_path, created_at_ms, updated_at_ms, last_opened_at_ms)
      VALUES ('grp_repo', 'repo', '${realpathSync(project).replaceAll("'", "''")}', 100, 100, 100);

      INSERT INTO turns(id, session_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms)
      VALUES
        ('turn_keep', '${keeper.id}', 1, 'agent-runtime', 'l_keep', 9999999999999, 'completed', 100, 110),
        ('turn_disp_done', '${disposable.id}', 1, 'agent-runtime', 'l_d1', 9999999999999, 'completed', 200, 210),
        ('turn_disp_queued', '${disposable.id}', 1, 'agent-runtime', 'l_d2', 9999999999999, 'queued', 220, 220);

      INSERT INTO tasks(id, session_id, turn_id, parent_tool_call_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status)
      VALUES
        ('task_keep', '${keeper.id}', 'turn_keep', 'tc_k', 1, 'agent-runtime', 'lt_k', 9999999999999, 'completed'),
        ('task_disp', '${disposable.id}', 'turn_disp_done', 'tc_d', 1, 'agent-runtime', 'lt_d', 9999999999999, 'completed');

      INSERT INTO turn_messages(turn_id, sequence, message_json, search_text, message_id)
      VALUES
        ('turn_keep', 0, '{"id":"mk1","role":"user","content":"keep me"}', 'keep me', 'mk1'),
        ('turn_disp_done', 0, '{"id":"md1","role":"user","content":"purge me"}', 'purge me', 'md1');

      INSERT INTO turn_usage(turn_id, usage_json)
      VALUES ('turn_keep', '{"total":1}'), ('turn_disp_done', '{"total":2}');

      INSERT INTO turn_notifications(turn_id, notification_json)
      VALUES ('turn_keep', '{"status":"completed"}'), ('turn_disp_done', '{"status":"completed"}');

      INSERT INTO session_compactions(id, session_id, summary, through_message_id, tokens_before, created_at_ms, sequence)
      VALUES ('cmp_disp', '${disposable.id}', 'sum', 'md1', 10, 200, 0);

      INSERT INTO capability_grants(id, session_id, project_root, capability, capability_class, revoked, created_at_ms)
      VALUES
        ('gr_keep', '${keeper.id}', '${realpathSync(project).replaceAll("'", "''")}', 'read', 'workspace.read', 0, 100),
        ('gr_disp', '${disposable.id}', '${realpathSync(project).replaceAll("'", "''")}', 'read', 'workspace.read', 0, 200);

      INSERT INTO turn_queue(id, session_id, principal, input_hash, content, permission_mode, position, created_at)
      VALUES
        ('q_keep', '${keeper.id}', 'electron-main', 'h1', 'queued keeper', 'ask', 0, 100),
        ('q_disp', '${disposable.id}', 'electron-main', 'h2', 'queued disp', 'ask', 0, 200);

      INSERT INTO workspace_snapshots(session_id, path, tag, content, sha256, created_at_ms)
      VALUES ('${disposable.id}', 'a.txt', 'READ', X'61', 'sha', 200);

      INSERT INTO message_revisions(id, session_id, root_user_id, revision_index, is_active, messages_json, message_count, created_at)
      VALUES ('rev_disp', '${disposable.id}', 'md1', 1, 1, '[]', 0, 200);

      INSERT INTO todo_snapshots(session_id, revision, updated_at, todos_json)
      VALUES ('${disposable.id}', 1, 200, '[]');

      INSERT INTO plan_approvals(request_id, session_id, turn_id, tool_call_id, plan_json, status, created_at, updated_at)
      VALUES ('plan_disp', '${disposable.id}', 'turn_disp_done', 'tc_plan', '{}', 'approved', 200, 200);

      INSERT INTO session_collaboration_links(session_id, created_by_session_id, plugin_id, created_at)
      VALUES ('${disposable.id}', '${keeper.id}', 'plug', 200);

      INSERT INTO session_collaboration_messages(
        id, plugin_id, source_session_id, source_title, target_session_id, target_title,
        kind, content, status, turn_id, idempotency_key, remaining_hops, permission_ceiling,
        created_at, updated_at
      ) VALUES (
        'cm_disp', 'plug', '${keeper.id}', 'Keeper', '${disposable.id}', 'Disposable',
        'task', 'hello', 'completed', 'turn_disp_done', 'cm_k', 5, 'ask', 200, 200
      );

      INSERT INTO kv(ns, key, value_json, updated_at)
      VALUES
        ('session_inflight', '${keeper.id}', '{"keep":true}', 100),
        ('session_inflight', '${disposable.id}', '{"drop":true}', 200);

      INSERT INTO artifacts(id, session_id, principal, tool_call_id, size, sha256, media_type)
      VALUES
        ('${keeperArtId}', '${keeper.id}', 'electron-main', 'tc_k', 15, '00', 'text/plain'),
        ('${dispPrimaryArtId}', '${disposable.id}', 'electron-main', 'tc_d1', 12, '01', 'text/plain'),
        ('${dispLegacyArtId}', '${disposable.id}', 'electron-main', 'tc_d2', 11, '02', 'text/plain');
    `);

    // Invalid deletion mode
    await assert.rejects(
      deleteSession(store, { sessionId: disposable.id, mode: "invalid" }),
      InvalidArgumentError,
    );

    // Soft delete (trash) cancels queued turn, revokes grants, clears session_inflight, keeps transcript for restore
    const trashed = await deleteSession(store, { sessionId: disposable.id, mode: "trash" });
    assert.deepEqual(trashed, { ok: true, sessionId: disposable.id, mode: "trash" });
    assert.equal(
      store.queryOne("SELECT status FROM turns WHERE id = 'turn_disp_queued'").status,
      "cancelled",
    );
    assert.equal(
      store.queryOne("SELECT revoked FROM capability_grants WHERE id = 'gr_disp'").revoked,
      1,
    );
    assert.equal(
      store.queryOne("SELECT COUNT(*) AS c FROM kv WHERE ns = 'session_inflight' AND key = ?", disposable.id).c,
      0,
    );
    assert.throws(() => archiveSession(store, { sessionId: disposable.id }), NotFoundError);
    assert.throws(
      () => moveSessionProject(store, { sessionId: disposable.id, projectRoot: project }),
      NotFoundError,
    );

    // Restore from trash
    const restoredFromTrash = restoreSession(store, { sessionId: disposable.id });
    assert.equal(restoredFromTrash.status, "active");
    assert.equal(restoredFromTrash.deletedAtMs, 0);

    // Active turn (running AND cancellation_requested) blocks trash and permanent delete
    for (const activeStatus of ["running", "cancellation_requested"]) {
      store.db
        .prepare("UPDATE turns SET status = ? WHERE id = 'turn_disp_done'")
        .run(activeStatus);
      await assert.rejects(
        deleteSession(store, { sessionId: disposable.id, mode: "trash" }),
        FailedPreconditionError,
      );
      await assert.rejects(
        deleteSession(store, { sessionId: disposable.id, mode: "permanent" }),
        FailedPreconditionError,
      );
    }
    store.db.prepare("UPDATE turns SET status = 'completed' WHERE id = 'turn_disp_done'").run();

    // If permanent delete rolls back mid-transaction, artifact files must NOT be unlinked
    const originalAppend = store.appendEvent.bind(store);
    store.appendEvent = () => {
      throw new Error("simulated event failure");
    };
    await assert.rejects(
      deleteSession(store, { sessionId: disposable.id, mode: "permanent" }),
      /simulated event failure/,
    );
    store.appendEvent = originalAppend;
    assert.equal(existsSync(dispPrimaryArtPath), true);
    assert.equal(existsSync(dispLegacyArtPath), true);
    assert.equal(
      store.queryOne("SELECT COUNT(*) AS c FROM artifacts WHERE session_id = ?", disposable.id).c,
      2,
    );

    // Permanent delete removes disposable + artifacts + dependents, leaving keeper + project group intact
    const purged = await deleteSession(store, {
      sessionId: disposable.id,
      mode: "permanent",
      idempotencyKey: "k-purge",
    });
    assert.deepEqual(purged, { ok: true, sessionId: disposable.id, mode: "permanent" });
    assert.deepEqual(
      await deleteSession(store, {
        sessionId: disposable.id,
        mode: "permanent",
        idempotencyKey: "k-purge",
      }),
      purged,
    );
    await assert.rejects(
      deleteSession(store, { sessionId: disposable.id, mode: "trash", idempotencyKey: "k-purge" }),
      AlreadyExistsError,
    );

    assert.equal(existsSync(dispPrimaryArtPath), false);
    assert.equal(existsSync(dispLegacyArtPath), false);
    assert.throws(() => restoreSession(store, { sessionId: disposable.id }), NotFoundError);

    for (const [table, col] of [
      ["sessions", "id"],
      ["tasks", "session_id"],
      ["turns", "session_id"],
      ["capability_grants", "session_id"],
      ["turn_queue", "session_id"],
      ["session_compactions", "session_id"],
      ["workspace_snapshots", "session_id"],
      ["message_revisions", "session_id"],
      ["todo_snapshots", "session_id"],
      ["plan_approvals", "session_id"],
      ["session_collaboration_links", "session_id"],
      ["session_collaboration_messages", "target_session_id"],
      ["artifacts", "session_id"],
    ]) {
      assert.equal(
        store.queryOne(`SELECT COUNT(*) AS c FROM ${table} WHERE ${col} = ?`, disposable.id).c,
        0,
        `${table} should have 0 rows for purged session`,
      );
    }

    // Keeper session, transcript, artifact, grant, queue, and project group survive intact
    assert.equal(existsSync(keeperArtPath), true);
    assert.equal(readFileSync(keeperArtPath, "utf8"), "keeper-artifact");
    assert.equal(store.queryOne("SELECT COUNT(*) AS c FROM sessions WHERE id = ?", keeper.id).c, 1);
    assert.equal(store.queryOne("SELECT COUNT(*) AS c FROM turn_messages WHERE turn_id = 'turn_keep'").c, 1);
    assert.equal(store.queryOne("SELECT COUNT(*) AS c FROM turn_queue WHERE session_id = ?", keeper.id).c, 1);
    assert.equal(store.queryOne("SELECT COUNT(*) AS c FROM capability_grants WHERE session_id = ?", keeper.id).c, 1);
    assert.equal(store.queryOne("SELECT COUNT(*) AS c FROM project_groups WHERE id = 'grp_repo'").c, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});



test("Session lifecycle post-review edge cases: detach blocks on move/trash, unblocks on purge, search boundaries, and symlinked legacyDir", async () => {
  const dir = makeTempDir("nh-session-postreview-");
  const hosts = [];

  try {
    const dirA = join(dir, "proj-a");
    const dirB = join(dir, "proj-b");
    const extTarget = join(dir, "external-legacy-target");
    mkdirSync(dirA, { mode: 0o700 });
    mkdirSync(dirB, { mode: 0o700 });
    mkdirSync(extTarget, { mode: 0o700 });
    writeFileSync(join(extTarget, "keep.txt"), "do-not-delete", "utf8");

    const hostsToRun = [{ kind: "node" }];

    const results = {};
    for (const { kind } of hostsToRun) {
      const subDir = join(dir, kind);
      mkdirSync(subDir, { mode: 0o700 });
      const socketPath = join(subDir, "host.sock");
      const dbPath = join(subDir, "host.sqlite");
      const token = randomBytes(32).toString("hex");
      const handle = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
      const client = createRawHostClient(socketPath);
      hosts.push({ handle, client });
      const meta = authMeta(token);
      const rpc = (m, r) => callRpc(client, m, r, meta);

      const grp = (
        await rpc("CreateProjectGroup", { name: "Detach behavior", folders: [dirA, dirB] })
      ).group;
      const sess = await rpc("CreateSession", { projectRoot: dirA, title: "MoveAndTrash" });
      await rpc("MoveSessionProject", { sessionId: sess.id, projectRoot: dirB });

      // Detaching old root dirA succeeds once dirB is primary; detaching moved root dirB is blocked
      await rpc("UpdateProjectGroup", {
        groupId: grp.id,
        name: "Detach Parity",
        folders: [dirB],
        primary: dirB,
      });
      await rpc("UpdateProjectGroup", {
        groupId: grp.id,
        name: "Detach Parity",
        folders: [dirA, dirB],
        primary: dirA,
      });
      await expectGrpcCode(
        rpc("UpdateProjectGroup", {
          groupId: grp.id,
          name: "Detach Parity",
          folders: [dirA],
          primary: dirA,
        }),
        grpc.status.FAILED_PRECONDITION,
      );

      // Soft-delete leaves detach blocked and makes GetSession return NOT_FOUND
      await rpc("DeleteSession", { sessionId: sess.id, mode: "trash" });
      await expectGrpcCode(rpc("GetSession", { sessionId: sess.id }), grpc.status.NOT_FOUND);
      await expectGrpcCode(
        rpc("UpdateProjectGroup", {
          groupId: grp.id,
          name: "Detach Parity",
          folders: [dirA],
          primary: dirA,
        }),
        grpc.status.FAILED_PRECONDITION,
      );

      if (kind === "node") {
        // Seed symlinked legacyDir and an artifact row pointing to a file inside the symlink target
        const legacyDir = join(subDir, "artifacts");
        writeFileSync(join(extTarget, "art_legacy_sym"), "do-not-delete", "utf8");
        symlinkSync(extTarget, legacyDir);
        const artSeedDb = new DatabaseSync(dbPath);
        artSeedDb.exec("PRAGMA busy_timeout = 5000;");
        artSeedDb
          .prepare(
            "INSERT INTO artifacts(id, session_id, principal, tool_call_id, size, sha256, media_type) VALUES ('art_legacy_sym', ?, 'agent-runtime', 'tc_sym', 13, 'abc', 'text/plain')",
          )
          .run(sess.id);
        artSeedDb.close();
      }

      // Permanent purge unblocks detach without deleting symlink target contents
      await rpc("DeleteSession", { sessionId: sess.id, mode: "permanent" });
      assert.equal(existsSync(join(extTarget, "keep.txt")), true);
      if (kind === "node") {
        assert.equal(existsSync(join(extTarget, "art_legacy_sym")), true);
      }
      const updated = (
        await rpc("UpdateProjectGroup", {
          groupId: grp.id,
          name: "Detach Parity",
          folders: [dirA],
          primary: dirA,
        })
      ).group;

      // Search offset >= hits, limit=0, and astral emoji boundary slicing
      const emojiSess = await rpc("CreateSession", { projectRoot: dirA, title: "EmojiHit" });
      const db = new DatabaseSync(dbPath);
      db.exec("PRAGMA busy_timeout = 5000;");
      const rocketPrefix = "x".repeat(18) + "🚀".repeat(45) + "needle_astral" + "🚀".repeat(45);
      db.prepare(
        "INSERT INTO turns(id, session_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms) VALUES ('t_e1', ?, 1, 'agent-runtime', 'l_e1', 9999999999999, 'completed', 2000, 2000)",
      ).run(emojiSess.id);
      db.prepare(
        "INSERT INTO turn_messages(turn_id, sequence, message_json, search_text, message_id) VALUES ('t_e1', 0, ?, ?, 'm_e1')",
      ).run(
        JSON.stringify({ role: "assistant", timestamp: 2001, content: [{ type: "text", text: rocketPrefix }] }),
        rocketPrefix.toLowerCase(),
      );
      db.close();

      const beyondOffset = await rpc("SearchSessions", {
        query: "needle_astral",
        limit: 0,
        offset: 5,
        includeArchived: true,
      });
      const zeroLimitHit = await rpc("SearchSessions", {
        query: "needle_astral",
        limit: 0,
        offset: 0,
        includeArchived: true,
      });
      assert.equal(beyondOffset.hits.length, 0);
      assert.equal(beyondOffset.hasMore, false);
      assert.equal(beyondOffset.nextOffset, 0);
      assert.equal(zeroLimitHit.hits.length, 1);
      const snippet = zeroLimitHit.hits[0].matches[0].snippet;
      assert.equal(snippet.isWellFormed(), true, "snippet must not split UTF-16 surrogate pairs");

      results[kind] = {
        rootsCount: updated.roots.length,
        beyondOffsetCount: beyondOffset.hits.length,
        beyondOffsetHasMore: beyondOffset.hasMore,
        snippetWellFormed: snippet.isWellFormed(),
        hasNeedle: snippet.includes("needle_astral"),
      };
    }

    // Verify searchSessions helper with limit=0 matches gRPC limit=0 behavior directly
    const nodeDbPath = join(dir, "node", "host.sqlite");
    const store = new NodeHostStore(nodeDbPath);
    try {
      const helperRes = searchSessions(store, { query: "needle_astral", limit: 0 });
      assert.equal(helperRes.hits.length, 1);
      assert.equal(helperRes.hits[0].matches[0].snippet.isWellFormed(), true);
    } finally {
      store.close();
    }
  } finally {
    for (const { handle, client } of hosts) {
      client.close();
      await handle.stop().catch(() => {});
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
