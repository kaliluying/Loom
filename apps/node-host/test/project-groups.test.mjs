import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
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
import { startNodeHostServer } from "../dist/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PROTO_PATH = resolve(REPO_ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

function authMeta(token) {
  const meta = new grpc.Metadata();
  meta.add("x-pi-host-token", token);
  return meta;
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

function callRpc(client, method, request, metadata) {
  return new Promise((resolveCall, rejectCall) => {
    const deadline = new Date(Date.now() + 10_000);
    client[method](request, metadata ?? new grpc.Metadata(), { deadline }, (error, response) => {
      if (error) rejectCall(error);
      else resolveCall(response);
    });
  });
}

async function callDesktopRpc(client, method, params, meta) {
  const res = await callRpc(
    client,
    "ExecuteDesktopRpc",
    { method, paramsJson: JSON.stringify(params) },
    meta,
  );
  return JSON.parse(res.resultJson);
}

test("ProjectGroup CRUD, reordering, memory, instructions, context, desktop RPCs, and restart persistence", async () => {
  const dir = makeTempDir("nh-pg-crud-");
  const primary = join(dir, "primary");
  const member = join(dir, "member");
  const removable = join(dir, "removable");
  const aliasMember = join(dir, "alias-member");
  const ungrouped = join(dir, "ungrouped");
  const autoGroupDir = join(dir, "auto-group");
  for (const p of [primary, member, removable, ungrouped, autoGroupDir]) {
    mkdirSync(p, { mode: 0o700 });
  }
  symlinkSync(member, aliasMember);

  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");
  const token1 = randomBytes(32).toString("hex");
  let host = await startNodeHostServer({ socketPath, dbPath, authToken: token1, protoPath: PROTO_PATH });
  let client = createRawHostClient(socketPath);
  const meta1 = authMeta(token1);

  let groupId = "";
  let editedGroup;
  try {
    // Capability & auth gates across project group RPCs
    const hs = await callRpc(client, "Handshake", { protocolVersion: 1, principal: "electron-main" }, meta1);
    assert.ok(hs.capabilities.includes("project.groups"));

    for (const [rpcName, req] of [
      ["ListProjectGroups", {}],
      ["CreateProjectGroup", { name: "X", folders: [primary] }],
      ["UpdateProjectGroup", { groupId: "g1", name: "X", folders: [primary] }],
      ["RenameProjectGroup", { groupId: "g1", name: "X" }],
      ["GetProjectGroupMemory", { groupId: "g1" }],
      ["SetProjectGroupMemory", { groupId: "g1", entriesJson: "[]" }],
      ["GetProjectGroupInstructions", { groupId: "g1" }],
      ["SetProjectGroupInstructions", { groupId: "g1", content: "" }],
      ["GetProjectGroupContext", { path: primary }],
      ["ReplaceProjectGroupSessionRoots", { sessionRoots: [] }],
    ]) {
      await assert.rejects(callRpc(client, rpcName, req), (err) => err.code === grpc.status.UNAUTHENTICATED);
    }

    // Create with symlink deduplication
    const created = await callRpc(
      client,
      "CreateProjectGroup",
      { name: "  Workspace  ", folders: [primary, aliasMember, member, removable] },
      meta1,
    );
    groupId = created.group.id;
    assert.ok(groupId.startsWith("group_"));
    assert.equal(created.group.name, "Workspace");
    assert.equal(created.group.primaryPath, realpathSync(primary));
    assert.deepEqual(
      created.group.roots.map((r) => [r.path, r.position]),
      [
        [realpathSync(primary), 0],
        [realpathSync(member), 1],
        [realpathSync(removable), 2],
      ],
    );
    assert.deepEqual(created.group.detachedPaths, []);

    // Rename
    const renamed = await callRpc(
      client,
      "RenameProjectGroup",
      { groupId, name: "Workspace Renamed" },
      meta1,
    );
    assert.equal(renamed.group.name, "Workspace Renamed");
    assert.deepEqual(renamed.group.roots, created.group.roots);

    // Edit: reorder roots, change primary, detach removable
    editedGroup = (
      await callRpc(
        client,
        "UpdateProjectGroup",
        {
          groupId,
          name: "Workspace Edited",
          folders: [primary, member],
          primary: aliasMember,
        },
        meta1,
      )
    ).group;
    assert.equal(editedGroup.id, groupId);
    assert.equal(editedGroup.name, "Workspace Edited");
    assert.equal(editedGroup.primaryPath, realpathSync(member));
    assert.deepEqual(
      editedGroup.roots.map((r) => [r.path, r.position]),
      [
        [realpathSync(member), 0],
        [realpathSync(primary), 1],
      ],
    );
    assert.deepEqual(editedGroup.detachedPaths, [realpathSync(removable)]);

    // Re-adding detached root clears detachedPaths, detaching again restores history
    const readded = (
      await callRpc(
        client,
        "UpdateProjectGroup",
        { groupId, name: "Workspace Edited", folders: [member, primary, removable] },
        meta1,
      )
    ).group;
    assert.deepEqual(readded.detachedPaths, []);
    editedGroup = (
      await callRpc(
        client,
        "UpdateProjectGroup",
        { groupId, name: "Workspace Edited", folders: [member, primary] },
        meta1,
      )
    ).group;
    assert.deepEqual(editedGroup.detachedPaths, [realpathSync(removable)]);

    // Memory & instructions & GetProjectGroupContext (including symlink resolution + missing path)
    const emptyMem = await callRpc(client, "GetProjectGroupMemory", { groupId }, meta1);
    assert.deepEqual(JSON.parse(emptyMem.memoryJson), { content: "", entries: [], updatedAt: 0 });

    const savedMem = await callRpc(
      client,
      "SetProjectGroupMemory",
      {
        groupId,
        entriesJson: JSON.stringify([
          { id: "e1", title: "One", content: "Keep this 🚀", extraField: "ignored" },
        ]),
      },
      meta1,
    );
    assert.ok(savedMem.memoryJson.includes('"id": "e1"'));
    const parsedMem = JSON.parse(savedMem.memoryJson);
    assert.equal(parsedMem.content, "## One\n\nKeep this 🚀");
    assert.deepEqual(parsedMem.entries, [{ id: "e1", title: "One", content: "Keep this 🚀" }]);
    assert.ok(parsedMem.updatedAt > 0);

    const savedInstr = await callRpc(
      client,
      "SetProjectGroupInstructions",
      { groupId, content: "Use both roots carefully." },
      meta1,
    );
    assert.equal(savedInstr.content, "Use both roots carefully.");

    const ctx = await callRpc(client, "GetProjectGroupContext", { path: aliasMember }, meta1);
    assert.equal(ctx.found, true);
    assert.equal(ctx.context.groupId, groupId);
    assert.equal(ctx.context.instructions, "Use both roots carefully.");
    assert.deepEqual(ctx.context.roots, editedGroup.roots);
    assert.deepEqual(JSON.parse(ctx.context.memoryJson), parsedMem);

    const missingCtx = await callRpc(client, "GetProjectGroupContext", { path: ungrouped }, meta1);
    assert.equal(missingCtx.found, false);

    // Desktop RPCs: project.memory.get, project.memory.set, projects.remove
    const ungroupedMem = await callDesktopRpc(client, "project.memory.get", { path: ungrouped }, meta1);
    assert.deepEqual(ungroupedMem, { memory: { content: "", entries: [], updatedAt: 0 } });
    // project.memory.get must not auto-create a group
    assert.equal((await callRpc(client, "GetProjectGroupContext", { path: ungrouped }, meta1)).found, false);

    const memberMem = await callDesktopRpc(client, "project.memory.get", { path: aliasMember }, meta1);
    assert.deepEqual(memberMem.memory, parsedMem);

    const autoSet = await callDesktopRpc(
      client,
      "project.memory.set",
      { path: autoGroupDir, entries: null, content: "Auto group legacy note" },
      meta1,
    );
    assert.equal(autoSet.memory.content, "## \n\nAuto group legacy note");
    assert.deepEqual(autoSet.memory.entries, [{ id: "legacy", title: "", content: "Auto group legacy note" }]);
    const autoCtx = await callRpc(client, "GetProjectGroupContext", { path: autoGroupDir }, meta1);
    assert.equal(autoCtx.found, true);

    // Validation boundaries (Unicode 80 code points vs 81, 32 KiB caps, NOT_FOUND, invalid inputs)
    const eightyEmojis = "🚀".repeat(80);
    const renamed80 = await callRpc(
      client,
      "RenameProjectGroup",
      { groupId: autoCtx.context.groupId, name: eightyEmojis },
      meta1,
    );
    assert.equal(renamed80.group.name, eightyEmojis);
    await assert.rejects(
      callRpc(client, "RenameProjectGroup", { groupId: autoCtx.context.groupId, name: "🚀".repeat(81) }, meta1),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callRpc(client, "RenameProjectGroup", { groupId: "group_missing", name: "Valid" }, meta1),
      (err) => err.code === grpc.status.NOT_FOUND,
    );
    await assert.rejects(
      callRpc(client, "SetProjectGroupMemory", { groupId, entriesJson: "{}" }, meta1),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callRpc(
        client,
        "SetProjectGroupMemory",
        { groupId, entriesJson: JSON.stringify([{ id: "big", title: "T", content: "x".repeat(32 * 1024 + 1) }]) },
        meta1,
      ),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callRpc(
        client,
        "SetProjectGroupInstructions",
        { groupId, content: "y".repeat(32 * 1024 + 1) },
        meta1,
      ),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );

    // ListProjectGroups ordering (pinned DESC, last_opened_at_ms DESC, lower(name) ASC) & NOT_FOUND checks
    await assert.rejects(
      callRpc(client, "GetProjectGroupMemory", { groupId: "group_missing" }, meta1),
      (err) => err.code === grpc.status.NOT_FOUND,
    );
    await assert.rejects(
      callRpc(client, "GetProjectGroupInstructions", { groupId: "group_missing" }, meta1),
      (err) => err.code === grpc.status.NOT_FOUND,
    );
    await assert.rejects(
      callRpc(client, "SetProjectGroupInstructions", { groupId: "group_missing", content: "hi" }, meta1),
      (err) => err.code === grpc.status.NOT_FOUND,
    );
    const listedBoth = await callRpc(client, "ListProjectGroups", {}, meta1);
    assert.equal(listedBoth.groups.length, 2);

    // projects.remove removes non-soft_deleted sessions & artifacts, preserves soft_deleted & other projects, blocks on active turn
    const sActive = await callRpc(client, "CreateSession", { projectRoot: autoGroupDir, title: "S1" }, meta1);
    const sArchived = await callRpc(client, "CreateSession", { projectRoot: autoGroupDir, title: "S2" }, meta1);
    const sDeleted = await callRpc(client, "CreateSession", { projectRoot: autoGroupDir, title: "S3" }, meta1);
    const sOther = await callRpc(client, "CreateSession", { projectRoot: primary, title: "Other" }, meta1);

    // Desktop RPC memory & project removal edge cases
    await assert.rejects(
      callDesktopRpc(client, "project.memory.set", { path: join(dir, "missing-dir"), content: "nope" }, meta1),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callDesktopRpc(client, "project.memory.set", { path: autoGroupDir }, meta1),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callDesktopRpc(client, "project.memory.set", { path: autoGroupDir, entries: "bad" }, meta1),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    const clearedMem = await callDesktopRpc(
      client,
      "project.memory.set",
      { path: autoGroupDir, content: "   " },
      meta1,
    );
    assert.deepEqual(clearedMem.memory.entries, []);
    assert.equal(clearedMem.memory.content, "");
    await assert.rejects(
      callDesktopRpc(client, "project.memory.set", { path: autoGroupDir, entries: [{ id: 1, title: "t", content: "c" }] }, meta1),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callDesktopRpc(client, "projects.remove", { path: "   " }, meta1),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );

    client.close();
    await host.stop();

    const artifactsDir = `${dbPath}.artifacts`;
    const artId = `artifact_${"a".repeat(32)}`;
    const artFile = join(artifactsDir, artId);
    writeFileSync(artFile, "artifact-bytes");

    const seedDb = new DatabaseSync(dbPath);
    seedDb.exec(`
      UPDATE sessions SET status = 'archived' WHERE id = '${sArchived.id}';
      UPDATE sessions SET status = 'soft_deleted', deleted_at_ms = 500 WHERE id = '${sDeleted.id}';
      INSERT INTO turns(id, session_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms)
      VALUES ('turn_done', '${sActive.id}', 1, 'electron-main', 'l_done', 0, 'completed', 10, 20);
      INSERT INTO turn_messages(turn_id, sequence, message_json) VALUES ('turn_done', 0, '{"id":"m1","role":"user","content":"hi"}');
      INSERT INTO capability_grants(id, session_id, project_root, capability, capability_class, created_at_ms)
      VALUES ('grant_del', '${sActive.id}', '${realpathSync(autoGroupDir)}', 'read', 'workspace.read', 10);
      INSERT INTO artifacts(id, session_id, principal, tool_call_id, size, sha256, media_type)
      VALUES ('${artId}', '${sActive.id}', 'electron-main', 'tc1', 14, '${"0".repeat(64)}', 'text/plain');
      INSERT INTO turns(id, session_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms)
      VALUES ('turn_active', '${sOther.id}', 1, 'electron-main', 'l_act', 9999999999999, 'running', 10, 20);
      UPDATE project_groups SET pinned = 1, last_opened_at_ms = 1 WHERE id = '${groupId}';
      UPDATE project_groups SET pinned = 0, last_opened_at_ms = 9999999999999 WHERE id = '${autoCtx.context.groupId}';
    `);
    seedDb.close();

    // Restart and verify persisted group state + projects.remove
    const token2 = randomBytes(32).toString("hex");
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token2, protoPath: PROTO_PATH });
    client = createRawHostClient(socketPath);
    const meta2 = authMeta(token2);

    const listedAfterRestart = await callRpc(client, "ListProjectGroups", {}, meta2);
    assert.equal(listedAfterRestart.groups[0].id, groupId);
    assert.equal(listedAfterRestart.groups[0].pinned, true);
    const reopened = listedAfterRestart.groups.find((g) => g.id === groupId);
    assert.ok(reopened);
    assert.equal(reopened.name, "Workspace Edited");
    assert.equal(reopened.primaryPath, realpathSync(member));
    assert.deepEqual(reopened.roots, editedGroup.roots);
    assert.deepEqual(reopened.detachedPaths, [realpathSync(removable)]);

    const reopenedCtx = await callRpc(client, "GetProjectGroupContext", { path: primary }, meta2);
    assert.equal(reopenedCtx.found, true);
    assert.equal(reopenedCtx.context.groupId, groupId);
    assert.equal(reopenedCtx.context.instructions, "Use both roots carefully.");
    assert.deepEqual(JSON.parse(reopenedCtx.context.memoryJson), parsedMem);

    // Note: sOther's running turn was recovered to 'interrupted' on restart; test removing autoGroupDir
    const removedRes = await callDesktopRpc(client, "projects.remove", { path: realpathSync(autoGroupDir) }, meta2);
    assert.deepEqual(removedRes, { removed: true, sessionsRemoved: 2 });
    assert.equal(existsSync(artFile), false);
    const removedAgain = await callDesktopRpc(client, "projects.remove", { path: realpathSync(autoGroupDir) }, meta2);
    assert.deepEqual(removedAgain, { removed: false, sessionsRemoved: 0 });

    // Confirm soft_deleted session and sOther stayed intact
    const remainingAuto = await callRpc(
      client,
      "ListSessions",
      { includeArchived: true, includeDeleted: true, projectRoot: autoGroupDir },
      meta2,
    );
    assert.deepEqual(remainingAuto.sessions.map((s) => s.id), [sDeleted.id]);

    // Active turn blocks projects.remove with FAILED_PRECONDITION over gRPC
    const liveDb = new DatabaseSync(dbPath);
    liveDb.exec(`UPDATE turns SET status = 'running' WHERE id = 'turn_active';`);
    liveDb.close();
    await assert.rejects(
      callDesktopRpc(client, "projects.remove", { path: realpathSync(primary) }, meta2),
      (err) => err.code === grpc.status.FAILED_PRECONDITION,
    );
    client.close();
    await host.stop();
  } finally {
    client.close();
    await host.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("UpdateProjectGroup preserves unavailable owned roots, rejects invalid additions, prevents detaching active session roots, and never expands grants", async () => {
  const dir = makeTempDir("nh-pg-safety-");
  const rootA = join(dir, "root-a");
  const rootB = join(dir, "root-b");
  const rootC = join(dir, "root-c");
  const otherRoot = join(dir, "other-root");
  const regularFile = join(dir, "file.txt");
  for (const p of [rootA, rootB, rootC, otherRoot]) mkdirSync(p, { mode: 0o700 });
  writeFileSync(regularFile, "not a directory", "utf8");

  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");
  const token = randomBytes(32).toString("hex");
  const host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
  const client = createRawHostClient(socketPath);
  const meta = authMeta(token);

  try {
    const group1 = (await callRpc(client, "CreateProjectGroup", { name: "G1", folders: [rootA, rootB] }, meta)).group;
    await callRpc(client, "CreateProjectGroup", { name: "G2", folders: [otherRoot] }, meta);

    // Reject invalid new additions: missing dir, regular file, cross-group ownership collision
    await assert.rejects(
      callRpc(client, "CreateProjectGroup", { name: "Bad", folders: [join(dir, "missing")] }, meta),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callRpc(client, "CreateProjectGroup", { name: "BadFile", folders: [regularFile] }, meta),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callRpc(client, "CreateProjectGroup", { name: "Dup", folders: [rootA] }, meta),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callRpc(client, "UpdateProjectGroup", { groupId: group1.id, name: "G1", folders: [rootA, join(dir, "missing")] }, meta),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callRpc(client, "UpdateProjectGroup", { groupId: group1.id, name: "G1", folders: [rootA, regularFile] }, meta),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      callRpc(client, "UpdateProjectGroup", { groupId: group1.id, name: "G1", folders: [rootA, otherRoot] }, meta),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );

    // Create a Session on rootB with a capability_grant BEFORE removing rootA on disk or editing the group
    const session = await callRpc(client, "CreateSession", { projectRoot: rootB, title: "Scoped Session" }, meta);
    const db = new DatabaseSync(dbPath);
    db.prepare(
      "INSERT INTO capability_grants(id, session_id, project_root, capability, capability_class, revoked, created_at_ms) VALUES (?, ?, ?, 'read', 'workspace.read', 0, ?)",
    ).run("grant_1", session.id, realpathSync(rootB), Date.now());
    const grantsBefore = db.prepare("SELECT * FROM capability_grants ORDER BY id").all();
    db.close();

    // Remove rootA on disk -> owned unavailable root MUST be preserved on UpdateProjectGroup (even while adding rootC or renaming!)
    rmSync(rootA, { recursive: true, force: true });
    // Even if an owned root was removed on disk, project.memory.set on it still succeeds
    const memOnMissingOwned = await callDesktopRpc(
      client,
      "project.memory.set",
      { path: rootA, content: "Still editable when unavailable" },
      meta,
    );
    assert.equal(memOnMissingOwned.memory.content, "## \n\nStill editable when unavailable");

    const healed = (
      await callRpc(
        client,
        "UpdateProjectGroup",
        { groupId: group1.id, name: "G1 Healed", folders: [rootA, rootB, rootC] },
        meta,
      )
    ).group;
    assert.equal(healed.name, "G1 Healed");
    assert.equal(healed.roots[0].path, realpathSync(dir) + "/root-a");
    assert.deepEqual(
      healed.roots.map((r) => r.path),
      [join(realpathSync(dir), "root-a"), realpathSync(rootB), realpathSync(rootC)],
    );

    // Promote rootC to primary while still keeping rootB (which has Session)
    const promoted = (
      await callRpc(
        client,
        "UpdateProjectGroup",
        { groupId: group1.id, name: "G1 Promoted", folders: [rootA, rootB, rootC], primary: rootC },
        meta,
      )
    ).group;
    assert.equal(promoted.primaryPath, realpathSync(rootC));

    // Verify Session.projectRoot and capability_grants were NEVER rewritten or expanded by group edits!
    const sessionAfter = await callRpc(client, "GetSession", { sessionId: session.id }, meta);
    assert.equal(sessionAfter.projectRoot, realpathSync(rootB));
    const checkDb = new DatabaseSync(dbPath);
    const grantsAfter = checkDb.prepare("SELECT * FROM capability_grants ORDER BY id").all();
    checkDb.close();
    assert.deepEqual(grantsAfter, grantsBefore);

    // Cannot drop primary without specifying new primary
    await assert.rejects(
      callRpc(client, "UpdateProjectGroup", { groupId: group1.id, name: "G1", folders: [rootB] }, meta),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );

    // Cannot detach rootB because `sessions` references it -> FAILED_PRECONDITION
    await assert.rejects(
      callRpc(client, "UpdateProjectGroup", { groupId: group1.id, name: "G1", folders: [rootC], primary: rootC }, meta),
      (err) => err.code === grpc.status.FAILED_PRECONDITION,
    );

    // Verify ReplaceProjectGroupSessionRoots blocks detaching rootC when in snapshot, and allows once cleared
    const replaced = await callRpc(
      client,
      "ReplaceProjectGroupSessionRoots",
      { sessionRoots: [rootC] },
      meta,
    );
    assert.equal(replaced.replaced, true);
    await assert.rejects(
      callRpc(
        client,
        "UpdateProjectGroup",
        { groupId: group1.id, name: "G1", folders: [rootB], primary: rootB },
        meta,
      ),
      (err) => err.code === grpc.status.FAILED_PRECONDITION,
    );

    // ReplaceProjectGroupSessionRoots atomicity: invalid element & >8 MiB payload preserve prior snapshot [rootC]
    await assert.rejects(
      callRpc(
        client,
        "ReplaceProjectGroupSessionRoots",
        { sessionRoots: [rootB, ""] },
        meta,
      ),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );
    const hugeRoots = Array.from(
      { length: 12_000 },
      (_, i) =>
        `/nonexistent-root-${"a".repeat(200)}/${"b".repeat(200)}/${"c".repeat(200)}/item-${String(i).padStart(5, "0")}-${"d".repeat(180)}`,
    );
    await assert.rejects(
      callRpc(
        client,
        "ReplaceProjectGroupSessionRoots",
        { sessionRoots: hugeRoots },
        meta,
      ),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );

    const snapshotCheckDb = new DatabaseSync(dbPath);
    const snapshotRows = snapshotCheckDb.prepare("SELECT path FROM project_group_session_roots ORDER BY path").all();
    snapshotCheckDb.close();
    assert.deepEqual(snapshotRows.map((r) => r.path), [realpathSync(rootC)]);

    // Clearing snapshot allows detaching rootC (while rootB remains owned)
    await callRpc(client, "ReplaceProjectGroupSessionRoots", { sessionRoots: [] }, meta);
    const detachedC = (
      await callRpc(
        client,
        "UpdateProjectGroup",
        { groupId: group1.id, name: "G1", folders: [rootB], primary: rootB },
        meta,
      )
    ).group;
    assert.deepEqual(detachedC.detachedPaths, [
      join(realpathSync(dir), "root-a"),
      realpathSync(rootC),
    ]);
  } finally {
    client.close();
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});



test("Project groups post-review edge cases: secondary sort order, >80 char auto-group name rejection, non-hex & read-only artifact cleanup", async () => {
  const dir = makeTempDir("nh-pg-postreview-");
  const roDirs = [];
  const cleanups = [];

  try {
    const ws = join(dir, "ws");
    mkdirSync(ws, { mode: 0o700 });
    const fZ = join(ws, "z-dir");
    const fA = join(ws, "a-dir");
    const fB = join(ws, "b-dir");
    const fTooLong = join(ws, "x".repeat(81));
    const fRem = join(ws, "rem-proj");
    for (const d of [fZ, fA, fB, fTooLong, fRem]) mkdirSync(d, { mode: 0o700 });

    {
      const subDir = join(dir, "node");
      mkdirSync(subDir, { mode: 0o700 });
      const sock = join(subDir, "host.sock");
      const dbPath = join(subDir, "host.sqlite");
      const tok = randomBytes(32).toString("hex");
      const srv = await startNodeHostServer({ socketPath: sock, dbPath, authToken: tok, protoPath: PROTO_PATH });
      const cli = createRawHostClient(sock);
      const meta = authMeta(tok);
      cleanups.push(async () => {
        cli.close();
        await srv.stop().catch(() => {});
      });

      const gZ = (await callRpc(cli, "CreateProjectGroup", { name: "zeta", folders: [fZ] }, meta)).group;
      const gA = (await callRpc(cli, "CreateProjectGroup", { name: "Alpha", folders: [fA] }, meta)).group;
      const gB = (await callRpc(cli, "CreateProjectGroup", { name: "beta", folders: [fB] }, meta)).group;

      const db = new DatabaseSync(dbPath);
      db.exec("PRAGMA busy_timeout = 5000;");
      db.prepare("UPDATE project_groups SET last_opened_at_ms = 50000 WHERE id IN (?, ?, ?)").run(
        gZ.id,
        gA.id,
        gB.id,
      );
      db.close();

      const listed = await callRpc(cli, "ListProjectGroups", {}, meta);
      const longErr = await callDesktopRpc(cli, "project.memory.set", {
        path: fTooLong,
        entries: [{ id: "e1", title: "TooLong", content: "fail" }],
      }, meta).then(
        () => null,
        (e) => e,
      );

      assert.deepEqual(listed.groups.map((g) => g.name), ["Alpha", "beta", "zeta"]);
      assert.equal(longErr?.code ?? null, grpc.status.INVALID_ARGUMENT);
    }

    // projects.remove cleans non-32-hex artifact IDs and ignores post-commit unlink errors
    const remDir = join(dir, "node-rem");
    mkdirSync(remDir, { mode: 0o700 });
    const sock = join(remDir, "host.sock");
    const dbPath = join(remDir, "host.sqlite");
    const tok = randomBytes(32).toString("hex");
    const srv = await startNodeHostServer({ socketPath: sock, dbPath, authToken: tok, protoPath: PROTO_PATH });
    const cli = createRawHostClient(sock);
    const meta = authMeta(tok);
    cleanups.push(async () => {
      cli.close();
      await srv.stop().catch(() => {});
    });

    const sess = await callRpc(cli, "CreateSession", { projectRoot: fRem, title: "Remove Me" }, meta);
    const primaryArtDir = join(remDir, "host.sqlite.artifacts");
    const legacyRoDir = join(remDir, "artifacts");
    mkdirSync(primaryArtDir, { recursive: true, mode: 0o700 });
    mkdirSync(legacyRoDir, { recursive: true, mode: 0o700 });
    const customFile = join(primaryArtDir, "art-custom-1");
    const lockedFile = join(legacyRoDir, "art_locked_1");
    writeFileSync(customFile, "custom-bytes");
    writeFileSync(lockedFile, "locked-bytes");

    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    db.prepare(
      "INSERT INTO artifacts(id, session_id, principal, tool_call_id, size, sha256, media_type) VALUES ('art-custom-1', ?, 'agent-runtime', 'tc_custom', 12, 'abc', 'text/plain'), ('art_locked_1', ?, 'agent-runtime', 'tc_locked', 12, 'def', 'text/plain')",
    ).run(sess.id, sess.id);
    db.close();

    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      chmodSync(legacyRoDir, 0o500);
      roDirs.push(legacyRoDir);
    }

    const removed = await callDesktopRpc(cli, "projects.remove", { path: realpathSync(fRem) }, meta);
    assert.equal(removed.removed, true);
    assert.equal(removed.sessionsRemoved, 1);
    assert.equal(existsSync(customFile), false);
    const checkDb = new DatabaseSync(dbPath);
    assert.equal(checkDb.prepare("SELECT COUNT(*) AS n FROM artifacts WHERE session_id = ?").get(sess.id).n, 0);
    checkDb.close();
  } finally {
    for (const ro of roDirs) {
      try {
        chmodSync(ro, 0o700);
      } catch {
        // Ignore best-effort cleanup permissions restore
      }
    }
    for (const fn of cleanups) {
      await fn();
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
