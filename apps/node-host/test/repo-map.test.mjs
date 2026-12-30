import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  NodeHostStore,
  buildRepoMap,
  detectLanguage,
  disposeRepoMapIndex,
  extractFileSymbols,
  getOrBuildRepoMapIndex,
  invalidateRepoMapIndex,
  searchSymbols,
} from "../dist/index.js";
import { beginTurn } from "../dist/turns.js";
import { createSession } from "../dist/sessions.js";
import {
  disposeWorkspaceSearchIndex,
  executeWorkspaceSearch,
  invalidateWorkspaceSearchIndex,
} from "../dist/workspace-search.js";

function setupTempRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), "nh-repo-map-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

function setupAuthorizedSession(projectRoot) {
  const dbPath = join(mkdtempSync(join(tmpdir(), "nh-repo-map-db-")), "host.sqlite");
  const store = new NodeHostStore(dbPath);
  const session = createSession(store, {
    projectRoot,
    title: "repo-map",
    mode: "agent",
    idempotencyKey: "s-idem-1",
  });
  store.db
    .prepare(
      "INSERT INTO capability_grants(id,session_id,project_root,capability,capability_class,revoked,created_at_ms) VALUES(?,?,?,?,?,0,?)",
    )
    .run("g1", session.id, projectRoot, "read", "workspace.read", Date.now());
  const turn = beginTurn(store, {
    sessionId: session.id,
    turnId: "t1",
    runtimeGeneration: 1,
    owner: "runtime-a",
    idempotencyKey: "idem-1",
    prompt: "inspect repo",
  });
  return {
    store,
    dbDir: join(dbPath, ".."),
    lease: {
      sessionId: session.id,
      turnId: turn.turnId,
      runtimeGeneration: turn.runtimeGeneration,
      owner: "runtime-a",
      leaseToken: turn.leaseToken,
      principal: "agent-runtime",
    },
  };
}

test("detectLanguage recognizes all supported extensions", () => {
  assert.equal(detectLanguage("src/index.ts"), "typescript");
  assert.equal(detectLanguage("src/app.tsx"), "typescript");
  assert.equal(detectLanguage("lib/util.mjs"), "javascript");
  assert.equal(detectLanguage("scripts/run.py"), "python");
  assert.equal(detectLanguage("cmd/server.go"), "go");
  assert.equal(detectLanguage("src/lib.rs"), "rust");
  assert.equal(detectLanguage("Main.java"), "java");
  assert.equal(detectLanguage("App.kt"), "kotlin");
  assert.equal(detectLanguage("include/core.h"), "c");
  assert.equal(detectLanguage("src/engine.cpp"), "cpp");
  assert.equal(detectLanguage("README.md"), null);
});

test("extractFileSymbols extracts accurate TS/JS symbols, methods, and imports while ignoring comments", () => {
  const source = `
// export class FakeCommentClass {}
/*
export function fakeBlockCommentFn() {}
*/
import { helper } from "./helper.js";
export { reexported } from "./reexport.js";

export interface RepoConfig {
  root: string;
}

export type SymbolFilter = "all" | "exported";

export enum Mode {
  Fast,
  Full,
}

export class Indexer {
  public async build(root: string): Promise<void> {
    if (root) {
      return;
    }
  }
  private secret() {}
}

export async function runSearch(query: string): Promise<string[]> {
  return [query];
}

export const formatLine = (line: number): string => String(line);
`;
  const result = extractFileSymbols("src/indexer.ts", source);
  assert.equal(result.language, "typescript");
  assert.deepEqual(result.imports, ["./helper.js", "./reexport.js"]);

  const names = result.symbols.map((s) => `${s.kind}:${s.name}:${s.exported}`);
  assert.ok(names.includes("interface:RepoConfig:true"));
  assert.ok(names.includes("type:SymbolFilter:true"));
  assert.ok(names.includes("enum:Mode:true"));
  assert.ok(names.includes("class:Indexer:true"));
  assert.ok(names.includes("method:build:true"));
  assert.ok(names.includes("method:secret:false"));
  assert.ok(names.includes("function:runSearch:true"));
  assert.ok(names.includes("function:formatLine:true"));
  assert.ok(!names.some((n) => n.includes("FakeCommentClass")));
  assert.ok(!names.some((n) => n.includes("fakeBlockCommentFn")));
  assert.ok(!names.some((n) => n.includes("if")));
});

