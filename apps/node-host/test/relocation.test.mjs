import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { relocateStorage } from "../dist/relocation.js";

async function profile(t) {
  const root = await mkdtemp(join(tmpdir(), "loom-node-relocation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "old");
  const destination = join(root, "copied");
  await Promise.all([mkdir(source), mkdir(destination)]);
  return { root, source, destination };
}
function createDatabase(path, oldRoot, malformedJson = false) {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE sessions (project_root TEXT);
    CREATE TABLE project_groups (primary_path TEXT, detached_paths_json TEXT);
    CREATE TABLE kv (ns TEXT, key TEXT, value_json TEXT, PRIMARY KEY (ns, key));
  `);
  const oldPath = join(oldRoot, "workspace");
  db.prepare("INSERT INTO sessions VALUES (?)").run(oldPath);
  db.prepare("INSERT INTO project_groups VALUES (?, ?)").run(oldPath, malformedJson ? "{" : JSON.stringify([oldPath]));
  db.prepare("INSERT INTO kv VALUES (?, ?, ?)").run("app", "currentProjectId", JSON.stringify(oldPath));
  db.close();
  return oldPath;
}

test("relocates existing SQLite paths and structured metadata in the copied profile", async (t) => {
  const value = await profile(t);
  const oldPath = join(value.source, "workspace");
  const sourceDatabase = join(value.source, "python-host", "host.sqlite");
  const database = join(value.destination, "python-host", "host.sqlite");
  await Promise.all([mkdir(join(value.source, "python-host")), mkdir(join(value.destination, "python-host"))]);
  createDatabase(sourceDatabase, value.source);
  createDatabase(database, value.source);
  await writeFile(join(value.destination, "session-message-outbox.json"), JSON.stringify([{
    message: { attachments: [{ ref: oldPath }] },
  }]));
  const fixturePath = join(dirname(fileURLToPath(import.meta.url)), "../../../packages/host-runtime/src/fixtures/binary-storage.json");
  const binaryFixture = JSON.parse(await readFile(fixturePath, "utf8"));
  binaryFixture.encoded.metadata.path = oldPath;
  await writeFile(join(value.destination, "session-message-outbox.dead-letter.json"), JSON.stringify([binaryFixture.encoded]));
  const sourceBytes = await readFile(sourceDatabase);

  await relocateStorage(value.source, value.destination);

  const db = new DatabaseSync(database);
  const newPath = join(value.destination, "workspace");
  assert.equal(db.prepare("SELECT project_root FROM sessions").get().project_root, newPath);
  assert.deepEqual(JSON.parse(db.prepare("SELECT detached_paths_json FROM project_groups").get().detached_paths_json), [newPath]);
  assert.equal(JSON.parse(db.prepare("SELECT value_json FROM kv WHERE ns='app'").get().value_json), newPath);
  db.close();
  assert.deepEqual(await readFile(sourceDatabase), sourceBytes);
  assert.equal(JSON.parse(await readFile(join(value.destination, "session-message-outbox.json"), "utf8"))[0].message.attachments[0].ref, newPath);
  const movedBinary = JSON.parse(await readFile(join(value.destination, "session-message-outbox.dead-letter.json"), "utf8"))[0];
  assert.equal(movedBinary.metadata.path, newPath);
  assert.deepEqual(movedBinary.binaryStorage.data, ["A/B="]);
});

test("rolls back all SQLite rewrites when a later JSON row is invalid", async (t) => {
  const value = await profile(t);
  await mkdir(join(value.destination, "python-host"));
  const database = join(value.destination, "python-host", "host.sqlite");
  createDatabase(database, value.source, true);
  const before = await readFile(database);

  await assert.rejects(relocateStorage(value.source, value.destination), /invalid relocation JSON in project_groups.detached_paths_json/);

  const db = new DatabaseSync(database);
  assert.equal(db.prepare("SELECT project_root FROM sessions").get().project_root, join(value.source, "workspace"));
  db.close();
  assert.deepEqual(await readFile(database), before);
});

test("standalone relocation entrypoint reports invalid arguments and exits successfully after relocation", async (t) => {
  const value = await profile(t);
  await mkdir(join(value.destination, "python-host"));
  const database = join(value.destination, "python-host", "host.sqlite");
  createDatabase(database, value.source);
  const entrypoint = join(dirname(fileURLToPath(import.meta.url)), "../dist/relocation-entry.js");

  const invalid = spawnSync(process.execPath, [entrypoint], { encoding: "utf8" });
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /usage: node-host-relocation/);
  const result = spawnSync(process.execPath, [entrypoint, value.source, value.destination], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);

  const db = new DatabaseSync(database);
  assert.equal(db.prepare("SELECT project_root FROM sessions").get().project_root, join(value.destination, "workspace"));
  db.close();
});
