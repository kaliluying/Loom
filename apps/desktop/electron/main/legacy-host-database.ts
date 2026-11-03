import { randomBytes } from "node:crypto";
import { existsSync, linkSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";

export function importLegacyHostDatabase(sourcePath: string, targetPath: string): boolean {
  if (!existsSync(sourcePath) || existsSync(targetPath)) return false;
  const temporaryPath = `${targetPath}.migration-${process.pid}-${randomBytes(8).toString("hex")}.tmp`;
  const req = createRequire(import.meta.url);
  const { DatabaseSync } = req("node:sqlite");
  try {
    const source = new DatabaseSync(sourcePath, { readOnly: true });
    try {
      source.exec(`VACUUM INTO '${temporaryPath.replaceAll("'", "''")}'`);
    } finally {
      source.close();
    }
    try {
      linkSync(temporaryPath, targetPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  } finally {
    try { unlinkSync(temporaryPath); } catch {}
  }
}

export function prepareLegacyHostDatabase(sourcePath: string, targetPath: string): boolean {
  const imported = importLegacyHostDatabase(sourcePath, targetPath);
  if (!imported) assertLegacyHostDatabaseHandled(sourcePath, targetPath);
  return imported;
}

export function assertLegacyHostDatabaseHandled(sourcePath: string, targetPath: string): void {
  if (!existsSync(sourcePath) || !existsSync(targetPath)) return;
  const req = createRequire(import.meta.url);
  const { DatabaseSync } = req("node:sqlite");
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  let rustSource = false;
  try {
    const tables = new Set(source.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    ).all().map((row: { name: string }) => row.name));
    rustSource = tables.has("projects");
    if (!rustSource && tables.has("sessions")) {
      rustSource = source.prepare("PRAGMA table_info(sessions)").all()
        .some((column: { name: string }) => column.name === "project_id");
    }
  } finally {
    source.close();
  }
  if (!rustSource) return;

  const target = new DatabaseSync(targetPath, { readOnly: true });
  try {
    const tables = new Set(target.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    ).all().map((row: { name: string }) => row.name));
    const checkpointCompleted = tables.has("migration_checkpoints") && target.prepare(
      "SELECT completed FROM migration_checkpoints ORDER BY updated_at_ms DESC LIMIT 1",
    ).get()?.completed === 1;
    const migrationRecorded = tables.has("host_migrations") && target.prepare(
      "SELECT 1 FROM host_migrations WHERE migration_id = 'rust-db-upgrade-v1' LIMIT 1",
    ).get() !== undefined;
    if (checkpointCompleted && migrationRecorded) return;
  } finally {
    target.close();
  }
  throw new Error("Legacy Rust Host data is present but no completed Python Host migration was found; both databases were preserved.");
}
