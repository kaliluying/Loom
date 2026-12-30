import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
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
  InvalidArgumentError,
  NodeHostStore,
  SCHEMA_VERSION,
  resolvePathStrictFalse,
  startNodeHostServer,
} from "../dist/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PROTO_PATH = resolve(REPO_ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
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

function callRpc(client, method, request, token) {
  const meta = new grpc.Metadata();
  meta.add("x-pi-host-token", token);
  return new Promise((resolveCall, rejectCall) => {
    const deadline = new Date(Date.now() + 8_000);
    client[method](request, meta, { deadline }, (error, response) => {
      if (error) rejectCall(error);
      else resolveCall(response);
    });
  });
}

function createV1Database(dbPath, projectRoot) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      project_root TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE capability_grants (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      project_root TEXT NOT NULL,
      capability TEXT NOT NULL,
      capability_class TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      created_at_ms INTEGER NOT NULL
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
    PRAGMA user_version = 1;
  `);
  db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)").run(
    "sess_v1_legacy",
    projectRoot,
    "Legacy V1 Session",
    "active",
    100,
    250,
  );
  db.prepare("INSERT INTO events(event_id, type, session_id, payload_json, terminal) VALUES (?, ?, ?, ?, ?)").run(
    "evt_v1_created",
    "session.created",
    "sess_v1_legacy",
    JSON.stringify({ sessionId: "sess_v1_legacy" }),
    0,
  );
  db.close();
}

test("in-place upgrade of v1 and v17..v20 profiles, orphan sweep, incompatible DB preservation, and retired Rust untouched", async () => {
  const dir = makeTempDir("nh-compat-upgrade-");
  try {
    const dataRoot = join(dir, "app-data");
    const hostDir = join(dataRoot, "python-host");
    mkdirSync(hostDir, { recursive: true, mode: 0o700 });

    // Seed retired Rust assets in parent dataRoot and capture their exact SHA-256 digests.
    const retiredDb = join(dataRoot, "pi.sqlite");
    const retiredSessionsDir = join(dataRoot, "sessions");
    const retiredSecretsDir = join(dataRoot, "secrets");
    mkdirSync(retiredSessionsDir, { recursive: true, mode: 0o700 });
    mkdirSync(retiredSecretsDir, { recursive: true, mode: 0o700 });
    writeFileSync(retiredDb, "retired-rust-sqlite-bytes");
    writeFileSync(join(retiredSessionsDir, "chat.jsonl"), '{"legacy":true}\n');
    writeFileSync(join(retiredSecretsDir, "blob"), "secret-blob-bytes");
    const retiredDigests = {
      db: sha256File(retiredDb),
      transcript: sha256File(join(retiredSessionsDir, "chat.jsonl")),
      secret: sha256File(join(retiredSecretsDir, "blob")),
    };

    // 1. Upgrade synthetic v1 profile (using a symlinked project_root) and verify the legacy migration result.
    const realProject = join(dir, "real-project");
    mkdirSync(realProject, { mode: 0o700 });
    const linkProject = join(dir, "link-project");
    symlinkSync(realProject, linkProject);

    const v1DbNode = join(hostDir, "host.sqlite");
    createV1Database(v1DbNode, linkProject);

    // Populate <db>.artifacts with valid referenced artifact, partial, orphaned artifact, symlink, and unrelated file.
    const rawV1Seed = new DatabaseSync(v1DbNode);
    rawV1Seed.exec(
      "INSERT INTO sessions VALUES ('sess_v1_extra', '" +
        linkProject.replaceAll("'", "''") +
        "', 'Extra V1 Session', 'active', 50, 400);",
    );
    rawV1Seed.close();


    const artifactsDir = `${v1DbNode}.artifacts`;
    mkdirSync(artifactsDir, { mode: 0o700 });
    const partialFile = join(artifactsDir, `.partial-${"a".repeat(32)}`);
    const orphanFile = join(artifactsDir, `artifact_${"b".repeat(32)}`);
    const keptArtifactName = `artifact_${"d".repeat(32)}`;
    const keptArtifactFile = join(artifactsDir, keptArtifactName);
    const unrelatedFile = join(artifactsDir, "keep-unrelated.txt");
    const symExternalTarget = join(dir, "external-target.txt");
    writeFileSync(symExternalTarget, "must-remain");
    writeFileSync(partialFile, "partial-bytes");
    writeFileSync(orphanFile, "orphan-bytes");
    writeFileSync(keptArtifactFile, "referenced-artifact-bytes");
    writeFileSync(unrelatedFile, "unrelated-bytes");
    symlinkSync(symExternalTarget, join(artifactsDir, `artifact_${"c".repeat(32)}`));

    // Pre-seed artifacts table row in a copy or v1+artifacts test below; verify sweep preserves referenced rows too.
    const artSeedDb = new DatabaseSync(v1DbNode);
    artSeedDb.exec(
      `CREATE TABLE artifacts (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, principal TEXT NOT NULL, tool_call_id TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, media_type TEXT NOT NULL);
       INSERT INTO artifacts VALUES ('${keptArtifactName}', 'sess_v1_legacy', 'tool', 'tc_keep', 25, '${"0".repeat(64)}', 'text/plain');`,
    );
    artSeedDb.close();
    const storeV1 = new NodeHostStore(v1DbNode);
    try {
      assert.equal(storeV1.queryOne("PRAGMA user_version").user_version, SCHEMA_VERSION);
      const groups = storeV1.queryAll("SELECT * FROM project_groups");
      assert.equal(groups.length, 1);
      const expectedPath = realpathSync(realProject);
      const expectedGroupId = `group_${createHash("sha256").update(expectedPath, "utf8").digest("hex").slice(0, 32)}`;
      assert.equal(groups[0].id, expectedGroupId);
      assert.equal(groups[0].primary_path, expectedPath);
      assert.equal(groups[0].created_at_ms, 50);
      assert.equal(groups[0].updated_at_ms, 400);
      const settingsRow = storeV1.queryOne(
        "SELECT memory_json, instructions FROM project_group_settings WHERE group_id = ?",
        expectedGroupId,
      );
      assert.deepEqual(JSON.parse(settingsRow.memory_json), {
        content: "",
        entries: [],
        updatedAt: 0,
      });
      assert.equal(settingsRow.instructions, "");

      const restoredSess = storeV1.queryOne("SELECT * FROM sessions WHERE id = 'sess_v1_legacy'");
      assert.equal(restoredSess.title, "Legacy V1 Session");
      assert.equal(restoredSess.mode, "agent");
      assert.equal(restoredSess.permission_mode, "inherit");
    } finally {
      storeV1.close();
    }

    assert.equal(existsSync(partialFile), false);
    assert.equal(existsSync(orphanFile), false);
    assert.equal(readFileSync(keptArtifactFile, "utf8"), "referenced-artifact-bytes");
    assert.equal(readFileSync(unrelatedFile, "utf8"), "unrelated-bytes");
    assert.equal(readFileSync(symExternalTarget, "utf8"), "must-remain");
    assert.equal(sha256File(retiredDb), retiredDigests.db);
    assert.equal(sha256File(join(retiredSessionsDir, "chat.jsonl")), retiredDigests.transcript);
    assert.equal(sha256File(join(retiredSecretsDir, "blob")), retiredDigests.secret);

    // Verify resolvePathStrictFalse handles symlink/.. and dangling symlinks with the legacy path.
    const symDeepDir = join(dir, "sym-deep");
    const realParent = join(dir, "real-parent");
    const realSub = join(realParent, "nested");
    mkdirSync(realSub, { recursive: true, mode: 0o700 });
    symlinkSync(realSub, symDeepDir);
    const danglingLink = join(dir, "dangling-link");
    symlinkSync(join(realParent, "does-not-exist-yet"), danglingLink);
    const dotDotMissingInput = `${symDeepDir}/../sibling-missing`;
    assert.equal(resolvePathStrictFalse(dotDotMissingInput), join(realpathSync(realParent), "sibling-missing"));
    assert.equal(resolvePathStrictFalse(danglingLink), join(realpathSync(realParent), "does-not-exist-yet"));

    // Additional supported versions: v0 (base tables), v5 (missing artifacts), and v20 (preserving existing search_text).
    const v0Db = join(dir, "v0-base.sqlite");
    const rawV0 = new DatabaseSync(v0Db);
    rawV0.exec(
      "CREATE TABLE sessions (id TEXT PRIMARY KEY, project_root TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);",
    );
    rawV0.close();
    const sV0 = new NodeHostStore(v0Db);
    assert.equal(sV0.queryOne("PRAGMA user_version").user_version, SCHEMA_VERSION);
    sV0.close();

    const v5MissingArt = join(dir, "v5-drop-art.sqlite");
    const sV5Seed = new NodeHostStore(v5MissingArt);
    sV5Seed.close();
    const rawV5 = new DatabaseSync(v5MissingArt);
    rawV5.exec("DROP TABLE artifacts; PRAGMA user_version = 5;");
    rawV5.close();
    const sV5 = new NodeHostStore(v5MissingArt);
    assert.equal(sV5.queryOne("PRAGMA user_version").user_version, SCHEMA_VERSION);
    assert.equal(sV5.queryOne("SELECT name FROM sqlite_master WHERE name = 'artifacts'").name, "artifacts");
    sV5.close();

    const v20Db = join(dir, "v20-partial.sqlite");
    const sV20Seed = new NodeHostStore(v20Db);
    sV20Seed.db.exec(`
      INSERT INTO sessions(id, project_root, title, status, created_at_ms, updated_at_ms)
      VALUES ('sess_20', '${realProject.replaceAll("'", "''")}', 'V20', 'active', 1, 1);
      INSERT INTO turns(id, session_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms)
      VALUES ('turn_20', 'sess_20', 1, 'agent-runtime', 'lease_20', 9999999999999, 'completed', 2, 2);
      INSERT INTO turn_messages(turn_id, sequence, message_json, search_text, message_id)
      VALUES ('turn_20', 0, '{"id":"msg_20","role":"user","content":"New Text"}', 'preserved custom search', 'old_id');
    `);
    sV20Seed.close();
    const rawV20 = new DatabaseSync(v20Db);
    rawV20.exec(`
      DROP INDEX IF EXISTS idx_turn_messages_turn_msg_id;
      DROP INDEX IF EXISTS idx_turn_messages_msg_id;
      DROP INDEX IF EXISTS idx_turn_messages_session_msg_id;
      ALTER TABLE turn_messages DROP COLUMN message_id;
      PRAGMA user_version = 20;
    `);
    rawV20.close();
    const sV20 = new NodeHostStore(v20Db);
    const v20Row = sV20.queryOne("SELECT search_text, message_id FROM turn_messages WHERE turn_id = 'turn_20' AND sequence = 0");
    assert.equal(v20Row.search_text, "preserved custom search");
    assert.equal(v20Row.message_id, "msg_20");
    sV20.close();

    // 2. Upgrade v17 DB with retired migration tables and missing post-v2 columns + message backfill.
    const v17Db = join(dir, "v17-upgrade.sqlite");
    const baseStore = new NodeHostStore(v17Db);
    baseStore.db.exec(`
      INSERT INTO sessions(id, project_root, title, status, created_at_ms, updated_at_ms)
      VALUES ('sess_17', '${realProject.replaceAll("'", "''")}', 'Before Upgrade', 'active', 10, 20);
      INSERT INTO turns(id, session_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms)
      VALUES ('turn_17', 'sess_17', 1, 'agent-runtime', 'lease_17', 9999999999999, 'completed', 11, 21);
      INSERT INTO turn_messages(turn_id, sequence, message_json)
      VALUES
        ('turn_17', 0, '{"id":"msg_str","role":"user","content":"Find Alpha Needle"}'),
        ('turn_17', 1, '{"id":"msg_arr","role":"assistant","content":[{"type":"text","text":"Second"},{"type":"text","text":"Part"}]}'),
        ('turn_17', 2, 'not-valid-json');
      INSERT INTO providers(id, name, config_json, created_at_ms, updated_at_ms)
      VALUES ('prov_1', 'OpenAI', '{}', 1, 1);
    `);
    baseStore.close();

    const raw17 = new DatabaseSync(v17Db);
    raw17.exec(`
      DROP INDEX IF EXISTS idx_turn_messages_turn_msg_id;
      DROP INDEX IF EXISTS idx_turn_messages_msg_id;
      DROP INDEX IF EXISTS idx_turn_messages_session_msg_id;
      DROP TRIGGER IF EXISTS trg_turn_messages_ai_fts;
      DROP TRIGGER IF EXISTS trg_turn_messages_ai_seq;
      DROP TRIGGER IF EXISTS trg_turn_messages_ad;
      DROP INDEX IF EXISTS idx_turn_notifications_unread;
      DROP INDEX IF EXISTS idx_sessions_deleted;
      DROP INDEX IF EXISTS idx_providers_owner;
      ALTER TABLE providers ADD COLUMN default_model_id TEXT;
      UPDATE providers SET default_model_id = 'legacy-model' WHERE id = 'prov_1';
      ALTER TABLE turns DROP COLUMN task_id;
      ALTER TABLE turn_messages DROP COLUMN search_text;
      ALTER TABLE turn_messages DROP COLUMN message_id;
      ALTER TABLE providers DROP COLUMN owner_plugin_id;
      ALTER TABLE turn_notifications DROP COLUMN read_at;
      ALTER TABLE workspace_snapshots DROP COLUMN seen_lines_json;
      ALTER TABLE sessions DROP COLUMN deleted_at_ms;
      ALTER TABLE sessions DROP COLUMN mode;
      ALTER TABLE sessions DROP COLUMN permission_mode;
      CREATE TABLE host_migrations (migration_id TEXT PRIMARY KEY, completed_at_ms INTEGER NOT NULL);
      CREATE TABLE migration_checkpoints (migration_id TEXT PRIMARY KEY, completed INTEGER NOT NULL);
      PRAGMA user_version = 17;
    `);
    raw17.close();

    const upgraded17 = new NodeHostStore(v17Db);
    try {
      assert.equal(upgraded17.queryOne("PRAGMA user_version").user_version, SCHEMA_VERSION);
      const remainingTables = new Set(
        upgraded17
          .queryAll("SELECT name FROM sqlite_master WHERE type = 'table'")
          .map((r) => r.name),
      );
      assert.equal(remainingTables.has("host_migrations"), false);
      assert.equal(remainingTables.has("migration_checkpoints"), false);

      const m0 = upgraded17.queryOne(
        "SELECT search_text, message_id FROM turn_messages WHERE turn_id = 'turn_17' AND sequence = 0",
      );
      assert.equal(m0.search_text, "find alpha needle");
      assert.equal(m0.message_id, "msg_str");

      const m1 = upgraded17.queryOne(
        "SELECT search_text, message_id FROM turn_messages WHERE turn_id = 'turn_17' AND sequence = 1",
      );
      assert.equal(m1.search_text, "second part");
      assert.equal(m1.message_id, "msg_arr");

      const m2 = upgraded17.queryOne(
        "SELECT search_text, message_json FROM turn_messages WHERE turn_id = 'turn_17' AND sequence = 2",
      );
      assert.equal(m2.search_text, null);
      assert.equal(m2.message_json, "not-valid-json");

      const idxRow = upgraded17.queryOne(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_providers_owner'",
      );
      assert.equal(idxRow.name, "idx_providers_owner");
      const providerColumns = new Set(
        upgraded17.queryAll("PRAGMA table_info(providers)").map((row) => row.name),
      );
      assert.equal(providerColumns.has("default_model_id"), false);
    } finally {
      upgraded17.close();
    }

    // Verify the provider column is removed on the direct v21 -> v22 upgrade.
    const v21ProviderDb = join(dir, "v21-provider-default.sqlite");
    const v21Seed = new NodeHostStore(v21ProviderDb);
    v21Seed.close();
    const rawV21Provider = new DatabaseSync(v21ProviderDb);
    rawV21Provider.exec(`
      ALTER TABLE providers ADD COLUMN default_model_id TEXT;
      PRAGMA user_version = 21;
    `);
    rawV21Provider.close();
    const upgradedV21Provider = new NodeHostStore(v21ProviderDb);
    try {
      const providerColumns = new Set(
        upgradedV21Provider.queryAll("PRAGMA table_info(providers)").map((row) => row.name),
      );
      assert.equal(providerColumns.has("default_model_id"), false);
      assert.equal(upgradedV21Provider.queryOne("PRAGMA user_version").user_version, SCHEMA_VERSION);
    } finally {
      upgradedV21Provider.close();
    }

    // 3. Preserve incompatible databases byte-for-byte unchanged without creating WAL/artifacts sidecars.
    const incompatibleCases = [
      {
        name: `future-v${SCHEMA_VERSION + 1}`,
        sql: `CREATE TABLE sessions (id TEXT PRIMARY KEY); PRAGMA user_version = ${SCHEMA_VERSION + 1};`,
        match: /newer/,
      },
      {
        name: "negative-version",
        sql: "CREATE TABLE sessions (id TEXT PRIMARY KEY); PRAGMA user_version = -1;",
        match: /supported Local Host schema/,
      },
      {
        name: "v0-unrelated",
        sql: "CREATE TABLE unrelated (value TEXT); INSERT INTO unrelated VALUES ('keep');",
        match: /unexpected table unrelated/,
      },
      {
        name: "v5-missing-required",
        sql: "CREATE TABLE sessions (id TEXT PRIMARY KEY); PRAGMA user_version = 5;",
        match: /missing /,
      },
      {
        name: "v21-residual-migration-table",
        initValidFirst: true,
        sql: "CREATE TABLE host_migrations (migration_id TEXT PRIMARY KEY);",
        match: /unexpected table host_migrations/,
      },
      {
        name: "v21-residual-checkpoints",
        initValidFirst: true,
        sql: "CREATE TABLE migration_checkpoints (migration_id TEXT PRIMARY KEY);",
        match: /unexpected table migration_checkpoints/,
      },
      {
        name: "v21-missing-artifacts",
        initValidFirst: true,
        sql: "DROP TABLE artifacts;",
        match: /missing artifacts/,
      },
      {
        name: "retired-rust-v27",
        sql: "CREATE TABLE projects (id TEXT PRIMARY KEY); PRAGMA user_version = 27;",
        match: /newer|supported Local Host schema/,
      },
    ];

    for (const item of incompatibleCases) {
      const badDbPath = join(dir, `${item.name}.sqlite`);
      if (item.initValidFirst) {
        const s = new NodeHostStore(badDbPath);
        s.close();
        rmSync(`${badDbPath}.artifacts`, { recursive: true, force: true });
      }
      const badConn = new DatabaseSync(badDbPath);
      badConn.exec(item.sql);
      badConn.close();

      const beforeDigest = sha256File(badDbPath);
      assert.throws(() => new NodeHostStore(badDbPath), item.match, item.name);
      assert.equal(sha256File(badDbPath), beforeDigest, `${item.name} must remain untouched`);
      assert.equal(existsSync(`${badDbPath}.artifacts`), false, `${item.name} must not create .artifacts`);
    }

    const corruptBytesPath = join(dir, "corrupt-bytes.sqlite");
    writeFileSync(corruptBytesPath, "not-a-valid-sqlite-database-header");
    const corruptDigest = sha256File(corruptBytesPath);
    assert.throws(() => new NodeHostStore(corruptBytesPath));
    assert.equal(sha256File(corruptBytesPath), corruptDigest);
    assert.equal(existsSync(`${corruptBytesPath}.artifacts`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});





test("HostControlRegistry modular dispatch seam validates duplicates/mismatches, errors, capabilities, and stream aborters", async () => {
  const dir = makeTempDir("nh-registry-");
  const token = "e".repeat(64);
  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");
  let aborterCalled = false;
  let host = null;
  let client = null;

  try {
    await assert.rejects(
      startNodeHostServer({
        socketPath,
        dbPath,
        authToken: token,
        protoPath: PROTO_PATH,
        modules: [
          (registry) => {
            registry.registerDesktopMethod("custom.echo", () => ({ ok: true }));
            registry.registerDesktopMethod("custom.echo", () => ({ ok: false }));
          },
        ],
      }),
      /Duplicate ExecuteDesktopRpc/,
    );

    await assert.rejects(
      startNodeHostServer({
        socketPath,
        dbPath,
        authToken: token,
        protoPath: PROTO_PATH,
        modules: [
          (registry) => {
            registry.registerUnary("Health", () => ({ status: "SERVING" }));
          },
        ],
      }),
      /Duplicate HostControl RPC/,
    );

    await assert.rejects(
      startNodeHostServer({
        socketPath,
        dbPath,
        authToken: token,
        protoPath: PROTO_PATH,
        modules: [
          (registry) => {
            registry.registerUnary("NonExistentTypoRpc", () => ({}));
          },
        ],
      }),
      /Unknown or mismatched unary HostControl RPC/,
    );

    host = await startNodeHostServer({
      socketPath,
      dbPath,
      authToken: token,
      protoPath: PROTO_PATH,
      modules: [
        (registry, context) => {
          registry.registerCapability("profile.compat-tested");
          context.registerStreamAborter(() => {
            aborterCalled = true;
          });
          registry.registerDesktopMethod("custom.sync", (params) => ({
            kind: "sync",
            value: params.n,
          }));
          registry.registerDesktopMethod("custom.async", async (params) => {
            await new Promise((r) => setTimeout(r, 10));
            return { kind: "async", flag: params.flag };
          });
          registry.registerDesktopMethod("custom.asyncFail", async () => {
            await new Promise((r) => setTimeout(r, 5));
            throw new InvalidArgumentError("async invalid desktop param");
          });
        },
      ],
    });
    client = createRawHostClient(socketPath);

    const handshake = await callRpc(
      client,
      "Handshake",
      { protocolVersion: 1, principal: "electron-main", clientVersion: "test" },
      token,
    );
    assert.ok(handshake.capabilities.includes("profile.compat-tested"));

    const syncRes = await callRpc(
      client,
      "ExecuteDesktopRpc",
      { method: "custom.sync", paramsJson: '{"n":42}' },
      token,
    );
    assert.equal(syncRes.resultJson, '{"kind":"sync","value":42}');

    const asyncRes = await callRpc(
      client,
      "ExecuteDesktopRpc",
      { method: "custom.async", paramsJson: '{"flag":true}' },
      token,
    );
    assert.deepEqual(JSON.parse(asyncRes.resultJson), { kind: "async", flag: true });

    await assert.rejects(
      callRpc(client, "ExecuteDesktopRpc", { method: "custom.asyncFail", paramsJson: "{}" }, token),
      (err) => err.code === grpc.status.INVALID_ARGUMENT && /async invalid/.test(err.details),
    );

    await assert.rejects(
      callRpc(client, "ExecuteDesktopRpc", { method: "custom.sync", paramsJson: "[]" }, token),
      (err) => err.code === grpc.status.INVALID_ARGUMENT,
    );

    await assert.rejects(
      callRpc(client, "ExecuteDesktopRpc", { method: "custom.missing", paramsJson: "{}" }, token),
      (err) => err.code === grpc.status.UNIMPLEMENTED,
    );

    client.close();
    client = null;
    await host.stop();
    host = null;
    assert.equal(aborterCalled, true);
  } finally {
    client?.close();
    await host?.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
