import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import {
  InvalidArgumentError,
  NodeHostStore,
  WorktreeError,
  copyWorktreeIncludes,
  createSession,
  deleteSession,
  recoverOrphanedWorktrees,
  removeWorktreeRecord,
  startNodeHostServer,
} from "../dist/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PROTO_PATH = resolve(REPO_ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");
const PYTHON_BIN = resolve(REPO_ROOT, "apps/python-host/.venv/bin/python");
const PYTHON_HOST_DIR = resolve(REPO_ROOT, "apps/python-host");

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initRepo(repoDir, files = { "README.md": "base\n" }) {
  mkdirSync(repoDir, { recursive: true, mode: 0o700 });
  git(repoDir, "init", "-q", "-b", "main");
  git(repoDir, "config", "user.email", "test@example.invalid");
  git(repoDir, "config", "user.name", "Worktree Tests");
  for (const [relPath, content] of Object.entries(files)) {
    const target = join(repoDir, relPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  git(repoDir, "add", "-A");
  git(repoDir, "commit", "-q", "-m", "base");
  return realpathSync(repoDir);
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
    const deadline = new Date(Date.now() + 15_000);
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

async function expectGrpcError(promise, expectedCode, detailPattern) {
  let caught = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `expected gRPC error with code ${expectedCode}, but call succeeded`);
  assert.equal(caught.code, expectedCode, `expected ${expectedCode}, got ${caught.code}: ${caught.details}`);
  if (detailPattern) {
    assert.match(caught.details, detailPattern);
  }
  return caught;
}

async function startPythonHost({ socketPath, dbPath, authToken }) {
  const proc = spawn(
    PYTHON_BIN,
    ["-m", "pi_host.server", "--socket", socketPath, "--db", dbPath],
    {
      cwd: PYTHON_HOST_DIR,
      env: { ...process.env, GRPC_VERBOSITY: "ERROR" },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stderr = "";
  proc.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  await new Promise((resolveReady, rejectReady) => {
    let stdout = "";
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      rejectReady(new Error(`Python ready timeout: ${stderr}`));
    }, 10_000);
    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (stdout.includes("READY\n")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    proc.once("error", (err) => {
      clearTimeout(timer);
      rejectReady(err);
    });
    proc.once("close", (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Python exited ${code}: ${stderr}`));
    });
    proc.stdin.end(`${authToken}\n`);
  });
  return {
    stop() {
      return new Promise((resolveStop) => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
          resolveStop();
          return;
        }
        proc.once("close", () => resolveStop());
        proc.kill("SIGTERM");
        setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) {
            proc.kill("SIGKILL");
          }
        }, 2_000).unref();
      });
    },
  };
}

async function waitForSetupDone(client, meta, sessionId) {
  for (let i = 0; i < 60; i += 1) {
    const res = await callDesktopRpc(client, "worktree.setupLog", { sessionId }, meta);
    if (res.setupStatus !== "running") return res;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for setupLog on ${sessionId}`);
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function createReviewFixture({ dataDir, sessionId, snapshotId, messageId, relPath, beforeContent, afterContent, reversible = true, state = "active", metaSessionId = sessionId }) {
  const snapDir = join(dataDir, "review-changes", sessionId, snapshotId);
  mkdirSync(snapDir, { recursive: true });
  const beforeExists = beforeContent !== null;
  const afterExists = afterContent !== null;
  if (beforeExists) {
    writeFileSync(join(snapDir, "before"), beforeContent);
  }
  const meta = {
    version: 1,
    sessionId: metaSessionId,
    messageId,
    path: relPath,
    operation: beforeExists && !afterExists ? "delete" : beforeExists ? "edit" : "write",
    beforeExists,
    beforeHash: beforeExists ? sha256(Buffer.from(beforeContent)) : null,
    afterExists,
    afterHash: afterExists ? sha256(Buffer.from(afterContent)) : null,
    reversible,
    state,
  };
  writeFileSync(join(snapDir, "meta.json"), JSON.stringify(meta, null, 2));
  return snapDir;
}

function seedReviewMessage(dbPath, sessionId, turnId, messageId, snapshotId) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;");
  try {
    db.prepare(
      `INSERT INTO turns(
         id, session_id, runtime_generation, owner, lease_token,
         lease_expires_at_ms, status, created_at_ms, updated_at_ms
       ) VALUES (?, ?, 1, 'agent-runtime', ?, 9999999999999, 'completed', 1000, 1000)`,
    ).run(turnId, sessionId, `lease_${turnId}`);
    const message = {
      id: messageId,
      role: "tool",
      toolName: "Write",
      toolCallId: `tc_${snapshotId}`,
      toolStatus: "success",
      content: "Applied write",
      toolResult: {
        details: {
          review: {
            snapshotId,
            messageId,
            state: "active",
          },
        },
      },
    };
    db.prepare(
      "INSERT INTO turn_messages(turn_id, sequence, message_json, search_text, message_id) VALUES (?, 0, ?, ?, ?)",
    ).run(turnId, JSON.stringify(message), "applied write", messageId);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  } finally {
    db.close();
  }
}

test("worktree.probe, setupCommand, .worktreeinclude, port_base, setupLog, pendingWork, preview, and restart persistence", async () => {
  const dir = makeTempDir("nh-wt-probe-");
  const repo = initRepo(join(dir, "repo"), {
    "README.md": "base\n",
    ".gitignore": ".env\nignored-dir/\n",
    ".worktreeinclude": "# comment\n.env\nignored-dir/nested.txt\nmissing-optional.txt\n",
    "packages/sub/index.js": "export const x = 1;\n",
  });
  writeFileSync(join(repo, ".env"), "SECRET=abc\n", "utf8");
  mkdirSync(join(repo, "ignored-dir"), { recursive: true });
  writeFileSync(join(repo, "ignored-dir/nested.txt"), "nested-ok\n", "utf8");

  const repoAlias = join(dir, "repo-alias");
  symlinkSync(repo, repoAlias);

  const nonGitDir = join(dir, "plain");
  mkdirSync(nonGitDir, { mode: 0o700 });
  const plainFile = join(dir, "plain.txt");
  writeFileSync(plainFile, "hi\n", "utf8");
  const emptyRepo = join(dir, "empty-git");
  mkdirSync(emptyRepo, { mode: 0o700 });
  git(emptyRepo, "init", "-q", "-b", "main");
  const detachedRepo = initRepo(join(dir, "detached"));
  const detachedSha = git(detachedRepo, "rev-parse", "HEAD");
  git(detachedRepo, "checkout", "-q", detachedSha);
  const takenRepo = initRepo(join(dir, "taken"));
  git(takenRepo, "branch", "loom");

  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");
  let token = randomBytes(32).toString("hex");
  let host = null;
  let client = null;

  let s1;
  let s2;
  let sSub;
  let loc1;
  let preview1;
  try {
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    client = createRawHostClient(socketPath);
    let meta = authMeta(token);
    // Probe checks
    await expectGrpcError(
      callDesktopRpc(client, "worktree.probe", { projectPath: "   " }, meta),
      grpc.status.INVALID_ARGUMENT,
    );
    assert.deepEqual(
      await callDesktopRpc(client, "worktree.probe", { projectPath: nonGitDir }, meta),
      { available: false, errorCode: "WORKTREE_NOT_GIT", message: "the project is not inside a git working tree" },
    );
    assert.deepEqual(
      await callDesktopRpc(client, "worktree.probe", { projectPath: plainFile }, meta),
      { available: false, errorCode: "WORKTREE_NOT_GIT", message: "the project is not a directory" },
    );
    assert.deepEqual(
      await callDesktopRpc(client, "worktree.probe", { projectPath: emptyRepo }, meta),
      { available: false, errorCode: "WORKTREE_NO_COMMITS", message: "the repository has no commits yet" },
    );
    assert.deepEqual(
      await callDesktopRpc(client, "worktree.probe", { projectPath: detachedRepo }, meta),
      { available: false, errorCode: "WORKTREE_DETACHED_HEAD", message: "the project is on a detached HEAD" },
    );
    assert.deepEqual(
      await callDesktopRpc(client, "worktree.probe", { projectPath: takenRepo }, meta),
      { available: false, errorCode: "WORKTREE_BRANCH_NAMESPACE_TAKEN", message: "a branch named `loom` already exists" },
    );
    assert.deepEqual(
      await callDesktopRpc(client, "worktree.probe", { projectPath: repoAlias }, meta),
      { available: true, uncommittedChanges: false, branch: "main" },
    );
    const probeDirtyPath = join(repo, "uncommitted.txt");
    writeFileSync(probeDirtyPath, "dirty\n", "utf8");
    assert.deepEqual(
      await callDesktopRpc(client, "worktree.probe", { projectPath: repoAlias }, meta),
      { available: true, uncommittedChanges: true, branch: "main" },
    );
    rmSync(probeDirtyPath);

    // setupCommand.get / .set with canonical alias + validation
    assert.deepEqual(
      await callDesktopRpc(client, "worktree.setupCommand.get", { projectPath: repo }, meta),
      { command: null },
    );
    await expectGrpcError(
      callDesktopRpc(client, "worktree.setupCommand.set", { projectPath: repo, command: 42 }, meta),
      grpc.status.INVALID_ARGUMENT,
    );
    await expectGrpcError(
      callDesktopRpc(client, "worktree.setupCommand.get", { projectPath: join(dir, "missing") }, meta),
      grpc.status.INVALID_ARGUMENT,
    );
    assert.deepEqual(
      await callDesktopRpc(
        client,
        "worktree.setupCommand.set",
        { projectPath: repoAlias, command: '  printf "%s|%s|%s" "$PI_PROJECT_ROOT" "$PI_WORKTREE_ROOT" "$PI_PORT" > setup.out && echo setup-ok  ' },
        meta,
      ),
      { ok: true },
    );
    assert.deepEqual(
      await callDesktopRpc(client, "worktree.setupCommand.get", { projectPath: repo }, meta),
      { command: 'printf "%s|%s|%s" "$PI_PROJECT_ROOT" "$PI_WORKTREE_ROOT" "$PI_PORT" > setup.out && echo setup-ok' },
    );

    // Invalid .worktreeinclude rejects session creation and rolls back cleanly
    const badIncludeRepo = initRepo(join(dir, "bad-include"), {
      "README.md": "base\n",
      ".worktreeinclude": "../outside.txt\n",
    });
    await expectGrpcError(
      callRpc(client, "CreateSession", { projectRoot: badIncludeRepo, title: "bad", isolated: true }, meta),
      grpc.status.INVALID_ARGUMENT,
      /WORKTREE_INCLUDE_INVALID/,
    );
    assert.equal(git(badIncludeRepo, "branch", "--list").includes("loom/"), false);

    // Symlink in .worktreeinclude escaping repo also rejects cleanly
    const symEscapeRepo = initRepo(join(dir, "sym-include"), {
      "README.md": "base\n",
      ".worktreeinclude": "escape-link\n",
    });
    const outsideSecret = join(dir, "outside-secret.txt");
    writeFileSync(outsideSecret, "secret", "utf8");
    symlinkSync(outsideSecret, join(symEscapeRepo, "escape-link"));
    await expectGrpcError(
      callRpc(client, "CreateSession", { projectRoot: symEscapeRepo, title: "bad2", isolated: true }, meta),
      grpc.status.INVALID_ARGUMENT,
      /WORKTREE_INCLUDE_INVALID/,
    );

    // Create two isolated sessions and verify port_base + .worktreeinclude + setupLog
    s1 = await callRpc(client, "CreateSession", { projectRoot: repoAlias, title: "Iso One", isolated: true }, meta);
    const s1Wt = JSON.parse(s1.worktreeJson);
    assert.equal(s1Wt.status, "active");
    assert.ok(s1Wt.branch.startsWith("loom/"));
    loc1 = (await callDesktopRpc(client, "worktree.location", { sessionId: s1.id }, meta)).path;
    assert.equal(existsSync(loc1), true);
    assert.equal(readFileSync(join(loc1, ".env"), "utf8"), "SECRET=abc\n");
    assert.equal(readFileSync(join(loc1, "ignored-dir/nested.txt"), "utf8"), "nested-ok\n");

    const log1 = await waitForSetupDone(client, meta, s1.id);
    assert.equal(log1.setupStatus, "ok");
    assert.match(log1.log, /setup-ok/);
    assert.equal(readFileSync(join(loc1, "setup.out"), "utf8"), `${repo}|${loc1}|41000`);

    // Failing setup command records setupStatus = "failed"
    await callDesktopRpc(client, "worktree.setupCommand.set", { projectPath: repo, command: "echo boom >&2; exit 7" }, meta);
    s2 = await callRpc(client, "CreateSession", { projectRoot: repo, title: "Iso Two", isolated: true }, meta);
    const log2 = await waitForSetupDone(client, meta, s2.id);
    assert.equal(log2.setupStatus, "failed");
    assert.match(log2.log, /boom/);

    // Clear setupCommand and verify subdirectory project resolves prefix in worktree.location
    await callDesktopRpc(client, "worktree.setupCommand.set", { projectPath: repo, command: null }, meta);
    assert.deepEqual(
      await callDesktopRpc(client, "worktree.setupCommand.get", { projectPath: repo }, meta),
      { command: null },
    );
    sSub = await callRpc(
      client,
      "CreateSession",
      { projectRoot: join(repo, "packages/sub"), title: "Iso Sub", isolated: true },
      meta,
    );
    const subLoc = (await callDesktopRpc(client, "worktree.location", { sessionId: sSub.id }, meta)).path;
    assert.ok(subLoc.endsWith("/packages/sub") || subLoc.endsWith("\\packages\\sub"));
    assert.equal(readFileSync(join(subLoc, "index.js"), "utf8"), "export const x = 1;\n");

    // Verify port_base persistence in SQLite
    const db = new DatabaseSync(dbPath);
    let ports;
    try {
      ports = db.prepare("SELECT port_base FROM worktrees ORDER BY port_base ASC").all().map((r) => r.port_base);
    } finally {
      db.close();
    }
    assert.deepEqual(ports, [41000, 41010, 41020]);

    // Pending work & preview (committed + uncommitted + untracked)
    writeFileSync(join(loc1, "README.md"), "committed-change\n", "utf8");
    git(loc1, "add", "README.md");
    git(loc1, "commit", "-q", "-m", "commit one");
    writeFileSync(join(loc1, "extra.txt"), "untracked-v1\n", "utf8");
    const pending1 = await callDesktopRpc(client, "worktree.pendingWork", { sessionId: s1.id }, meta);
    assert.deepEqual(pending1, { unmergedCommits: 1, uncommittedChanges: true });

    preview1 = (await callDesktopRpc(client, "worktree.preview", { sessionId: s1.id }, meta)).preview;
    assert.equal(preview1.ownerBranch, "main");
    assert.equal(preview1.commits.length, 1);
    assert.equal(preview1.commits[0].subject, "commit one");
    assert.deepEqual(preview1.files, [
      { status: "M", path: "README.md", uncommitted: false },
      { status: "??", path: "extra.txt", uncommitted: true },
      { status: "??", path: "setup.out", uncommitted: true },
    ]);
    assert.equal(preview1.conflict, false);
    assert.equal(preview1.previewToken.length, 16);

    // Changing untracked content invalidates previewToken
    writeFileSync(join(loc1, "extra.txt"), "untracked-v2\n", "utf8");
    await expectGrpcError(
      callDesktopRpc(client, "worktree.merge", { sessionId: s1.id, previewToken: preview1.previewToken }, meta),
      grpc.status.FAILED_PRECONDITION,
      /WORKTREE_CHANGED_SINCE_PREVIEW/,
    );
    preview1 = (await callDesktopRpc(client, "worktree.preview", { sessionId: s1.id }, meta)).preview;

    // Non-isolated session error
    const plainSess = await callRpc(client, "CreateSession", { projectRoot: repo, title: "Plain" }, meta);
    await expectGrpcError(
      callDesktopRpc(client, "worktree.location", { sessionId: plainSess.id }, meta),
      grpc.status.FAILED_PRECONDITION,
      /WORKTREE_NOT_ISOLATED/,
    );

    // Persistence across Node Host restart
    client.close();
    await host.stop();
    token = randomBytes(32).toString("hex");
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    client = createRawHostClient(socketPath);
    meta = authMeta(token);

    assert.equal((await callDesktopRpc(client, "worktree.location", { sessionId: s1.id }, meta)).path, loc1);
    assert.deepEqual(await callDesktopRpc(client, "worktree.setupLog", { sessionId: s1.id }, meta), log1);
    assert.deepEqual(await callDesktopRpc(client, "worktree.pendingWork", { sessionId: s1.id }, meta), pending1);
    assert.deepEqual((await callDesktopRpc(client, "worktree.preview", { sessionId: s1.id }, meta)).preview, preview1);
  } finally {
    client?.close();
    await host?.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worktree.behind, behindAll, sync, and merge: clean merge, conflict handling, dirty project guard, and unrelated changes intact", async () => {
  const dir = makeTempDir("nh-wt-sync-");
  let host = null;
  let client = null;
  try {
    const repo = initRepo(join(dir, "repo"), {
      "shared.txt": "base\n",
      "keep.txt": "keep-original\n",
      "other.txt": "other-v1\n",
    });

    const socketPath = join(dir, "host.sock");
    const dbPath = join(dir, "host.sqlite");
    let token = randomBytes(32).toString("hex");
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    client = createRawHostClient(socketPath);
    let meta = authMeta(token);
    const sA = await callRpc(client, "CreateSession", { projectRoot: repo, title: "Session A", isolated: true }, meta);
    const sB = await callRpc(client, "CreateSession", { projectRoot: repo, title: "Session B", isolated: true }, meta);
    const sC = await callRpc(client, "CreateSession", { projectRoot: repo, title: "Session C", isolated: true }, meta);
    const sSoft = await callRpc(client, "CreateSession", { projectRoot: repo, title: "Deleted", isolated: true }, meta);

    const locA = (await callDesktopRpc(client, "worktree.location", { sessionId: sA.id }, meta)).path;
    const locB = (await callDesktopRpc(client, "worktree.location", { sessionId: sB.id }, meta)).path;
    const locC = (await callDesktopRpc(client, "worktree.location", { sessionId: sC.id }, meta)).path;

    // Nothing to merge check
    const emptyPreview = (await callDesktopRpc(client, "worktree.preview", { sessionId: sA.id }, meta)).preview;
    assert.deepEqual(
      await callDesktopRpc(client, "worktree.merge", { sessionId: sA.id, previewToken: emptyPreview.previewToken }, meta),
      { outcome: { result: "nothingToMerge" } },
    );

    // Prepare edits in A (uncommitted -> auto-committed on merge), B (committed conflict), C (unrelated local untracked)
    writeFileSync(join(locA, "shared.txt"), "from-A\n", "utf8");
    writeFileSync(join(locA, "a-only.txt"), "created-by-A\n", "utf8");

    writeFileSync(join(locB, "shared.txt"), "from-B\n", "utf8");
    git(locB, "add", "shared.txt");
    git(locB, "commit", "-q", "-m", "edit B");
    writeFileSync(join(locB, "b-untracked.txt"), "stay-intact-B\n", "utf8");

    writeFileSync(join(locC, "c-local.txt"), "stay-intact-C\n", "utf8");

    // Soft-delete sSoft so behindAll ignores deleted sessions
    await callRpc(client, "DeleteSession", { sessionId: sSoft.id, mode: "trash" }, meta);

    // Dirty project working tree prevents merge while leaving project uncommitted changes intact
    writeFileSync(join(repo, "keep.txt"), "user-wip-in-project\n", "utf8");
    const previewA = (await callDesktopRpc(client, "worktree.preview", { sessionId: sA.id }, meta)).preview;
    await expectGrpcError(
      callDesktopRpc(client, "worktree.merge", { sessionId: sA.id, previewToken: previewA.previewToken }, meta),
      grpc.status.FAILED_PRECONDITION,
      /WORKTREE_PROJECT_DIRTY/,
    );
    assert.equal(readFileSync(join(repo, "keep.txt"), "utf8"), "user-wip-in-project\n");
    assert.equal(existsSync(join(repo, ".git/MERGE_HEAD")), false);

    // Clean project and merge A cleanly
    writeFileSync(join(repo, "keep.txt"), "keep-original\n", "utf8");
    const previewA2 = (await callDesktopRpc(client, "worktree.preview", { sessionId: sA.id }, meta)).preview;
    const mergeA = await callDesktopRpc(
      client,
      "worktree.merge",
      { sessionId: sA.id, previewToken: previewA2.previewToken },
      meta,
    );
    assert.equal(mergeA.outcome.result, "merged");
    assert.equal(readFileSync(join(repo, "shared.txt"), "utf8"), "from-A\n");
    assert.equal(readFileSync(join(repo, "a-only.txt"), "utf8"), "created-by-A\n");
    assert.equal(readFileSync(join(repo, "keep.txt"), "utf8"), "keep-original\n");

    // Behind counts after A merged
    assert.deepEqual(await callDesktopRpc(client, "worktree.behind", { sessionId: sB.id }, meta), { commits: 1 });
    assert.deepEqual(await callDesktopRpc(client, "worktree.behind", { sessionId: sA.id }, meta), { commits: 0 });
    const behindAll = await callDesktopRpc(client, "worktree.behindAll", {}, meta);
    assert.equal(behindAll.statusesChanged, false);
    assert.equal(behindAll.counts[sA.id], 0);
    assert.equal(behindAll.counts[sB.id], 1);
    assert.equal(behindAll.counts[sC.id], 1);
    assert.equal(Object.hasOwn(behindAll.counts, sSoft.id), false);

    // worktree.sync on B hits conflict on shared.txt, sets status='conflict', keeps B untracked and project intact
    await expectGrpcError(
      callDesktopRpc(client, "worktree.sync", { sessionId: sB.id }, meta),
      grpc.status.FAILED_PRECONDITION,
      /WORKTREE_CONFLICT/,
    );
    const sessionBAfterConflict = await callRpc(client, "GetSession", { sessionId: sB.id, metadataOnly: true }, meta);
    assert.equal(JSON.parse(sessionBAfterConflict.worktreeJson).status, "conflict");
    assert.equal(readFileSync(join(locB, "b-untracked.txt"), "utf8"), "stay-intact-B\n");
    assert.equal(readFileSync(join(repo, "shared.txt"), "utf8"), "from-A\n");
    assert.equal(existsSync(join(repo, ".git/MERGE_HEAD")), false);

    // Restart and confirm status='conflict' persisted
    client.close();
    await host.stop();
    token = randomBytes(32).toString("hex");
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    client = createRawHostClient(socketPath);
    meta = authMeta(token);
    const sessionBAfterRestart = await callRpc(client, "GetSession", { sessionId: sB.id, metadataOnly: true }, meta);
    assert.equal(JSON.parse(sessionBAfterRestart.worktreeJson).status, "conflict");

    // Resolve conflict in B without running git commands, preview, and merge into main
    writeFileSync(join(locB, "shared.txt"), "from-AB\n", "utf8");
    const previewB = (await callDesktopRpc(client, "worktree.preview", { sessionId: sB.id }, meta)).preview;
    const mergeB = await callDesktopRpc(
      client,
      "worktree.merge",
      { sessionId: sB.id, previewToken: previewB.previewToken },
      meta,
    );
    assert.equal(mergeB.outcome.result, "merged");
    assert.equal(readFileSync(join(repo, "shared.txt"), "utf8"), "from-AB\n");
    assert.equal(readFileSync(join(repo, "b-untracked.txt"), "utf8"), "stay-intact-B\n");
    assert.equal(JSON.parse((await callRpc(client, "GetSession", { sessionId: sB.id, metadataOnly: true }, meta)).worktreeJson).status, "merged");

    // Unrelated uncommitted project file remains intact during clean worktree.sync on C
    writeFileSync(join(repo, "project-wip.txt"), "do-not-touch\n", "utf8");
    assert.deepEqual(
      await callDesktopRpc(client, "worktree.sync", { sessionId: sC.id }, meta),
      { outcome: { result: "synced" } },
    );
    assert.equal(readFileSync(join(locC, "shared.txt"), "utf8"), "from-AB\n");
    assert.equal(readFileSync(join(locC, "c-local.txt"), "utf8"), "stay-intact-C\n");
    assert.equal(readFileSync(join(repo, "project-wip.txt"), "utf8"), "do-not-touch\n");

    // Branch-changed and missing-worktree guards
    const detachedC = git(locC, "rev-parse", "HEAD");
    git(locC, "checkout", "-q", detachedC);
    writeFileSync(join(locC, "dirty.txt"), "x\n", "utf8");
    const previewC = (await callDesktopRpc(client, "worktree.preview", { sessionId: sC.id }, meta)).preview;
    await expectGrpcError(
      callDesktopRpc(client, "worktree.merge", { sessionId: sC.id, previewToken: previewC.previewToken }, meta),
      grpc.status.FAILED_PRECONDITION,
      /WORKTREE_SESSION_BRANCH_CHANGED/,
    );

    rmSync(locC, { recursive: true, force: true });
    const outsideDir = join(dir, "outside-wt");
    mkdirSync(outsideDir);
    symlinkSync(outsideDir, locC);
    await expectGrpcError(
      callDesktopRpc(client, "worktree.location", { sessionId: sC.id }, meta),
      grpc.status.FAILED_PRECONDITION,
      /WORKTREE_MISSING/,
    );
  } finally {
    client?.close();
    await host?.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review.rollback handles unstaged, staged, untracked, deleted, stale selection, out-of-scope, symlink escape, and transcript state persistence", async () => {
  const dir = makeTempDir("nh-review-");
  let host = null;
  let client = null;
  try {
    const repo = initRepo(join(dir, "repo"), {
      "tracked.txt": "v1\n",
      "staged.txt": "s1\n",
      "deleted.txt": "restore-me\n",
      "unrelated-unstaged.txt": "orig\n",
    });
    const outsideTarget = join(dir, "outside.txt");
    writeFileSync(outsideTarget, "do-not-overwrite\n", "utf8");
    const outsideDir = join(dir, "outside-dir");
    mkdirSync(outsideDir);
    writeFileSync(join(outsideDir, "secret.txt"), "outside-secret\n", "utf8");
    symlinkSync(outsideDir, join(repo, "escape-dir"));
    symlinkSync(outsideTarget, join(repo, "escape-file.txt"));

    const socketPath = join(dir, "host.sock");
    const dbPath = join(dir, "host.sqlite");
    let token = randomBytes(32).toString("hex");
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    client = createRawHostClient(socketPath);
    let meta = authMeta(token);
    const sess = await callRpc(client, "CreateSession", { projectRoot: repo, title: "Review Session" }, meta);
    const otherSess = await callRpc(client, "CreateSession", { projectRoot: repo, title: "Other Session" }, meta);

    // Prepare workspace state with unstaged, staged, untracked, deleted, and unrelated changes
    writeFileSync(join(repo, "tracked.txt"), "v2\n", "utf8");
    writeFileSync(join(repo, "staged.txt"), "s2\n", "utf8");
    git(repo, "add", "staged.txt");
    writeFileSync(join(repo, "new-untracked.txt"), "brand-new\n", "utf8");
    rmSync(join(repo, "deleted.txt"));
    writeFileSync(join(repo, "unrelated-unstaged.txt"), "keep-unrelated-edit\n", "utf8");
    writeFileSync(join(repo, "unrelated-untracked.txt"), "keep-unrelated-new\n", "utf8");

    createReviewFixture({ dataDir: dir, sessionId: sess.id, snapshotId: "snap_unstaged", messageId: "msg_1", relPath: "tracked.txt", beforeContent: "v1\n", afterContent: "v2\n" });
    seedReviewMessage(dbPath, sess.id, "turn_1", "msg_1", "snap_unstaged");
    createReviewFixture({ dataDir: dir, sessionId: sess.id, snapshotId: "snap_staged", messageId: "msg_2", relPath: "staged.txt", beforeContent: "s1\n", afterContent: "s2\n" });
    createReviewFixture({ dataDir: dir, sessionId: sess.id, snapshotId: "snap_untracked", messageId: "msg_3", relPath: "new-untracked.txt", beforeContent: null, afterContent: "brand-new\n" });
    createReviewFixture({ dataDir: dir, sessionId: sess.id, snapshotId: "snap_deleted", messageId: "msg_4", relPath: "deleted.txt", beforeContent: "restore-me\n", afterContent: null });
    createReviewFixture({ dataDir: dir, sessionId: sess.id, snapshotId: "snap_traversal", messageId: "msg_5", relPath: "../outside.txt", beforeContent: "hack", afterContent: "do-not-overwrite\n" });
    createReviewFixture({ dataDir: dir, sessionId: sess.id, snapshotId: "snap_symdir", messageId: "msg_6", relPath: "escape-dir/secret.txt", beforeContent: "hack", afterContent: "outside-secret\n" });
    createReviewFixture({ dataDir: dir, sessionId: sess.id, snapshotId: "snap_symfile", messageId: "msg_7", relPath: "escape-file.txt", beforeContent: "hack", afterContent: "do-not-overwrite\n" });
    createReviewFixture({ dataDir: dir, sessionId: sess.id, snapshotId: "snap_git", messageId: "msg_8", relPath: ".git/config", beforeContent: "x", afterContent: "y" });
    createReviewFixture({ dataDir: dir, sessionId: sess.id, snapshotId: "snap_nonrev", messageId: "msg_9", relPath: "tracked.txt", beforeContent: "v1\n", afterContent: "v2\n", reversible: false });
    createReviewFixture({ dataDir: dir, sessionId: sess.id, snapshotId: "snap_mismatch", messageId: "msg_10", relPath: "tracked.txt", beforeContent: "v1\n", afterContent: "v2\n", metaSessionId: otherSess.id });

    // Unstaged rollback + idempotent replay + transcript update
    assert.deepEqual(
      await callDesktopRpc(client, "review.rollback", { sessionId: sess.id, snapshotId: "snap_unstaged" }, meta),
      { status: "rolledBack", snapshotId: "snap_unstaged", messageId: "msg_1", path: "tracked.txt" },
    );
    assert.equal(readFileSync(join(repo, "tracked.txt"), "utf8"), "v1\n");
    assert.deepEqual(
      await callDesktopRpc(client, "review.rollback", { sessionId: sess.id, snapshotId: "snap_unstaged" }, meta),
      { status: "alreadyRolledBack", snapshotId: "snap_unstaged", messageId: "msg_1", path: "tracked.txt" },
    );

    // Staged, untracked, and deleted file rollbacks
    assert.equal((await callDesktopRpc(client, "review.rollback", { sessionId: sess.id, snapshotId: "snap_staged" }, meta)).status, "rolledBack");
    assert.equal(readFileSync(join(repo, "staged.txt"), "utf8"), "s1\n");
    assert.equal((await callDesktopRpc(client, "review.rollback", { sessionId: sess.id, snapshotId: "snap_untracked" }, meta)).status, "rolledBack");
    assert.equal(existsSync(join(repo, "new-untracked.txt")), false);
    assert.equal((await callDesktopRpc(client, "review.rollback", { sessionId: sess.id, snapshotId: "snap_deleted" }, meta)).status, "rolledBack");
    assert.equal(readFileSync(join(repo, "deleted.txt"), "utf8"), "restore-me\n");

    // Stale selection (file modified after snapshot) -> conflict, workspace preserved
    createReviewFixture({ dataDir: dir, sessionId: sess.id, snapshotId: "snap_stale", messageId: "msg_stale", relPath: "tracked.txt", beforeContent: "v0\n", afterContent: "expected-v2\n" });
    assert.equal((await callDesktopRpc(client, "review.rollback", { sessionId: sess.id, snapshotId: "snap_stale" }, meta)).status, "conflict");
    assert.equal(readFileSync(join(repo, "tracked.txt"), "utf8"), "v1\n");

    // Out-of-scope, path traversal, symlink escapes, .git, non-reversible, and invalid/missing IDs
    for (const snapId of ["snap_traversal", "snap_symdir", "snap_symfile", "snap_git", "snap_nonrev"]) {
      assert.equal((await callDesktopRpc(client, "review.rollback", { sessionId: sess.id, snapshotId: snapId }, meta)).status, "unavailable");
    }
    assert.equal(readFileSync(outsideTarget, "utf8"), "do-not-overwrite\n");
    assert.equal(readFileSync(join(outsideDir, "secret.txt"), "utf8"), "outside-secret\n");

    await expectGrpcError(
      callDesktopRpc(client, "review.rollback", { sessionId: sess.id, snapshotId: "../evil" }, meta),
      grpc.status.INVALID_ARGUMENT,
    );
    await expectGrpcError(
      callDesktopRpc(client, "review.rollback", { sessionId: sess.id, snapshotId: "missing_snap" }, meta),
      grpc.status.NOT_FOUND,
    );
    await expectGrpcError(
      callDesktopRpc(client, "review.rollback", { sessionId: sess.id, snapshotId: "snap_mismatch" }, meta),
      grpc.status.INVALID_ARGUMENT,
    );
    await expectGrpcError(
      callDesktopRpc(client, "review.rollback", { sessionId: "", snapshotId: "snap_unstaged" }, meta),
      grpc.status.INVALID_ARGUMENT,
    );

    // Unrelated working changes stay completely intact
    assert.equal(readFileSync(join(repo, "unrelated-unstaged.txt"), "utf8"), "keep-unrelated-edit\n");
    assert.equal(readFileSync(join(repo, "unrelated-untracked.txt"), "utf8"), "keep-unrelated-new\n");

    // Restart persistence of review.state === 'rolledBack' in transcript
    client.close();
    await host.stop();
    token = randomBytes(32).toString("hex");
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    client = createRawHostClient(socketPath);
    meta = authMeta(token);

    const afterRestart = await callRpc(client, "GetSession", { sessionId: sess.id }, meta);
    const parsedMsg = JSON.parse(afterRestart.messagesJson[0]);
    assert.equal(parsedMsg.toolResult.details.review.state, "rolledBack");
  } finally {
    client?.close();
    await host?.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Worktree orphan recovery, unmanaged cleanup containment, failed delete preservation, and setup stop on close", async () => {
  const dir = makeTempDir("nh-wt-unit-");
  try {
    // 1. Unmanaged path refusal
    mkdirSync(join(dir, "u1"), { recursive: true });
    const store1 = new NodeHostStore(join(dir, "u1", "host.sqlite"));
    try {
      const managed = join(realpathSync(dir), "u1", "worktrees");
      mkdirSync(join(managed, "sub"), { recursive: true });
      const outside = join(dir, "outside");
      mkdirSync(outside);
      for (const candidate of [
        outside,
        managed,
        join(managed, "..", "outside"),
        join(managed, ".."),
        join(managed, "sub", ".."),
      ]) {
        assert.throws(
          () =>
            removeWorktreeRecord(
              store1,
              { id: "wt_bad", session_id: null, path: candidate, branch: "loom/bad", common_dir: "" },
              join(dir, "missing-project"),
            ),
          (err) => err instanceof WorktreeError && err.code === "WORKTREE_PATH_INVALID",
        );
      }
      assert.equal(existsSync(outside), true);
      assert.equal(existsSync(managed), true);
    } finally {
      store1.close();
    }

    // 2. Failed delete transaction preserves worktree; permanent delete when project moved away defers and recovers on restart
    const repo = initRepo(join(dir, "repo"));
    const dbPath = join(dir, "u2", "host.sqlite");
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    let store2 = new NodeHostStore(dbPath);
    try {
      const sess = createSession(store2, {
        projectRoot: repo,
        title: "Lifecycle",
        idempotencyKey: "",
        isolated: true,
        configurationJson: "",
      });
      const wtRow = store2.queryOne("SELECT * FROM worktrees WHERE session_id = ?", sess.id);
      const wtPath = wtRow.path;
      assert.equal(existsSync(wtPath), true);

      const origAppend = store2.appendEvent.bind(store2);
      store2.appendEvent = () => {
        throw new Error("simulated event failure");
      };
      await assert.rejects(deleteSession(store2, { sessionId: sess.id, mode: "permanent" }), /simulated/);
      store2.appendEvent = origAppend;
      assert.equal(existsSync(wtPath), true);

      const movedRepo = join(dir, "repo-moved");
      renameSync(repo, movedRepo);
      assert.equal((await deleteSession(store2, { sessionId: sess.id, mode: "permanent" })).ok, true);
      assert.equal(existsSync(wtPath), false);
      const deferred = store2.queryOne("SELECT COUNT(*) AS c, MAX(port_base) AS p FROM worktrees");
      assert.equal(deferred.c, 1);
      assert.equal(deferred.p, null);
      store2.close();
      store2 = null;

      renameSync(movedRepo, repo);
      store2 = new NodeHostStore(dbPath);
      recoverOrphanedWorktrees(store2);
      assert.equal(store2.queryOne("SELECT COUNT(*) AS c FROM worktrees").c, 0);
      assert.equal(git(repo, "branch", "--list").includes("loom/"), false);
    } finally {
      store2?.close();
    }

    // 3. Running setup command stops immediately on store.close()
    const repo3 = initRepo(join(dir, "repo3"));
    const dbPath3 = join(dir, "u3", "host.sqlite");
    mkdirSync(dirname(dbPath3), { recursive: true, mode: 0o700 });
    const store3 = new NodeHostStore(dbPath3);
    try {
      store3.db
        .prepare("INSERT INTO worktree_setup_commands(project_path, command, updated_at_ms) VALUES (?, ?, ?)")
        .run(repo3, "sleep 30", 1);
      const startMs = Date.now();
      const sess3 = createSession(store3, {
        projectRoot: repo3,
        title: "Slow Setup",
        idempotencyKey: "",
        isolated: true,
        configurationJson: "",
      });
      assert.equal(JSON.parse(sess3.worktreeJson).setupStatus, "running");
      store3.close();
      assert.ok(Date.now() - startMs < 5_000);
      assert.throws(() =>
        createSession(store3, { projectRoot: repo3, title: "x", idempotencyKey: "", isolated: false, configurationJson: "" }),
      );
    } finally {
      if (!store3.isClosed()) store3.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Python Host vs Node Host dual-host parity for all 12 worktree and review.rollback RPCs", {
  skip: !existsSync(PYTHON_BIN),
}, async () => {
  const dir = makeTempDir("nh-wt-parity-");
  const hosts = [];
  try {
    const setupHost = async (kind) => {
      const root = join(dir, kind);
      const repo = initRepo(join(root, "repo"), {
        "shared.txt": "base\n",
        "keep.txt": "keep\n",
        ".gitignore": ".env\n",
        ".worktreeinclude": ".env\n",
      });
      writeFileSync(join(repo, ".env"), "KEY=val\n", "utf8");
      const plain = join(root, "plain");
      mkdirSync(plain, { mode: 0o700 });

      const socketPath = join(root, "host.sock");
      const dbPath = join(root, "host.sqlite");
      const token = randomBytes(32).toString("hex");
      const handle =
        kind === "python"
          ? await startPythonHost({ socketPath, dbPath, authToken: token })
          : await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
      const client = createRawHostClient(socketPath);
      const meta = authMeta(token);
      hosts.push({ handle, client });
      return {
        kind,
        root,
        repo,
        plain,
        dataDir: root,
        dbPath,
        call: (method, req) => callRpc(client, method, req, meta),
        desktop: (method, params) => callDesktopRpc(client, method, params, meta),
      };
    };

    const py = await setupHost("python");
    const nd = await setupHost("node");

    // 1. probe & setupCommand parity
    for (const target of [
      (h) => h.plain,
      (h) => h.repo,
    ]) {
      const [pyRes, ndRes] = await Promise.all([
        py.desktop("worktree.probe", { projectPath: target(py) }),
        nd.desktop("worktree.probe", { projectPath: target(nd) }),
      ]);
      assert.deepEqual(ndRes, pyRes);
    }

    await Promise.all([
      py.desktop("worktree.setupCommand.set", { projectPath: py.repo, command: "echo parity-ok" }),
      nd.desktop("worktree.setupCommand.set", { projectPath: nd.repo, command: "echo parity-ok" }),
    ]);
    assert.deepEqual(
      await nd.desktop("worktree.setupCommand.get", { projectPath: nd.repo }),
      await py.desktop("worktree.setupCommand.get", { projectPath: py.repo }),
    );

    // 2. Isolated sessions + location + setupLog + pendingWork + preview + behind + behindAll + sync + merge
    const [pyA, ndA] = await Promise.all([
      py.call("CreateSession", { projectRoot: py.repo, title: "A", isolated: true }),
      nd.call("CreateSession", { projectRoot: nd.repo, title: "A", isolated: true }),
    ]);
    const [pyB, ndB] = await Promise.all([
      py.call("CreateSession", { projectRoot: py.repo, title: "B", isolated: true }),
      nd.call("CreateSession", { projectRoot: nd.repo, title: "B", isolated: true }),
    ]);

    const pollSetup = async (hostObj, sessionId) => {
      for (let i = 0; i < 60; i += 1) {
        const res = await hostObj.desktop("worktree.setupLog", { sessionId });
        if (res.setupStatus !== "running") return res;
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
      }
      throw new Error(`${hostObj.kind} setup timeout on ${sessionId}`);
    };
    const [pyLogA, ndLogA] = await Promise.all([
      pollSetup(py, pyA.id),
      pollSetup(nd, ndA.id),
    ]);
    assert.deepEqual(ndLogA, pyLogA);

    const [pyLocA, ndLocA] = await Promise.all([
      py.desktop("worktree.location", { sessionId: pyA.id }),
      nd.desktop("worktree.location", { sessionId: ndA.id }),
    ]);
    const [pyLocB, ndLocB] = await Promise.all([
      py.desktop("worktree.location", { sessionId: pyB.id }),
      nd.desktop("worktree.location", { sessionId: ndB.id }),
    ]);
    assert.equal(readFileSync(join(ndLocA.path, ".env"), "utf8"), readFileSync(join(pyLocA.path, ".env"), "utf8"));

    for (const [loc, file, text] of [
      [pyLocA.path, "shared.txt", "from-A\n"],
      [ndLocA.path, "shared.txt", "from-A\n"],
      [pyLocB.path, "shared.txt", "from-B\n"],
      [ndLocB.path, "shared.txt", "from-B\n"],
    ]) {
      writeFileSync(join(loc, file), text, "utf8");
    }

    const [pyPendA, ndPendA] = await Promise.all([
      py.desktop("worktree.pendingWork", { sessionId: pyA.id }),
      nd.desktop("worktree.pendingWork", { sessionId: ndA.id }),
    ]);
    assert.deepEqual(ndPendA, pyPendA);

    const [pyPrevA, ndPrevA] = await Promise.all([
      py.desktop("worktree.preview", { sessionId: pyA.id }),
      nd.desktop("worktree.preview", { sessionId: ndA.id }),
    ]);
    assert.deepEqual(ndPrevA.preview.files, pyPrevA.preview.files);
    assert.deepEqual(ndPrevA.preview.commits, pyPrevA.preview.commits);
    assert.equal(ndPrevA.preview.ownerBranch, pyPrevA.preview.ownerBranch);
    assert.equal(ndPrevA.preview.conflict, pyPrevA.preview.conflict);

    const [pyMergeA, ndMergeA] = await Promise.all([
      py.desktop("worktree.merge", { sessionId: pyA.id, previewToken: pyPrevA.preview.previewToken }),
      nd.desktop("worktree.merge", { sessionId: ndA.id, previewToken: ndPrevA.preview.previewToken }),
    ]);
    assert.deepEqual(ndMergeA, pyMergeA);

    const [pyBehB, ndBehB] = await Promise.all([
      py.desktop("worktree.behind", { sessionId: pyB.id }),
      nd.desktop("worktree.behind", { sessionId: ndB.id }),
    ]);
    assert.deepEqual(ndBehB, pyBehB);

    const [pyBehAll, ndBehAll] = await Promise.all([
      py.desktop("worktree.behindAll", {}),
      nd.desktop("worktree.behindAll", {}),
    ]);
    assert.equal(ndBehAll.statusesChanged, pyBehAll.statusesChanged);
    assert.equal(ndBehAll.counts[ndB.id], pyBehAll.counts[pyB.id]);
    assert.equal(ndBehAll.counts[ndA.id], pyBehAll.counts[pyA.id]);

    // Conflict parity on worktree.sync
    const [pySyncErr, ndSyncErr] = await Promise.all([
      expectGrpcError(py.desktop("worktree.sync", { sessionId: pyB.id }), grpc.status.FAILED_PRECONDITION, /^WORKTREE_CONFLICT:/),
      expectGrpcError(nd.desktop("worktree.sync", { sessionId: ndB.id }), grpc.status.FAILED_PRECONDITION, /^WORKTREE_CONFLICT:/),
    ]);
    assert.ok(pySyncErr && ndSyncErr);

    // Non-isolated error code parity
    const plainPy = await py.call("CreateSession", { projectRoot: py.repo, title: "Plain" });
    const plainNd = await nd.call("CreateSession", { projectRoot: nd.repo, title: "Plain" });
    await Promise.all([
      expectGrpcError(py.desktop("worktree.location", { sessionId: plainPy.id }), grpc.status.FAILED_PRECONDITION, /^WORKTREE_NOT_ISOLATED:/),
      expectGrpcError(nd.desktop("worktree.location", { sessionId: plainNd.id }), grpc.status.FAILED_PRECONDITION, /^WORKTREE_NOT_ISOLATED:/),
    ]);

    // 3. review.rollback parity (success, replay, conflict, traversal unavailable)
    for (const h of [py, nd]) {
      const sid = h === py ? plainPy.id : plainNd.id;
      writeFileSync(join(h.repo, "rev.txt"), "after\n", "utf8");
      writeFileSync(join(h.repo, "stale.txt"), "changed-later\n", "utf8");
      createReviewFixture({ dataDir: h.dataDir, sessionId: sid, snapshotId: "s_ok", messageId: "m_ok", relPath: "rev.txt", beforeContent: "before\n", afterContent: "after\n" });
      createReviewFixture({ dataDir: h.dataDir, sessionId: sid, snapshotId: "s_stale", messageId: "m_stale", relPath: "stale.txt", beforeContent: "before\n", afterContent: "expected-after\n" });
      createReviewFixture({ dataDir: h.dataDir, sessionId: sid, snapshotId: "s_oob", messageId: "m_oob", relPath: "../escape.txt", beforeContent: "x", afterContent: "y" });
    }
    for (const h of [py, nd]) {
      const sid = h === py ? plainPy.id : plainNd.id;
      const db = new DatabaseSync(h.dbPath);
      try {
        db.prepare("INSERT INTO turns(id, session_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status, created_at_ms, updated_at_ms) VALUES (?, ?, 1, 'agent-runtime', ?, 9999999999999, 'completed', 1000, 1000)")
          .run("review-turn", sid, "review-lease");
        const reviewMessage = { id: "m_ok", role: "tool", toolName: "Write",
          toolCallId: "tc_review", toolStatus: "success", content: "Applied write",
          toolResult: { details: { review: { snapshotId: "s_ok", messageId: "m_ok", state: "active" } } } };
        db.prepare("INSERT INTO turn_messages(turn_id, sequence, message_json, search_text, message_id) VALUES (?, 0, ?, ?, ?)")
          .run("review-turn", JSON.stringify(reviewMessage), "applied write", "m_ok");
      } finally { db.close(); }
      await h.call("AppendCompaction", { sessionId: sid, compactionJson: JSON.stringify({
        id: "review-prefix", summary: "review prefix", throughMessageId: "m_ok", tokensBefore: 5,
      }) });
    }
    assert.deepEqual(
      await nd.desktop("review.rollback", { sessionId: plainNd.id, snapshotId: "s_ok" }),
      await py.desktop("review.rollback", { sessionId: plainPy.id, snapshotId: "s_ok" }),
    );
    for (const h of [py, nd]) {
      const sid = h === py ? plainPy.id : plainNd.id;
      assert.deepEqual((await h.call("GetSession", { sessionId: sid })).compactionsJson, []);
    }
    assert.deepEqual(
      await nd.desktop("review.rollback", { sessionId: plainNd.id, snapshotId: "s_ok" }),
      await py.desktop("review.rollback", { sessionId: plainPy.id, snapshotId: "s_ok" }),
    );
    assert.deepEqual(
      await nd.desktop("review.rollback", { sessionId: plainNd.id, snapshotId: "s_stale" }),
      await py.desktop("review.rollback", { sessionId: plainPy.id, snapshotId: "s_stale" }),
    );
    assert.deepEqual(
      await nd.desktop("review.rollback", { sessionId: plainNd.id, snapshotId: "s_oob" }),
      await py.desktop("review.rollback", { sessionId: plainPy.id, snapshotId: "s_oob" }),
    );
    assert.equal(readFileSync(join(nd.repo, "rev.txt"), "utf8"), readFileSync(join(py.repo, "rev.txt"), "utf8"));
  } finally {
    for (const h of hosts) {
      h.client.close();
      await h.handle.stop().catch(() => {});
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Worktree & Review post-review hardening and parity gaps: .worktreeinclude symlink containment, NUL command, scratch/isolated rollback, dirty/conflict merge & missing probe parity", async () => {
  const dir = makeTempDir("nh-wt-postreview-");
  const hosts = [];

  try {
    // 1. .worktreeinclude blocks source escaping symlinks, absolute links back to sourceRoot, and destination symlinks
    const srcRoot = join(dir, "inc-src");
    const dstRoot = join(dir, "inc-dst");
    const outsideSecret = join(dir, "outside-secret.txt");
    mkdirSync(srcRoot, { recursive: true });
    mkdirSync(dstRoot, { recursive: true });
    writeFileSync(outsideSecret, "keep-outside", "utf8");
    writeFileSync(join(srcRoot, "anchor.txt"), "anchor", "utf8");
    writeFileSync(join(srcRoot, ".worktreeinclude"), "dst-link.txt\n", "utf8");
    writeFileSync(join(srcRoot, "dst-link.txt"), "evil-overwrite", "utf8");
    symlinkSync(outsideSecret, join(dstRoot, "dst-link.txt"));
    assert.throws(
      () => copyWorktreeIncludes(srcRoot, dstRoot),
      (err) => err instanceof WorktreeError && err.code === "WORKTREE_INCLUDE_INVALID",
    );
    assert.equal(readFileSync(outsideSecret, "utf8"), "keep-outside");

    const absDir = join(srcRoot, "abs-bundle");
    mkdirSync(absDir, { recursive: true });
    symlinkSync(join(realpathSync(srcRoot), "anchor.txt"), join(absDir, "backlink.txt"));
    writeFileSync(join(srcRoot, ".worktreeinclude"), "abs-bundle\n", "utf8");
    const dstClean = join(dir, "inc-dst-clean");
    mkdirSync(dstClean, { recursive: true });
    assert.throws(
      () => copyWorktreeIncludes(srcRoot, dstClean),
      (err) => err instanceof WorktreeError && err.code === "WORKTREE_INCLUDE_INVALID",
    );

    const symSourceRepo = initRepo(join(dir, "sym-src-repo"), {
      "README.md": "base\n",
      ".worktreeinclude": "link.env\n",
    });
    symlinkSync(outsideSecret, join(symSourceRepo, "link.env"));

    const sockNode = join(dir, "host.sock");
    const dbNode = join(dir, "host.sqlite");
    const tokNode = randomBytes(32).toString("hex");
    const srvNode = await startNodeHostServer({ socketPath: sockNode, dbPath: dbNode, authToken: tokNode, protoPath: PROTO_PATH });
    const cliNode = createRawHostClient(sockNode);
    const metaNode = authMeta(tokNode);
    hosts.push({ handle: srvNode, client: cliNode });

    await expectGrpcError(
      callRpc(cliNode, "CreateSession", { projectRoot: symSourceRepo, title: "SymInclude", isolated: true }, metaNode),
      grpc.status.INVALID_ARGUMENT,
    );
    await expectGrpcError(
      callDesktopRpc(cliNode, "worktree.setupCommand.set", { projectPath: symSourceRepo, command: "echo a\0b" }, metaNode),
      grpc.status.INVALID_ARGUMENT,
    );

    // 2. Scratch session review.rollback and isolated-worktree review.rollback + TOCTOU symlink block
    const scratchSess = await callRpc(cliNode, "CreateSession", { projectRoot: "", title: "ScratchReview" }, metaNode);
    const scratchWorkspace = join(dir, "scratch", scratchSess.id);
    mkdirSync(scratchWorkspace, { recursive: true });
    writeFileSync(join(scratchWorkspace, "note.txt"), "after-scratch\n", "utf8");
    createReviewFixture({
      dataDir: dir,
      sessionId: scratchSess.id,
      snapshotId: "snap_scratch",
      messageId: "m_scratch",
      relPath: "note.txt",
      beforeContent: "before-scratch\n",
      afterContent: "after-scratch\n",
    });
    assert.deepEqual(
      await callDesktopRpc(cliNode, "review.rollback", { sessionId: scratchSess.id, snapshotId: "snap_scratch" }, metaNode),
      { status: "rolledBack", snapshotId: "snap_scratch", messageId: "m_scratch", path: "note.txt" },
    );
    assert.equal(readFileSync(join(scratchWorkspace, "note.txt"), "utf8"), "before-scratch\n");

    const isoRepo = initRepo(join(dir, "iso-review-repo"), { "app.txt": "main-repo\n" });
    const isoSess = await callRpc(cliNode, "CreateSession", { projectRoot: isoRepo, title: "IsoReview", isolated: true }, metaNode);
    const isoLoc = (await callDesktopRpc(cliNode, "worktree.location", { sessionId: isoSess.id }, metaNode)).path;
    writeFileSync(join(isoLoc, "app.txt"), "wt-after\n", "utf8");
    createReviewFixture({
      dataDir: dir,
      sessionId: isoSess.id,
      snapshotId: "snap_iso",
      messageId: "m_iso",
      relPath: "app.txt",
      beforeContent: "wt-before\n",
      afterContent: "wt-after\n",
    });
    assert.equal(
      (await callDesktopRpc(cliNode, "review.rollback", { sessionId: isoSess.id, snapshotId: "snap_iso" }, metaNode)).status,
      "rolledBack",
    );
    assert.equal(readFileSync(join(isoLoc, "app.txt"), "utf8"), "wt-before\n");
    assert.equal(readFileSync(join(isoRepo, "app.txt"), "utf8"), "main-repo\n");

    const outsideNested = join(dir, "outside-nested");
    mkdirSync(outsideNested, { recursive: true });
    symlinkSync(outsideNested, join(isoLoc, "sublink"));
    createReviewFixture({
      dataDir: dir,
      sessionId: isoSess.id,
      snapshotId: "snap_sublink",
      messageId: "m_sub",
      relPath: "sublink/nested/evil.txt",
      beforeContent: "pwned\n",
      afterContent: null,
    });
    assert.equal(
      (await callDesktopRpc(cliNode, "review.rollback", { sessionId: isoSess.id, snapshotId: "snap_sublink" }, metaNode)).status,
      "unavailable",
    );
    assert.equal(existsSync(join(outsideNested, "nested")), false);

    // 3. Python vs Node missing probe, dirty project merge, and merge conflict parity
    const missingProbeNode = await callDesktopRpc(
      cliNode,
      "worktree.probe",
      { projectPath: join(dir, "does-not-exist-dir") },
      metaNode,
    );
    assert.equal(missingProbeNode.available, false);
    assert.equal(missingProbeNode.errorCode, "WORKTREE_NOT_GIT");

    if (existsSync(PYTHON_BIN)) {
      const pair = {};
      for (const kind of ["node", "python"]) {
        const sub = join(dir, `pair-${kind}`);
        mkdirSync(sub, { recursive: true, mode: 0o700 });
        chmodSync(sub, 0o700);
        const repo = initRepo(join(sub, "repo"), { "f.txt": "base\n" });
        const sock = join(sub, "host.sock");
        const db = join(sub, "host.sqlite");
        const tok = randomBytes(32).toString("hex");
        const h =
          kind === "node"
            ? await startNodeHostServer({ socketPath: sock, dbPath: db, authToken: tok, protoPath: PROTO_PATH })
            : await startPythonHost({ socketPath: sock, dbPath: db, authToken: tok });
        const c = createRawHostClient(sock);
        hosts.push({ handle: h, client: c });
        const m = authMeta(tok);
        const sDirty = await callRpc(c, "CreateSession", { projectRoot: repo, title: "Dirty", isolated: true }, m);
        const sLoc = (await callDesktopRpc(c, "worktree.location", { sessionId: sDirty.id }, m)).path;
        writeFileSync(join(sLoc, "f.txt"), "branch-change\n", "utf8");
        git(sLoc, "add", "f.txt");
        git(sLoc, "commit", "-q", "-m", "branch edit");
        const prev = (await callDesktopRpc(c, "worktree.preview", { sessionId: sDirty.id }, m)).preview;

        writeFileSync(join(repo, "untracked-dirty.txt"), "dirty\n", "utf8");
        const dirtyErr = await expectGrpcError(
          callDesktopRpc(c, "worktree.merge", { sessionId: sDirty.id, previewToken: prev.previewToken }, m),
          grpc.status.FAILED_PRECONDITION,
          /^WORKTREE_PROJECT_DIRTY:/,
        );
        rmSync(join(repo, "untracked-dirty.txt"));

        writeFileSync(join(repo, "f.txt"), "main-conflict\n", "utf8");
        git(repo, "add", "f.txt");
        git(repo, "commit", "-q", "-m", "main edit");
        const prevBeforeConflict = (await callDesktopRpc(c, "worktree.preview", { sessionId: sDirty.id }, m)).preview;
        const mergeConflictErr = await expectGrpcError(
          callDesktopRpc(c, "worktree.merge", { sessionId: sDirty.id, previewToken: prevBeforeConflict.previewToken }, m),
          grpc.status.FAILED_PRECONDITION,
          /^WORKTREE_CONFLICT:/,
        );
        pair[kind] = { dirtyCode: dirtyErr.code, conflictCode: mergeConflictErr.code };
      }
      assert.deepEqual(pair.node, pair.python);
    }
  } finally {
    for (const h of hosts) {
      h.client?.close();
      await h.handle?.stop().catch(() => {});
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