test("extractFileSymbols handles Python, Go, Rust, Java/Kotlin, and C/C++", () => {
  const py = extractFileSymbols(
    "app/service.py",
    `
from .utils import load
class Worker:
    def __init__(self, name):
        pass
    def run(self):
        pass
    def _internal(self):
        pass
async def start_all():
    pass
`,
  );
  assert.deepEqual(py.imports, [".utils"]);
  assert.ok(py.symbols.some((s) => s.kind === "class" && s.name === "Worker" && s.exported));
  assert.ok(py.symbols.some((s) => s.kind === "method" && s.name === "run" && s.container === "Worker"));
  assert.ok(py.symbols.some((s) => s.kind === "method" && s.name === "_internal" && !s.exported));
  assert.ok(py.symbols.some((s) => s.kind === "function" && s.name === "start_all"));

  const go = extractFileSymbols(
    "pkg/server.go",
    `
package server
import (
  "context"
  "net/http"
)
type Server struct {
  addr string
}
type Handler interface {
  ServeHTTP()
}
func NewServer(addr string) *Server {
  return nil
}
func (s *Server) Start(ctx context.Context) error {
  return nil
}
func helper() {}
`,
  );
  assert.deepEqual(go.imports, ["context", "net/http"]);
  assert.ok(go.symbols.some((s) => s.kind === "struct" && s.name === "Server" && s.exported));
  assert.ok(go.symbols.some((s) => s.kind === "interface" && s.name === "Handler" && s.exported));
  assert.ok(go.symbols.some((s) => s.kind === "function" && s.name === "NewServer" && s.exported));
  assert.ok(go.symbols.some((s) => s.kind === "method" && s.name === "Start" && s.container === "Server"));
  assert.ok(go.symbols.some((s) => s.kind === "function" && s.name === "helper" && !s.exported));

  const rs = extractFileSymbols(
    "src/engine.rs",
    `
pub mod parser;
pub struct Engine {
    pub count: usize,
}
pub trait Runner {
    fn execute(&self);
}
impl Runner for Engine {
    pub fn execute(&self) {
    }
}
pub async fn create_engine() -> Engine {
    Engine { count: 0 }
}
`,
  );
  assert.deepEqual(rs.imports, ["parser"]);
  assert.ok(rs.symbols.some((s) => s.kind === "struct" && s.name === "Engine" && s.exported));
  assert.ok(rs.symbols.some((s) => s.kind === "trait" && s.name === "Runner" && s.exported));
  assert.ok(rs.symbols.some((s) => s.kind === "impl" && s.name === "Engine"));
  assert.ok(rs.symbols.some((s) => s.kind === "method" && s.name === "execute" && s.container === "Engine"));
  assert.ok(rs.symbols.some((s) => s.kind === "function" && s.name === "create_engine" && s.exported));

  const kt = extractFileSymbols(
    "App.kt",
    `
import kotlin.collections.List
data class User(val id: String)
suspend fun fetchUser(id: String): User {
}
`,
  );
  assert.ok(kt.symbols.some((s) => s.kind === "class" && s.name === "User"));
  assert.ok(kt.symbols.some((s) => s.kind === "function" && s.name === "fetchUser"));

  const cpp = extractFileSymbols(
    "engine.cpp",
    `
#include "engine.h"
namespace loom {
struct Frame {};
int processFrame(int id) {
  return id;
}
}
`,
  );
  assert.deepEqual(cpp.imports, ["engine.h"]);
  assert.ok(cpp.symbols.some((s) => s.kind === "namespace" && s.name === "loom"));
  assert.ok(cpp.symbols.some((s) => s.kind === "struct" && s.name === "Frame"));
  assert.ok(cpp.symbols.some((s) => s.kind === "function" && s.name === "processFrame"));
});

