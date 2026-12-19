import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { InvalidArgumentError } from "./errors.js";
import { canonicalDataDir } from "./path-safety.js";
import { parseStrictJson, canonicalJsonStringify } from "./json.js";
import { readStringField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { ensureActiveSession } from "./sessions.js";
import { readNumber, readString, type NodeHostStore } from "./store.js";

const MAX_FRAGMENT_BYTES = 2 * 1024 * 1024;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const FILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.html$/;

function resolveDesktopDataDir(store: NodeHostStore): string {
  const configured = process.env.LOOM_DATA_DIR?.trim();
  return configured ? resolve(configured) : canonicalDataDir(store);
}

function missingFragment(): { ok: false; code: "not-found" } {
  return { ok: false, code: "not-found" };
}

function readFragment(store: NodeHostStore, sessionId: string, fileName: string): Record<string, unknown> {
  let dataDir: string;
  try {
    dataDir = realpathSync(resolveDesktopDataDir(store));
  } catch {
    return missingFragment();
  }
  let directory = join(dataDir, "visualizations");
  for (const part of [sessionId]) {
    const info = (() => {
      try {
        return lstatSync(directory);
      } catch {
        return null;
      }
    })();
    if (!info || info.isSymbolicLink() || !info.isDirectory()) return missingFragment();
    directory = join(directory, part);
  }
  const sessionDirectory = (() => {
    try {
      return lstatSync(directory);
    } catch {
      return null;
    }
  })();
  if (!sessionDirectory || sessionDirectory.isSymbolicLink() || !sessionDirectory.isDirectory()) {
    return missingFragment();
  }
  const target = join(directory, fileName);
  let fd: number;
  try {
    fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return missingFragment();
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return missingFragment();
    if (info.size > MAX_FRAGMENT_BYTES) return { ok: false, code: "too-large" };
    const data = readFileSync(fd);
    if (data.length > MAX_FRAGMENT_BYTES) return { ok: false, code: "too-large" };
    return { ok: true, base64: data.toString("base64") };
  } finally {
    closeSync(fd);
  }
}

function getTodos(store: NodeHostStore, sessionId: string): Record<string, unknown> {
  ensureActiveSession(store, sessionId);
  const row = store.queryOne(
    "SELECT revision, updated_at, todos_json FROM todo_snapshots WHERE session_id = ?",
    sessionId,
  );
  if (!row) return { sessionId, todos: [], revision: 0, updatedAt: 0 };
  return {
    sessionId,
    todos: parseStrictJson(readString(row, "todos_json")),
    revision: readNumber(row, "revision"),
    updatedAt: readNumber(row, "updated_at"),
  };
}

function resolvePermission(store: NodeHostStore, requestId: string, decision: string): { ok: true } {
  if (!requestId || !["allow-once", "allow-session", "deny"].includes(decision)) {
    throw new InvalidArgumentError("invalid permission resolution");
  }
  store.withImmediateTransaction(() => {
    store.db
      .prepare("INSERT OR REPLACE INTO kv (ns, key, value_json, updated_at) VALUES (?, ?, ?, ?)")
      .run(
        "permissions",
        requestId,
        canonicalJsonStringify({ decision, resolvedAt: store.nowMs() }),
        store.nowMs(),
      );
  });
  return { ok: true };
}

export const registerDesktopParityModule: HostControlModule = (registry, context) => {
  registry.registerDesktopMethod("permissions.resolve", (params) =>
    resolvePermission(
      context.store,
      readStringField(params, "requestId"),
      readStringField(params, "decision") || "deny",
    ),
  );
  registry.registerDesktopMethod("todos.get", (params) =>
    getTodos(context.store, readStringField(params, "sessionId")),
  );
  registry.registerDesktopMethod("visualizations.readFragment", (params) => {
    const sessionId = readStringField(params, "sessionId");
    const fileName = readStringField(params, "fileName");
    if (!SESSION_ID_PATTERN.test(sessionId) || !FILE_NAME_PATTERN.test(fileName) || fileName.includes("..")) {
      throw new InvalidArgumentError("invalid visualization read parameters");
    }
    return readFragment(context.store, sessionId, fileName);
  });
};
