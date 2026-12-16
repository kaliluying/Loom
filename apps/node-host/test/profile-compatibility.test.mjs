import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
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
const NODE_CLI_PATH = resolve(REPO_ROOT, "apps/node-host/dist/cli.js");
const PYTHON_BIN = resolve(REPO_ROOT, "apps/python-host/.venv/bin/python");
const PYTHON_HOST_DIR = resolve(REPO_ROOT, "apps/python-host");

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

function spawnHostChild(kind, { socketPath, dbPath, authToken }) {
  const cmd = kind === "python" ? PYTHON_BIN : process.execPath;
  const args =
    kind === "python"
      ? ["-m", "pi_host.server", "--socket", socketPath, "--db", dbPath]
      : [NODE_CLI_PATH, "--socket", socketPath, "--db", dbPath, "--proto", PROTO_PATH];
  const cwd = kind === "python" ? PYTHON_HOST_DIR : REPO_ROOT;

  const child = spawn(cmd, args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
  });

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
      resolveStart({ kind, ok: false, reason: `startup timeout: ${stderr}` });
    }, 10_000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (!settled && stdout.includes("READY\n")) {
        settled = true;
        clearTimeout(timer);
        resolveStart({
          kind,
          ok: true,
          stop: async (sig = "SIGTERM") => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill(sig);
            }
            return exitPromise;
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
      resolveStart({ kind, ok: false, reason: error.message });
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
      });
    });
  });

  child.stdin.on("error", () => {
    // Ignore asynchronous EPIPE when a losing concurrent process exits immediately.
  });
  child.stdin.end(`${authToken}\n`);
  return {
    startPromise,
    exitPromise,
    kill: (sig = "SIGKILL") => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(sig);
      }
    },
  };
}

