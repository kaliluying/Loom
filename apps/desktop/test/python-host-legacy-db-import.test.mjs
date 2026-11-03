import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { assertLegacyHostDatabaseHandled, importLegacyHostDatabase, prepareLegacyHostDatabase } = await import("../electron/main/legacy-host-database.ts");

test("imports a consistent legacy SQLite snapshot only when the Python database is absent", (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-host-db-import-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  mkdirSync(join(dataDir, "python-host"));
  const legacyPath = join(dataDir, "pi.sqlite");
  const targetPath = join(dataDir, "python-host", "host.sqlite");
  const legacy = new DatabaseSync(legacyPath);
  legacy.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE providers(id TEXT); CREATE TABLE retained(value TEXT); INSERT INTO providers VALUES ('legacy'); INSERT INTO retained VALUES ('wal-value');");

  assert.equal(importLegacyHostDatabase(legacyPath, targetPath), true);
  const imported = new DatabaseSync(targetPath, { readOnly: true });
  assert.equal(imported.prepare("SELECT value FROM retained").get().value, "wal-value");
  imported.close();

  legacy.exec("DELETE FROM providers; INSERT INTO retained VALUES ('newer-legacy-data');");
  const existing = new DatabaseSync(targetPath);
  existing.exec("DELETE FROM providers;");
  existing.close();
  assert.equal(importLegacyHostDatabase(legacyPath, targetPath), false);
  const preserved = new DatabaseSync(targetPath, { readOnly: true });
  assert.equal(preserved.prepare("SELECT count(*) AS count FROM providers").get().count, 0);
  assert.equal(preserved.prepare("SELECT value FROM retained").get().value, "wal-value");
  preserved.close();
  legacy.close();
});

test("refuses to hide an unmigrated Rust database behind an existing Python database", (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-host-db-existing-target-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const legacyPath = join(dataDir, "pi.sqlite");
  const targetPath = join(dataDir, "python-host", "host.sqlite");
  mkdirSync(join(dataDir, "python-host"));

  const legacy = new DatabaseSync(legacyPath);
  legacy.exec("CREATE TABLE projects (id INTEGER PRIMARY KEY); CREATE TABLE sessions (id TEXT, project_id INTEGER); INSERT INTO projects VALUES (1);");
  legacy.close();
  const target = new DatabaseSync(targetPath);
  target.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY); CREATE TABLE migration_checkpoints (migration_id TEXT PRIMARY KEY, updated_at_ms INTEGER NOT NULL, completed INTEGER NOT NULL);");
  target.close();

  assert.throws(() => assertLegacyHostDatabaseHandled(legacyPath, targetPath), /both databases were preserved/);
  const preservedLegacy = new DatabaseSync(legacyPath, { readOnly: true });
  assert.equal(preservedLegacy.prepare("SELECT count(*) AS count FROM projects").get().count, 1);
  preservedLegacy.close();
});

test("allows the first imported Rust snapshot to reach the Python migration", (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-host-db-first-migration-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const legacyPath = join(dataDir, "pi.sqlite");
  const targetPath = join(dataDir, "python-host", "host.sqlite");
  mkdirSync(join(dataDir, "python-host"));

  const legacy = new DatabaseSync(legacyPath);
  legacy.exec("CREATE TABLE projects (id INTEGER PRIMARY KEY); CREATE TABLE sessions (id TEXT, project_id INTEGER); INSERT INTO projects VALUES (1);");
  legacy.close();

  assert.equal(prepareLegacyHostDatabase(legacyPath, targetPath), true);
  assert.doesNotThrow(() => {
    const imported = new DatabaseSync(targetPath, { readOnly: true });
    assert.equal(imported.prepare("SELECT count(*) AS count FROM projects").get().count, 1);
    imported.close();
  });
});

test("accepts an existing Python database with a completed Rust migration checkpoint", (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-host-db-migrated-target-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const legacyPath = join(dataDir, "pi.sqlite");
  const targetPath = join(dataDir, "python-host", "host.sqlite");
  mkdirSync(join(dataDir, "python-host"));

  const legacy = new DatabaseSync(legacyPath);
  legacy.exec("CREATE TABLE projects (id INTEGER PRIMARY KEY);");
  legacy.close();
  const target = new DatabaseSync(targetPath);
  target.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY); CREATE TABLE migration_checkpoints (migration_id TEXT PRIMARY KEY, updated_at_ms INTEGER NOT NULL, completed INTEGER NOT NULL); CREATE TABLE host_migrations (migration_id TEXT PRIMARY KEY, completed_at_ms INTEGER NOT NULL); INSERT INTO migration_checkpoints VALUES ('migration-1', 1, 1); INSERT INTO host_migrations VALUES ('rust-db-upgrade-v1', 1);");
  target.close();

  assert.doesNotThrow(() => assertLegacyHostDatabaseHandled(legacyPath, targetPath));
});

test("does not accept an old Rust schema as an already-migrated target", (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-host-db-old-target-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const legacyPath = join(dataDir, "pi.sqlite");
  const targetPath = join(dataDir, "python-host", "host.sqlite");
  mkdirSync(join(dataDir, "python-host"));

  const legacy = new DatabaseSync(legacyPath);
  legacy.exec("CREATE TABLE projects (id INTEGER PRIMARY KEY);");
  legacy.close();
  const target = new DatabaseSync(targetPath);
  target.exec("CREATE TABLE projects (id INTEGER PRIMARY KEY); CREATE TABLE sessions (id TEXT, project_id INTEGER);");
  target.close();

  assert.throws(() => assertLegacyHostDatabaseHandled(legacyPath, targetPath), /both databases were preserved/);
});

test("rejects a newer incomplete migration checkpoint and preserves both databases", (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-host-db-incomplete-target-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const legacyPath = join(dataDir, "pi.sqlite");
  const targetPath = join(dataDir, "python-host", "host.sqlite");
  mkdirSync(join(dataDir, "python-host"));

  const legacy = new DatabaseSync(legacyPath);
  legacy.exec("CREATE TABLE projects (id INTEGER PRIMARY KEY); INSERT INTO projects VALUES (1);");
  legacy.close();
  const target = new DatabaseSync(targetPath);
  target.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY);
    CREATE TABLE migration_checkpoints (migration_id TEXT PRIMARY KEY, updated_at_ms INTEGER NOT NULL, completed INTEGER NOT NULL);
    INSERT INTO migration_checkpoints VALUES ('old-complete', 1, 1), ('new-incomplete', 2, 0);`);
  target.close();

  assert.throws(() => assertLegacyHostDatabaseHandled(legacyPath, targetPath), /both databases were preserved/);
  for (const path of [legacyPath, targetPath]) {
    const preserved = new DatabaseSync(path, { readOnly: true });
    assert.equal(preserved.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table'").get().count > 0, true);
    preserved.close();
  }
});