test("incremental repo map index reuses unchanged files and re-parses only modified ones", async () => {
  const dir = setupTempRepo({
    "src/core.ts": "export class CoreEngine {}\n",
    "src/a.ts": 'import { CoreEngine } from "./core.js";\nexport function runA() { return new CoreEngine(); }\n',
    "src/b.ts": 'import { CoreEngine } from "./core.js";\nexport function runB() { return new CoreEngine(); }\n',
    "src/leaf.ts": "export function leafFn() {}\n",
  });
  try {
    invalidateWorkspaceSearchIndex(dir);
    invalidateRepoMapIndex(dir);

    const cold = await getOrBuildRepoMapIndex({
      canonicalRoot: dir,
      ignoreDefaults: true,
      deadline: Date.now() + 5000,
    });
    assert.equal(cold.stats.fileCount, 4);
    assert.equal(cold.stats.parsedFiles, 4);
    assert.equal(cold.stats.reusedFiles, 0);
    assert.equal(cold.inboundRefs.get("src/core.ts"), 2);

    const warm = await getOrBuildRepoMapIndex({
      canonicalRoot: dir,
      ignoreDefaults: true,
      deadline: Date.now() + 5000,
    });
    assert.equal(warm.stats.parsedFiles, 0);
    assert.equal(warm.stats.reusedFiles, 4);

    // Modify one file and bump mtime so incremental check detects change
    const leafPath = join(dir, "src/leaf.ts");
    writeFileSync(leafPath, "export function leafFn() {}\nexport function newLeafFn() {}\n", "utf8");
    const future = new Date(Date.now() + 5000);
    utimesSync(leafPath, future, future);
    invalidateWorkspaceSearchIndex(dir);

    const updated = await getOrBuildRepoMapIndex({
      canonicalRoot: dir,
      ignoreDefaults: true,
      deadline: Date.now() + 5000,
    });
    assert.equal(updated.stats.parsedFiles, 1);
    assert.equal(updated.stats.reusedFiles, 3);

    const map = buildRepoMap(updated, {
      canonicalRoot: dir,
      canonicalStart: dir,
      maxChars: 500,
    });
    assert.ok(map.text.length <= 500);
    assert.ok(map.text.startsWith("src/core.ts (refs: 2)"), `expected core.ts ranked first, got:\n${map.text}`);

    const search = searchSymbols(updated, {
      canonicalRoot: dir,
      canonicalStart: dir,
      query: "Leaf",
    });
    assert.ok(search.matches.some((m) => m.name === "newLeafFn"));
    assert.ok(search.matches.some((m) => m.name === "leafFn"));
  } finally {
    disposeRepoMapIndex();
    disposeWorkspaceSearchIndex();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("executeWorkspaceSearch supports RepoMap and SymbolSearch with security boundaries", async () => {
  const outside = setupTempRepo({ "secret.ts": "export class OutsideSecret {}\n" });
  const repo = setupTempRepo({
    "src/store.ts": "export class NodeHostStore {}\n",
    "src/pool.ts": "export class AdaptiveSubagentPool {}\n",
    ".env": "SECRET_TOKEN=export class EnvSecret {}\n",
  });
  symlinkSync(join(outside, "secret.ts"), join(repo, "src/escape.ts"));
  const { store, dbDir, lease } = setupAuthorizedSession(repo);
  try {
    const mapRes = await executeWorkspaceSearch(store, {
      ...lease,
      toolName: "RepoMap",
      argsJson: JSON.stringify({ maxChars: 2000, focusFiles: ["src/pool.ts"] }),
    });
    assert.equal(mapRes.status, "succeeded");
    const mapText = mapRes.content[0].text;
    assert.ok(mapText.includes("src/pool.ts"));
    assert.ok(mapText.includes("AdaptiveSubagentPool"));
    assert.ok(!mapText.includes(".env"));
    assert.ok(!mapText.includes("OutsideSecret"));

    const symRes = await executeWorkspaceSearch(store, {
      ...lease,
      toolName: "SymbolSearch",
      argsJson: JSON.stringify({ query: "NodeHost", kind: "class" }),
    });
    assert.equal(symRes.status, "succeeded");
    assert.equal(symRes.matches[0].name, "NodeHostStore");
    assert.equal(symRes.matches[0].path, "src/store.ts");

    await assert.rejects(
      () =>
        executeWorkspaceSearch(store, {
          ...lease,
          toolName: "SymbolSearch",
          argsJson: JSON.stringify({ query: "" }),
        }),
      /query required/i,
    );

    await assert.rejects(
      () =>
        executeWorkspaceSearch(store, {
          ...lease,
          toolName: "RepoMap",
          argsJson: JSON.stringify({ path: "../outside" }),
        }),
      /escapes workspace/i,
    );

    await assert.rejects(
      () =>
        executeWorkspaceSearch(store, {
          ...lease,
          toolName: "SymbolSearch",
          argsJson: JSON.stringify({ query: "foo", path: ".env" }),
        }),
    );
  } finally {
    store.close();
    disposeRepoMapIndex();
    disposeWorkspaceSearchIndex();
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
    rmSync(dbDir, { recursive: true, force: true });
  }
});