test("in-place upgrade of v1 and v17..v20 profiles, orphan sweep, incompatible DB preservation, and retired Rust untouched", {
  skip: !existsSync(PYTHON_BIN),
}, async () => {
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

    // 1. Upgrade synthetic v1 profile (using a symlinked project_root) and verify Python parity.
    const realProject = join(dir, "real-project");
    mkdirSync(realProject, { mode: 0o700 });
    const linkProject = join(dir, "link-project");
    symlinkSync(realProject, linkProject);

    const v1DbNode = join(hostDir, "host.sqlite");
    const v1DbPy = join(dir, "py-v1.sqlite");
    createV1Database(v1DbNode, linkProject);
    cpSync(v1DbNode, v1DbPy);

    // Populate <db>.artifacts with valid referenced artifact, partial, orphaned artifact, symlink, and unrelated file.
    const rawV1Seed = new DatabaseSync(v1DbNode);
    rawV1Seed.exec(
      "INSERT INTO sessions VALUES ('sess_v1_extra', '" +
        linkProject.replaceAll("'", "''") +
        "', 'Extra V1 Session', 'active', 50, 400);",
    );
    rawV1Seed.close();
    const rawV1PySeed = new DatabaseSync(v1DbPy);
    rawV1PySeed.exec(
      "INSERT INTO sessions VALUES ('sess_v1_extra', '" +
        linkProject.replaceAll("'", "''") +
        "', 'Extra V1 Session', 'active', 50, 400);",
    );
    rawV1PySeed.close();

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
    const artSeedPy = new DatabaseSync(v1DbPy);
    artSeedPy.exec(
      `CREATE TABLE artifacts (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, principal TEXT NOT NULL, tool_call_id TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, media_type TEXT NOT NULL);
       INSERT INTO artifacts VALUES ('${keptArtifactName}', 'sess_v1_legacy', 'tool', 'tc_keep', 25, '${"0".repeat(64)}', 'text/plain');`,
    );
    artSeedPy.close();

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

    // Reopen Node-upgraded DB with Python Host AND compare v1 group migration against Python.
    const pyCheckScript = `
import json, sys
from pathlib import Path
from pi_host.store import HostStore

node_upgraded = HostStore(Path(sys.argv[1]))
py_upgraded = HostStore(Path(sys.argv[2]))
try:
    out = {
        "node_groups": [g["id"] for g in node_upgraded.list_project_groups()],
        "py_groups": [g["id"] for g in py_upgraded.list_project_groups()],
        "sess_title": node_upgraded.get_session("sess_v1_legacy")["title"],
    }
    print(json.dumps(out))
finally:
    node_upgraded.close()
    py_upgraded.close()
`;
    const pyCheckOut = await new Promise((resolvePy, rejectPy) => {
      const p = spawn(PYTHON_BIN, ["-c", pyCheckScript, v1DbNode, v1DbPy], {
        cwd: PYTHON_HOST_DIR,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => {
        out += d.toString();
      });
      p.stderr.on("data", (d) => {
        err += d.toString();
      });
      p.once("error", rejectPy);
      p.once("close", (code) => {
        if (code !== 0) rejectPy(new Error(`Python v1 parity check failed (${code}): ${err}`));
        else resolvePy(JSON.parse(out));
      });
    });
    assert.deepEqual(pyCheckOut.node_groups, pyCheckOut.py_groups);
    assert.equal(pyCheckOut.sess_title, "Legacy V1 Session");

    // Verify resolvePathStrictFalse handles symlink/.. and dangling symlinks identically to Python.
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
      DROP INDEX IF EXISTS idx_turn_notifications_unread;
      DROP INDEX IF EXISTS idx_sessions_deleted;
      DROP INDEX IF EXISTS idx_providers_owner;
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
    } finally {
      upgraded17.close();
    }

    // Reopen Node-upgraded v17 DB directly in Python Host to verify upgraded state is accepted cleanly.
    await new Promise((resolvePy17, rejectPy17) => {
      const py17 = spawn(
        PYTHON_BIN,
        [
          "-c",
          "import sys; from pathlib import Path; from pi_host.store import HostStore; s = HostStore(Path(sys.argv[1])); assert s.get_session('sess_17')['title'] == 'Before Upgrade'; s.close()",
          v17Db,
        ],
        { cwd: PYTHON_HOST_DIR, stdio: ["ignore", "pipe", "pipe"] },
      );
      let err17 = "";
      py17.stderr.on("data", (d) => {
        err17 += d.toString();
      });
      py17.once("error", rejectPy17);
      py17.once("close", (code) => {
        if (code !== 0) rejectPy17(new Error(`Python v17 reopen failed (${code}): ${err17}`));
        else resolvePy17();
      });
    });

    // 3. Preserve incompatible databases byte-for-byte unchanged without creating WAL/artifacts sidecars.
    const incompatibleCases = [
      {
        name: "future-v22",
        sql: "CREATE TABLE sessions (id TEXT PRIMARY KEY); PRAGMA user_version = 22;",
        match: /newer/,
      },
      {
        name: "negative-version",
        sql: "CREATE TABLE sessions (id TEXT PRIMARY KEY); PRAGMA user_version = -1;",
        match: /supported Python Host schema/,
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
        match: /newer|supported Python Host schema/,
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

test("Python vs Node concurrent ownership race on shared endpoint/DB plus bidirectional clean and SIGKILL crash recovery", {
  skip: !existsSync(PYTHON_BIN),
}, async () => {
  const dir = makeTempDir("nh-race-");
  const spawned = [];
  try {
    const hostDir = join(dir, "python-host");
    const workspace = join(dir, "workspace");
    mkdirSync(hostDir, { mode: 0o700 });
    mkdirSync(workspace, { mode: 0o700 });

    const socketPath = join(hostDir, "host.sock");
    const dbPath = join(hostDir, "host.sqlite");

    // Pre-create hostDir cleanly, then race both implementations against the exact same DB/socket target.
    const tokenA = "a".repeat(64);
    const tokenB = "b".repeat(64);
    const pyProc = spawnHostChild("python", { socketPath, dbPath, authToken: tokenA });
    const nodeProc = spawnHostChild("node", { socketPath, dbPath, authToken: tokenB });
    spawned.push(pyProc, nodeProc);

    const results = await Promise.all([pyProc.startPromise, nodeProc.startPromise]);
    const winners = results.filter((r) => r.ok);
    const losers = results.filter((r) => !r.ok);
    assert.equal(winners.length, 1, `expected exactly 1 winner, got ${JSON.stringify(results)}`);
    assert.equal(losers.length, 1);
    assert.equal(lstatSync(socketPath).isSocket(), true);

    const winner = winners[0];
    const winnerToken = winner.kind === "python" ? tokenA : tokenB;
    const secondKind = winner.kind === "python" ? "node" : "python";
    const thirdKind = winner.kind;

    const winnerClient = createRawHostClient(socketPath);
    let sessionOne;
    try {
      const health = await callRpc(winnerClient, "Health", {}, winnerToken);
      assert.equal(health.status, "SERVING");
      sessionOne = await callRpc(
        winnerClient,
        "CreateSession",
        {
          projectRoot: workspace,
          title: `Owned by ${winner.kind}`,
          idempotencyKey: "race-winner-key",
        },
        winnerToken,
      );
      assert.ok(sessionOne.id.startsWith("sess_"));
    } finally {
      winnerClient.close();
      await winner.stop("SIGTERM");
    }

    // Exercise SIGTERM handover -> SIGKILL crash recovery -> opposite-direction SIGKILL crash recovery.
    const tokenSecond = "c".repeat(64);
    const secondProc = spawnHostChild(secondKind, { socketPath, dbPath, authToken: tokenSecond });
    spawned.push(secondProc);
    const secondOutcome = await secondProc.startPromise;
    assert.equal(secondOutcome.ok, true, `takeover by ${secondKind} failed: ${secondOutcome.reason}`);

    const secondClient = createRawHostClient(socketPath);
    let sessionTwo;
    try {
      const recovered = await callRpc(secondClient, "GetSession", { sessionId: sessionOne.id }, tokenSecond);
      assert.equal(recovered.title, `Owned by ${winner.kind}`);

      sessionTwo = await callRpc(
        secondClient,
        "CreateSession",
        {
          projectRoot: workspace,
          title: `Before first crash by ${secondKind}`,
          idempotencyKey: "crash-key-1",
        },
        tokenSecond,
      );
    } finally {
      secondClient.close();
    }

    secondProc.kill("SIGKILL");
    await secondProc.exitPromise;

    const tokenThird = "d".repeat(64);
    const thirdProc = spawnHostChild(thirdKind, { socketPath, dbPath, authToken: tokenThird });
    spawned.push(thirdProc);
    const thirdOutcome = await thirdProc.startPromise;
    assert.equal(thirdOutcome.ok, true, `first crash recovery by ${thirdKind} failed: ${thirdOutcome.reason}`);
    const thirdClient = createRawHostClient(socketPath);
    let sessionThree;
    try {
      const r1 = await callRpc(thirdClient, "GetSession", { sessionId: sessionOne.id }, tokenThird);
      const r2 = await callRpc(thirdClient, "GetSession", { sessionId: sessionTwo.id }, tokenThird);
      assert.equal(r1.title, `Owned by ${winner.kind}`);
      assert.equal(r2.title, `Before first crash by ${secondKind}`);
      sessionThree = await callRpc(
        thirdClient,
        "CreateSession",
        {
          projectRoot: workspace,
          title: `Before second crash by ${thirdKind}`,
          idempotencyKey: "crash-key-2",
        },
        tokenThird,
      );
    } finally {
      thirdClient.close();
    }

    // Reverse SIGKILL direction: crash thirdKind abruptly and recover with secondKind over stale socket + existing DB.
    thirdProc.kill("SIGKILL");
    await thirdProc.exitPromise;

    const tokenFourth = "f".repeat(64);
    const fourthProc = spawnHostChild(secondKind, { socketPath, dbPath, authToken: tokenFourth });
    spawned.push(fourthProc);
    const fourthOutcome = await fourthProc.startPromise;
    assert.equal(fourthOutcome.ok, true, `reverse crash recovery by ${secondKind} failed: ${fourthOutcome.reason}`);
    const fourthClient = createRawHostClient(socketPath);
    try {
      const r1 = await callRpc(fourthClient, "GetSession", { sessionId: sessionOne.id }, tokenFourth);
      const r2 = await callRpc(fourthClient, "GetSession", { sessionId: sessionTwo.id }, tokenFourth);
      const r3 = await callRpc(fourthClient, "GetSession", { sessionId: sessionThree.id }, tokenFourth);
      assert.equal(r1.title, `Owned by ${winner.kind}`);
      assert.equal(r2.title, `Before first crash by ${secondKind}`);
      assert.equal(r3.title, `Before second crash by ${thirdKind}`);
    } finally {
      fourthClient.close();
      await fourthOutcome.stop("SIGTERM");
    }
  } finally {
    for (const childHandle of spawned) {
      childHandle.kill("SIGKILL");
      await childHandle.exitPromise.catch(() => {});
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("backup stopped fixture, write Session with Node Host, reopen in Python without restoring stale backup", {
  skip: !existsSync(PYTHON_BIN),
}, async () => {
  const dir = makeTempDir("nh-rollback-roundtrip-");
  try {
    const workspace = join(dir, "workspace");
    const hostDir = join(dir, "python-host");
    const backupDir = join(dir, "python-host-backup");
    mkdirSync(workspace, { mode: 0o700 });
    mkdirSync(hostDir, { mode: 0o700 });
    const socketPath = join(hostDir, "host.sock");
    const dbPath = join(hostDir, "host.sqlite");

    // 1. Seed fixture profile with Python Host, stop cleanly, and take a static backup snapshot.
    const pyTok1 = "1".repeat(64);
    const py1 = spawnHostChild("python", { socketPath, dbPath, authToken: pyTok1 });
    const py1Res = await py1.startPromise;
    assert.equal(py1Res.ok, true, py1Res.reason);
    const pyClient1 = createRawHostClient(socketPath);
    let preSession;
    let preSecond;
    try {
      preSession = await callRpc(
        pyClient1,
        "CreateSession",
        {
          projectRoot: workspace,
          title: "Original Python Session",
          idempotencyKey: "pre-create-1",
        },
        pyTok1,
      );
      preSecond = await callRpc(
        pyClient1,
        "CreateSession",
        {
          projectRoot: workspace,
          title: "Untouched Python Session",
          idempotencyKey: "pre-create-2",
        },
        pyTok1,
      );
    } finally {
      pyClient1.close();
      await py1Res.stop("SIGTERM");
    }

    cpSync(hostDir, backupDir, { recursive: true });
    assert.equal(existsSync(join(backupDir, "host.sqlite")), true);

    // 2. Open with Node Host, create a new keyed Session + rename preSession, and shut down cleanly.
    const nodeTok = "2".repeat(64);
    const nodeHost = await startNodeHostServer({
      socketPath,
      dbPath,
      authToken: nodeTok,
      protoPath: PROTO_PATH,
    });
    const nodeClient = createRawHostClient(socketPath);
    let nodeCreated;
    try {
      const replayPre = await callRpc(
        nodeClient,
        "CreateSession",
        {
          projectRoot: workspace,
          title: "Original Python Session",
          idempotencyKey: "pre-create-1",
        },
        nodeTok,
      );
      assert.equal(replayPre.id, preSession.id);

      await callRpc(
        nodeClient,
        "RenameSession",
        {
          sessionId: preSession.id,
          title: "Updated Under Node Host",
          idempotencyKey: "node-rename-pre",
        },
        nodeTok,
      );

      nodeCreated = await callRpc(
        nodeClient,
        "CreateSession",
        {
          projectRoot: workspace,
          title: "Node Added \u4e2d\u6587 Session",
          idempotencyKey: "node-create-key",
        },
        nodeTok,
      );
      assert.ok(nodeCreated.id.startsWith("sess_"));
    } finally {
      nodeClient.close();
      await nodeHost.stop();
    }

    // 3. Reopen the live profile (NOT the backup) with Python Host and verify all pre-existing + new records.
    const pyTok2 = "3".repeat(64);
    const py2 = spawnHostChild("python", { socketPath, dbPath, authToken: pyTok2 });
    const py2Res = await py2.startPromise;
    assert.equal(py2Res.ok, true, py2Res.reason);
    const pyClient2 = createRawHostClient(socketPath);
    try {
      const recoveredPre = await callRpc(pyClient2, "GetSession", { sessionId: preSession.id }, pyTok2);
      const recoveredUntouched = await callRpc(pyClient2, "GetSession", { sessionId: preSecond.id }, pyTok2);
      const recoveredNode = await callRpc(pyClient2, "GetSession", { sessionId: nodeCreated.id }, pyTok2);

      assert.equal(recoveredPre.title, "Updated Under Node Host");
      assert.equal(recoveredPre.createdAtMs, preSession.createdAtMs);
      assert.equal(recoveredPre.projectRoot, preSession.projectRoot);
      assert.equal(recoveredUntouched.title, "Untouched Python Session");
      assert.equal(recoveredNode.title, "Node Added \u4e2d\u6587 Session");

      const replayedByPython = await callRpc(
        pyClient2,
        "CreateSession",
        {
          projectRoot: workspace,
          title: "Node Added \u4e2d\u6587 Session",
          idempotencyKey: "node-create-key",
        },
        pyTok2,
      );
      assert.equal(replayedByPython.id, nodeCreated.id);

      const replayedRenameByPython = await callRpc(
        pyClient2,
        "RenameSession",
        {
          sessionId: preSession.id,
          title: "Updated Under Node Host",
          idempotencyKey: "node-rename-pre",
        },
        pyTok2,
      );
      assert.equal(replayedRenameByPython.title, "Updated Under Node Host");

      const preSnapshot = await callRpc(
        pyClient2,
        "GetSnapshot",
        { sessionId: preSession.id, lastSeenRevision: 0, snapshotRevision: 0 },
        pyTok2,
      );
      assert.deepEqual(
        preSnapshot.events.map((e) => e.type),
        ["session.created", "session.renamed"],
      );

      const listRes = await callRpc(
        pyClient2,
        "ListSessions",
        { includeArchived: true, includeDeleted: false, projectRoot: "" },
        pyTok2,
      );
      const ids = new Set(listRes.sessions.map((s) => s.id));
      assert.equal(ids.has(preSession.id), true);
      assert.equal(ids.has(preSecond.id), true);
      assert.equal(ids.has(nodeCreated.id), true);

      // Verify the untouched backup still retains the pre-Node state (never overwritten or restored).
      const backupCheckDb = new DatabaseSync(join(backupDir, "host.sqlite"));
      const backupPreRow = backupCheckDb
        .prepare("SELECT title FROM sessions WHERE id = ?")
        .get(preSession.id);
      const backupNodeRow = backupCheckDb
        .prepare("SELECT id FROM sessions WHERE id = ?")
        .get(nodeCreated.id);
      backupCheckDb.close();
      assert.equal(backupPreRow.title, "Original Python Session");
      assert.equal(backupNodeRow, undefined);
    } finally {
      pyClient2.close();
      await py2Res.stop("SIGTERM");
    }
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
    assert.equal(asyncRes.resultJson, '{"flag":true,"kind":"async"}');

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
