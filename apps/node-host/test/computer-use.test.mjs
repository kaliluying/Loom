import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  COMPUTER_USE_ALL_TOOLS,
  COMPUTER_USE_TOOL_TO_COMMAND,
} from "@loom/shared";
import {
  ComputerUseClientError,
  ComputerUseService,
  FORBIDDEN_COMPUTER_USE_BUNDLES,
  NodeHostStore,
  assertAllowedComputerTarget,
  deriveComputerUseSocketPath,
  getForbiddenTargetSummary,
  readArtifactRange,
  resolveComputerUseHelperPath,
} from "../dist/index.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function makeTempDir(prefix = "loom-cu-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

function createFakeDaemon(socketPath, options = {}) {
  const received = [];
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          const req = JSON.parse(line);
          received.push(req);
          if (options.delayMs && req.cmd === options.delayCmd) {
            setTimeout(() => {
              if (!socket.destroyed) {
                socket.write(JSON.stringify({ id: req.id, ok: true, data: { delayed: true } }) + "\n");
              }
            }, options.delayMs);
          } else if (options.helperForbidBundle && req.args?.bundleId === options.helperForbidBundle) {
            socket.write(
              JSON.stringify({
                id: req.id,
                ok: false,
                error: { code: "forbidden_target", message: "blocked by helper" },
              }) + "\n",
            );
          } else if (req.cmd === "shutdown") {
            socket.write(JSON.stringify({ id: req.id, ok: true, data: { stopping: true } }) + "\n");
          } else if (req.cmd === "permissions") {
            socket.write(
              JSON.stringify({
                id: req.id,
                ok: true,
                data: {
                  supported: true,
                  accessibility: true,
                  screenRecording: true,
                  helperPath: "/fake/LoomComputerUse",
                },
              }) + "\n",
            );
          } else if (req.cmd === "grant") {
            socket.write(
              JSON.stringify({
                id: req.id,
                ok: true,
                data: { prompted: true, accessibility: true, screenRecording: true },
              }) + "\n",
            );
          } else if (req.cmd === "list_apps") {
            socket.write(
              JSON.stringify({
                id: req.id,
                ok: true,
                data: {
                  apps: [{ name: "Finder", bundleId: "com.apple.finder", pid: 42, hidden: false, windowCount: 1 }],
                },
              }) + "\n",
            );
          } else {
            socket.write(
              JSON.stringify({
                id: req.id,
                ok: true,
                data: {
                  delivered: true,
                  method: "ax",
                  app: { name: "Notes", bundleId: req.args?.bundleId ?? "com.apple.notes", pid: 99 },
                  screenshot: {
                    base64: TINY_PNG.toString("base64"),
                    mimeType: "image/png",
                    width: 1,
                    height: 1,
                    scaleFactor: 1,
                  },
                },
              }) + "\n",
            );
          }
        }
        idx = buffer.indexOf("\n");
      }
    });
  });

  return new Promise((resolveServer, rejectServer) => {
    server.once("error", rejectServer);
    server.listen(socketPath, () => {
      chmodSync(socketPath, 0o600);
      resolveServer({
        received,
        close: () =>
          new Promise((res) => {
            for (const s of sockets) s.destroy();
            server.close(() => res());
          }),
      });
    });
  });
}

function createSession(store, id = "sess-cu-1") {
  const now = store.nowMs();
  store.db
    .prepare(
      "INSERT INTO sessions(id,title,project_root,status,mode,permission_mode,created_at_ms,updated_at_ms) VALUES(?,?,?,'active','agent','ask',?,?)",
    )
    .run(id, "CU Test", "/tmp/project", now, now);
  return id;
}

test("forbidden target blocklist covers all required categories and blocks case-insensitively", () => {
  const summary = getForbiddenTargetSummary();
  assert.equal(summary.length, 4);
  assert.ok(FORBIDDEN_COMPUTER_USE_BUNDLES.has("com.apple.systempreferences"));
  assert.ok(FORBIDDEN_COMPUTER_USE_BUNDLES.has("com.1password.1password"));
  assert.ok(FORBIDDEN_COMPUTER_USE_BUNDLES.has("com.apple.loginwindow"));
  assert.ok(FORBIDDEN_COMPUTER_USE_BUNDLES.has("com.apple.dock"));

  assert.throws(
    () => assertAllowedComputerTarget("COM.APPLE.SystemPreferences"),
    (err) => err?.errorCode === "forbidden_target",
  );
  assert.doesNotThrow(() => assertAllowedComputerTarget("com.apple.notes"));
});

test("socket path is isolated by SHA-1 hash of resolved binary path", () => {
  const dir = "/tmp/host-data";
  const a = deriveComputerUseSocketPath(dir, "/opt/a/LoomComputerUse");
  const b = deriveComputerUseSocketPath(dir, "/opt/b/LoomComputerUse");
  const expectedA = `computer-use-${createHash("sha1").update("/opt/a/LoomComputerUse").digest("hex").slice(0, 8)}.sock`;
  assert.equal(a, join(dir, expectedA));
  assert.notEqual(a, b);
});

test("full UDS contract roundtrip for all 12 tools, grants, audits, and Artifact screenshot storage", async () => {
  const dir = makeTempDir();
  const socketPath = join(dir, "cu.sock");
  const dbPath = join(dir, "host.sqlite");
  const fake = await createFakeDaemon(socketPath, { helperForbidBundle: "com.example.helper-blocked" });
  const store = new NodeHostStore(dbPath);
  const activities = [];
  const service = new ComputerUseService(store, {
    hostDataDir: dir,
    socketPathOverride: socketPath,
    onActivity: (event) => activities.push(event),
  });

  try {
    const sessionId = createSession(store);

    // Status reflects permissions from daemon.
    const status = await service.getComputerUseStatus(sessionId);
    assert.equal(status.supported, true);
    assert.equal(status.accessibility, true);
    assert.equal(status.screenRecording, true);
    assert.equal(status.forbiddenCategories.length, 4);
    assert.deepEqual(
      status.forbiddenCategories.map((entry) => entry.category),
      ["privacy", "auth", "passwordManagers", "osChrome"],
    );

    // Hard blocklist denies at Host without hitting daemon and writes audit.computer.denied.
    await assert.rejects(
      () =>
        service.executeComputerUseAction({
          sessionId,
          toolCallId: "tc-deny-host",
          toolName: "ComputerClick",
          args: { bundleId: "COM.1PASSWORD.1PASSWORD", x: 10, y: 10 },
        }),
      (err) => err?.errorCode === "forbidden_target",
    );
    const deniedByHost = store.queryAll("SELECT * FROM events WHERE type = 'audit.computer.denied'");
    assert.equal(deniedByHost.length, 1);
    assert.equal(fake.received.some((r) => r.args?.bundleId === "COM.1PASSWORD.1PASSWORD"), false);

    // Helper-side forbidden_target also writes audit.computer.denied.
    service.grantBundleAccess({ sessionId, bundleId: "com.example.helper-blocked", capability: "computer.act" });
    await assert.rejects(
      () =>
        service.executeComputerUseAction({
          sessionId,
          toolCallId: "tc-deny-helper",
          toolName: "ComputerClick",
          args: { bundleId: "com.example.helper-blocked", x: 10, y: 10 },
        }),
      (err) => err?.code === 7 && err?.errorCode === "forbidden_target",
    );
    const deniedAfterHelper = store.queryAll("SELECT * FROM events WHERE type = 'audit.computer.denied'");
    assert.equal(deniedAfterHelper.length, 2);

    // Missing bundle grant denies computer.act.
    await assert.rejects(
      () =>
        service.executeComputerUseAction({
          sessionId,
          toolCallId: "tc-no-grant",
          toolName: "ComputerLaunchApp",
          args: { bundleId: "com.apple.notes" },
        }),
      /grant required/i,
    );

    // Grant bundle access and run all 12 tools.
    const grant = service.grantBundleAccess({
      sessionId,
      bundleId: "com.apple.notes",
      capability: "computer.act",
    });
    assert.equal(grant.bundleId, "com.apple.notes");

    let lastArtifactId = null;
    for (const [index, toolName] of COMPUTER_USE_ALL_TOOLS.entries()) {
      const args = toolName === "ComputerPermissions" || toolName === "ComputerListApps" || toolName === "ComputerGrant"
        ? {}
        : {
            bundleId: "com.apple.notes",
            ref: "el_1",
            value: "hello",
            text: "hi",
            key: "Return",
            direction: "down",
            fromX: 1,
            fromY: 2,
            toX: 3,
            toY: 4,
            includeScreenshot: true,
          };
      const result = await service.executeComputerUseAction({
        sessionId,
        turnId: "turn-1",
        toolCallId: `tc-${index}`,
        toolName,
        args,
      });
      if (result.screenshotArtifact) {
        assert.equal("screenshot" in result, false);
        lastArtifactId = result.screenshotArtifact.artifactId;
        assert.match(lastArtifactId, /^artifact_[0-9a-f]{32}$/);
      }
      assert.ok(
        fake.received.some((req) => req.cmd === COMPUTER_USE_TOOL_TO_COMMAND[toolName]),
        `expected command ${COMPUTER_USE_TOOL_TO_COMMAND[toolName]}`,
      );
    }

    // Read screenshot Artifact back losslessly and verify bytes match TINY_PNG.
    assert.ok(lastArtifactId);
    const read = await readArtifactRange(
      store,
      sessionId,
      lastArtifactId,
      0,
      TINY_PNG.length + 10,
      new AbortController().signal,
    );
    assert.deepEqual(read.data, TINY_PNG);
    assert.equal(read.eof, true);
    assert.equal(read.artifact.mediaType, "image/png");

    // Audit action rows recorded for all 12 calls.
    const actionAudits = store.queryAll("SELECT * FROM events WHERE type = 'audit.computer.action'");
    assert.equal(actionAudits.length, COMPUTER_USE_ALL_TOOLS.length);

    // Activity events emitted start/end pairs for computer.act tools.
    assert.ok(activities.some((e) => e.active === true && e.toolName === "ComputerClick"));
    assert.ok(activities.some((e) => e.active === false && e.toolName === "ComputerClick"));

    // Revoking bundle grant blocks subsequent computer.act calls.
    const revoked = service.revokeComputerUseGrant({ bundleId: "com.apple.notes" });
    assert.equal(revoked.revoked, true);
    await assert.rejects(
      () =>
        service.executeComputerUseAction({
          sessionId,
          toolCallId: "tc-after-revoke",
          toolName: "ComputerClick",
          args: { bundleId: "com.apple.notes", x: 1, y: 1 },
        }),
      /grant required/i,
    );
    await store.closeAsync();
    assert.ok(fake.received.some((req) => req.cmd === "shutdown"), "store.closeAsync should send shutdown");
  } finally {
    try {
      await store.closeAsync();
    } finally {
      await fake.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("timeout and AbortSignal cancellation reject pending requests cleanly", async () => {
  const dir = makeTempDir();
  const socketPath = join(dir, "slow.sock");
  const dbPath = join(dir, "host.sqlite");
  const fake = await createFakeDaemon(socketPath, { delayCmd: "list_apps", delayMs: 400 });
  const store = new NodeHostStore(dbPath);
  const service = new ComputerUseService(store, {
    hostDataDir: dir,
    socketPathOverride: socketPath,
    requestTimeoutMs: 60,
  });

  try {
    await assert.rejects(() => service.client.send("list_apps"), /timed out/i);

    const controller = new AbortController();
    const promise = service.client.send("list_apps", undefined, { timeoutMs: 5_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(() => promise, /aborted/i);
  } finally {
    await store.close();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-macOS without overrides returns structured unsupported_platform", async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, "host.sqlite");
  const store = new NodeHostStore(dbPath);
  const prevSocket = process.env.LOOM_COMPUTER_USE_SOCKET;
  const prevHelper = process.env.LOOM_COMPUTER_USE_HELPER;
  delete process.env.LOOM_COMPUTER_USE_SOCKET;
  delete process.env.LOOM_COMPUTER_USE_HELPER;
  const service = new ComputerUseService(store, {
    hostDataDir: dir,
    platform: "linux",
    repoRoot: dir,
  });

  try {
    await assert.rejects(
      () => service.client.send("permissions"),
      (err) => err instanceof ComputerUseClientError && err.code === "unsupported_platform",
    );
  } finally {
    if (prevSocket !== undefined) process.env.LOOM_COMPUTER_USE_SOCKET = prevSocket;
    if (prevHelper !== undefined) process.env.LOOM_COMPUTER_USE_HELPER = prevHelper;
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing helper binary on macOS returns structured helper_unavailable", async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, "host.sqlite");
  const store = new NodeHostStore(dbPath);
  const prevSocket = process.env.LOOM_COMPUTER_USE_SOCKET;
  const prevHelper = process.env.LOOM_COMPUTER_USE_HELPER;
  delete process.env.LOOM_COMPUTER_USE_SOCKET;
  delete process.env.LOOM_COMPUTER_USE_HELPER;
  const service = new ComputerUseService(store, {
    hostDataDir: dir,
    platform: "darwin",
    repoRoot: dir,
  });

  try {
    await assert.rejects(
      () => service.client.send("permissions"),
      (err) => err instanceof ComputerUseClientError && err.code === "helper_unavailable",
    );
  } finally {
    if (prevSocket !== undefined) process.env.LOOM_COMPUTER_USE_SOCKET = prevSocket;
    if (prevHelper !== undefined) process.env.LOOM_COMPUTER_USE_HELPER = prevHelper;
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B1/B2 security regression: pid-only, missing bundleId, and revoke-immediately fail closed", async () => {
  const dir = makeTempDir();
  const socketPath = join(dir, "security.sock");
  const dbPath = join(dir, "host.sqlite");
  const fake = await createFakeDaemon(socketPath);
  const store = new NodeHostStore(dbPath);
  const service = new ComputerUseService(store, {
    hostDataDir: dir,
    socketPathOverride: socketPath,
  });

  try {
    const session = { id: createSession(store, "sess-cu-sec") };

    // 1. pid-only targeting an ungranted running app (pid 42 -> com.apple.finder) MUST be denied.
    await assert.rejects(
      () =>
        service.executeComputerUseAction({
          sessionId: session.id,
          turnId: "t-sec",
          toolCallId: "tc-pid-ungranted",
          toolName: "ComputerClick",
          args: { pid: 42, x: 10, y: 10 },
          requireBundleGrant: true,
        }),
      /grant required for bundle com\.apple\.finder/i,
    );

    // 2. pid-only targeting an unresolvable pid MUST fail closed.
    await assert.rejects(
      () =>
        service.executeComputerUseAction({
          sessionId: session.id,
          turnId: "t-sec",
          toolCallId: "tc-pid-unknown",
          toolName: "ComputerClick",
          args: { pid: 999999, x: 10, y: 10 },
          requireBundleGrant: true,
        }),
      /Unable to verify bundleId for target pid 999999/i,
    );

    // 3. missing bundleId/pid on computer.act and ComputerAppState MUST fail closed.
    await assert.rejects(
      () =>
        service.executeComputerUseAction({
          sessionId: session.id,
          turnId: "t-sec",
          toolCallId: "tc-missing-bundle",
          toolName: "ComputerClick",
          args: { ref: "e1" },
          requireBundleGrant: true,
        }),
      /bundleId is required/i,
    );
    await assert.rejects(
      () =>
        service.executeComputerUseAction({
          sessionId: session.id,
          turnId: "t-sec",
          toolCallId: "tc-state-missing-bundle",
          toolName: "ComputerAppState",
          args: { ref: "e1" },
        }),
      /bundleId is required/i,
    );

    // 4. Grant bundle:<bundleId> -> allow -> revokeGrant by grantId preserves session grant -> revoke all blocks immediately.
    const sessionGrant = service.grantBundleAccess({
      sessionId: session.id,
      bundleId: "com.apple.finder",
      capability: "computer.act",
    });
    const onceGrant = service.grantBundleAccess({
      sessionId: session.id,
      bundleId: "com.apple.finder",
      capability: "computer.act",
    });

    // Verified pid-only call now succeeds AND forwards resolved bundleId to helper.
    const allowed = await service.executeComputerUseAction({
      sessionId: session.id,
      turnId: "t-sec",
      toolCallId: "tc-pid-granted",
      toolName: "ComputerClick",
      args: { pid: 42, x: 10, y: 10 },
      requireBundleGrant: true,
    });
    assert.equal(allowed.delivered, true);
    const clickReq = fake.received.find((req) => req.cmd === "click");
    assert.equal(clickReq?.args?.bundleId, "com.apple.finder");

    // Revoking the ephemeral allow-once grantId leaves sessionGrant intact.
    assert.equal(
      service.revokeComputerUseGrant({
        bundleId: "com.apple.finder",
        capability: "computer.act",
        grantId: onceGrant.id,
      }).revoked,
      true,
    );
    const stillAllowed = await service.executeComputerUseAction({
      sessionId: session.id,
      turnId: "t-sec",
      toolCallId: "tc-still-granted",
      toolName: "ComputerClick",
      args: { bundleId: "com.apple.finder", x: 10, y: 10 },
      requireBundleGrant: true,
    });
    assert.equal(stillAllowed.delivered, true);
    assert.ok(sessionGrant.id);

    // Settings revokeGrant (without grantId) immediately revokes all grants for that bundleId.
    assert.equal(
      service.revokeComputerUseGrant({
        bundleId: "com.apple.finder",
        capability: "computer.act",
      }).revoked,
      true,
    );
    await assert.rejects(
      () =>
        service.executeComputerUseAction({
          sessionId: session.id,
          turnId: "t-sec",
          toolCallId: "tc-after-revoke",
          toolName: "ComputerClick",
          args: { bundleId: "com.apple.finder", x: 10, y: 10 },
          requireBundleGrant: true,
        }),
      /grant required for bundle com\.apple\.finder/i,
    );

    // Every denied attempt must have written an audit.computer.denied event.
    const deniedCount = store.queryOne(
      "SELECT COUNT(*) AS count FROM events WHERE type = 'audit.computer.denied' AND session_id = ?",
      session.id,
    );
    assert.ok(Number(deniedCount?.count ?? 0) >= 5, `expected >= 5 denied audits, got ${deniedCount?.count}`);
  } finally {
    await store.close();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveComputerUseHelperPath walks upward from 4-level bundled path apps/desktop/out/main", () => {
  const repoRoot = makeTempDir("loom-cu-nested-");
  const prevHelper = process.env.LOOM_COMPUTER_USE_HELPER;
  delete process.env.LOOM_COMPUTER_USE_HELPER;
  try {
    const helperBin = join(
      repoRoot,
      "native",
      "computer-use",
      "Loom Computer Use.app",
      "Contents",
      "MacOS",
      "LoomComputerUse",
    );
    mkdirSync(join(repoRoot, "native", "computer-use", "Loom Computer Use.app", "Contents", "MacOS"), {
      recursive: true,
    });
    writeFileSync(helperBin, "#!/bin/sh\n");
    chmodSync(helperBin, 0o755);

    const bundledDir = join(repoRoot, "apps", "desktop", "out", "main");
    mkdirSync(bundledDir, { recursive: true });

    const resolvedFromNested = resolveComputerUseHelperPath({
      searchStartDir: bundledDir,
      cwd: tmpdir(),
    });
    assert.equal(resolvedFromNested, helperBin);

    const resolvedFromCwd = resolveComputerUseHelperPath({
      searchStartDir: tmpdir(),
      cwd: join(repoRoot, "apps", "desktop"),
    });
    assert.equal(resolvedFromCwd, helperBin);

    const resourcesDir = makeTempDir("loom-cu-resources-");
    try {
      const packagedBin = join(
        resourcesDir,
        "Loom Computer Use.app",
        "Contents",
        "MacOS",
        "LoomComputerUse",
      );
      mkdirSync(join(resourcesDir, "Loom Computer Use.app", "Contents", "MacOS"), {
        recursive: true,
      });
      writeFileSync(packagedBin, "#!/bin/sh\n");
      chmodSync(packagedBin, 0o755);

      const resolvedFromResources = resolveComputerUseHelperPath({
        resourcesPath: resourcesDir,
        searchStartDir: bundledDir,
        cwd: repoRoot,
      });
      assert.equal(resolvedFromResources, packagedBin);
    } finally {
      rmSync(resourcesDir, { recursive: true, force: true });
    }
  } finally {
    if (prevHelper !== undefined) process.env.LOOM_COMPUTER_USE_HELPER = prevHelper;
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

test("missing helper binary degrades getComputerUseStatus and requestComputerUseGrant without throwing", async () => {
  const dir = makeTempDir("loom-cu-missing-");
  const dbPath = join(dir, "host.sqlite");
  const store = new NodeHostStore(dbPath);
  const prevSocket = process.env.LOOM_COMPUTER_USE_SOCKET;
  const prevHelper = process.env.LOOM_COMPUTER_USE_HELPER;
  delete process.env.LOOM_COMPUTER_USE_SOCKET;
  delete process.env.LOOM_COMPUTER_USE_HELPER;
  const service = new ComputerUseService(store, {
    hostDataDir: dir,
    platform: "darwin",
    repoRoot: dir,
  });

  try {
    const status = await service.getComputerUseStatus();
    assert.equal(status.supported, true);
    assert.equal(status.helperAvailable, false);
    assert.equal(status.helperPath, null);
    assert.equal(status.accessibility, false);
    assert.equal(status.screenRecording, false);
    assert.deepEqual(status.grants, []);
    assert.equal(status.forbiddenCategories.length, 4);
    assert.deepEqual(
      status.forbiddenCategories.map((entry) => entry.category),
      ["privacy", "auth", "passwordManagers", "osChrome"],
    );

    const grant = await service.requestComputerUseGrant();
    assert.equal(grant.prompted, false);
    assert.equal(grant.accessibility, false);
    assert.equal(grant.screenRecording, false);
    assert.match(grant.error ?? "", /not found/i);
  } finally {
    if (prevSocket !== undefined) process.env.LOOM_COMPUTER_USE_SOCKET = prevSocket;
    if (prevHelper !== undefined) process.env.LOOM_COMPUTER_USE_HELPER = prevHelper;
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("getComputerUseStatus({ refresh: true }) restarts helper daemon to clear stale macOS TCC cache", async () => {
  const dir = makeTempDir("loom-cu-tcc-refresh-");
  const socketPath = join(dir, "tcc.sock");
  const dbPath = join(dir, "host.sqlite");
  let permissionCallCount = 0;
  let shutdownCount = 0;
  const sockets = new Set();

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          const req = JSON.parse(line);
          if (req.cmd === "permissions") {
            permissionCallCount += 1;
            const grantedAfterRestart = shutdownCount > 0;
            socket.write(
              JSON.stringify({
                id: req.id,
                ok: true,
                data: {
                  supported: true,
                  accessibility: grantedAfterRestart,
                  screenRecording: grantedAfterRestart,
                  helperPath: "/fake/LoomComputerUse",
                },
              }) + "\n",
            );
          } else if (req.cmd === "shutdown") {
            shutdownCount += 1;
            socket.write(JSON.stringify({ id: req.id, ok: true, data: { stopping: true } }) + "\n");
          } else if (req.cmd === "grant") {
            socket.write(
              JSON.stringify({
                id: req.id,
                ok: true,
                data: {
                  prompted: true,
                  accessibility: false,
                  screenRecording: true,
                  openedSettings: req.args?.openSettings === true,
                  ...(req.args?.openSettings === true ? { settingsPane: "accessibility" } : {}),
                },
              }) + "\n",
            );
          }
        }
        idx = buffer.indexOf("\n");
      }
    });
  });

  await new Promise((resolveServer, rejectServer) => {
    server.once("error", rejectServer);
    server.listen(socketPath, () => {
      chmodSync(socketPath, 0o600);
      resolveServer();
    });
  });

  const store = new NodeHostStore(dbPath);
  const service = new ComputerUseService(store, {
    hostDataDir: dir,
    socketPathOverride: socketPath,
  });

  try {
    // Non-refresh read returns cached false without restarting daemon.
    const initial = await service.getComputerUseStatus();
    assert.equal(initial.accessibility, false);
    assert.equal(initial.screenRecording, false);
    assert.equal(shutdownCount, 0);

    // Explicit refresh restarts helper and immediately sees newly granted TCC state.
    const refreshed = await service.getComputerUseStatus(undefined, { refresh: true });
    assert.equal(shutdownCount, 1);
    assert.equal(permissionCallCount, 3);
    assert.equal(refreshed.accessibility, true);
    assert.equal(refreshed.screenRecording, true);

    // Grant forwards openSettings flag and returns openedSettings/settingsPane metadata.
    const grant = await service.requestComputerUseGrant({ openSettings: true });
    assert.equal(grant.prompted, true);
    assert.equal(grant.openedSettings, true);
    assert.equal(grant.settingsPane, "accessibility");
  } finally {
    await store.close();
    await new Promise((res) => {
      for (const s of sockets) s.destroy();
      server.close(() => res());
    });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("getComputerUseStatus({ refresh: true }) skips helper restart while an action or pending RPC is in flight", async () => {
  const dir = makeTempDir("loom-cu-tcc-inflight-");
  const socketPath = join(dir, "inflight.sock");
  const dbPath = join(dir, "host.sqlite");
  let shutdownCount = 0;
  let releaseDelayedClick;
  const sockets = new Set();

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          const req = JSON.parse(line);
          if (req.cmd === "permissions") {
            socket.write(
              JSON.stringify({
                id: req.id,
                ok: true,
                data: {
                  supported: true,
                  accessibility: false,
                  screenRecording: false,
                  helperPath: "/fake/LoomComputerUse",
                },
              }) + "\n",
            );
          } else if (req.cmd === "click") {
            releaseDelayedClick = () => {
              if (!socket.destroyed) {
                socket.write(
                  JSON.stringify({
                    id: req.id,
                    ok: true,
                    data: {
                      delivered: true,
                      method: "ax",
                      app: { name: "Notes", bundleId: "com.apple.notes", pid: 99 },
                    },
                  }) + "\n",
                );
              }
            };
          } else if (req.cmd === "shutdown") {
            shutdownCount += 1;
            socket.write(JSON.stringify({ id: req.id, ok: true, data: { stopping: true } }) + "\n");
          }
        }
        idx = buffer.indexOf("\n");
      }
    });
  });

  await new Promise((resolveServer, rejectServer) => {
    server.once("error", rejectServer);
    server.listen(socketPath, () => {
      chmodSync(socketPath, 0o600);
      resolveServer();
    });
  });

  const store = new NodeHostStore(dbPath);
  const service = new ComputerUseService(store, {
    hostDataDir: dir,
    socketPathOverride: socketPath,
  });

  try {
    const sessionId = createSession(store, "sess-cu-inflight");
    service.grantBundleAccess({ sessionId, bundleId: "com.apple.notes", capability: "computer.act" });

    // Start an in-flight computer.act call and wait until the daemon receives it.
    const actionPromise = service.executeComputerUseAction({
      sessionId,
      turnId: "turn-inflight",
      toolCallId: "tc-inflight-1",
      toolName: "ComputerClick",
      args: { bundleId: "com.apple.notes", x: 10, y: 10 },
    });
    const deadline = Date.now() + 2_000;
    while (!releaseDelayedClick && Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 10));
    }
    assert.ok(releaseDelayedClick, "expected daemon to receive in-flight click");

    // Refresh status while click is in flight: must NOT restart/kill the daemon.
    const during = await service.getComputerUseStatus(sessionId, { refresh: true });
    assert.equal(during.accessibility, false);
    assert.equal(shutdownCount, 0);
    assert.equal(await service.client.restart(), false);

    // Release the in-flight click and verify it completes cleanly.
    releaseDelayedClick();
    const clickResult = await actionPromise;
    assert.equal(clickResult.delivered, true);

    // Once idle, explicit refresh is allowed to restart.
    await service.getComputerUseStatus(sessionId, { refresh: true });
    assert.equal(shutdownCount, 1);
  } finally {
    releaseDelayedClick?.();
    await store.close();
    await new Promise((res) => {
      for (const s of sockets) s.destroy();
      server.close(() => res());
    });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bundle alias, mixed-case bundleId, global manual allowlist grants, and listRunningApps filtering", async () => {
  const dir = makeTempDir("loom-cu-alias-global-");
  const socketPath = join(dir, "alias.sock");
  const dbPath = join(dir, "host.sqlite");
  const sockets = new Set();

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          const req = JSON.parse(line);
          if (req.cmd === "list_apps") {
            socket.write(
              JSON.stringify({
                id: req.id,
                ok: true,
                data: {
                  apps: [
                    { name: "Shadowrocket", bundleId: "com.Liguangming.Shadowrocket", pid: 1234 },
                    { name: "System Settings", bundleId: "com.apple.systempreferences", pid: 5678 },
                  ],
                },
              }) + "\n",
            );
          } else if (req.cmd === "permissions") {
            socket.write(
              JSON.stringify({
                id: req.id,
                ok: true,
                data: { supported: true, accessibility: true, screenRecording: true },
              }) + "\n",
            );
          } else {
            socket.write(
              JSON.stringify({
                id: req.id,
                ok: true,
                data: {
                  delivered: true,
                  method: "ax",
                  app: { name: "Shadowrocket", bundleId: req.args?.bundleId ?? "", pid: 1234 },
                },
              }) + "\n",
            );
          }
        }
        idx = buffer.indexOf("\n");
      }
    });
  });

  await new Promise((resolveServer, rejectServer) => {
    server.once("error", rejectServer);
    server.listen(socketPath, () => {
      chmodSync(socketPath, 0o600);
      resolveServer();
    });
  });

  const store = new NodeHostStore(dbPath);
  const service = new ComputerUseService(store, {
    hostDataDir: dir,
    socketPathOverride: socketPath,
  });

  try {
    const sessionA = createSession(store, "sess-cu-a");
    const sessionB = createSession(store, "sess-cu-b");

    // 1. listRunningApps filters out forbidden targets and preserves real macOS bundleId casing.
    const listed = await service.listRunningApps();
    assert.deepEqual(listed.apps, [
      { name: "Shadowrocket", bundleId: "com.Liguangming.Shadowrocket", pid: 1234 },
    ]);

    // 2. Global manual grant rejects forbidden targets even without sessionId.
    assert.throws(
      () => service.grantBundleAccess({ bundleId: "COM.APPLE.SystemPreferences", capability: "computer.act" }),
      (err) => err?.errorCode === "forbidden_target",
    );

    // 3. Global manual grant with mixed case allows both sessions + bundle alias + pid-only.
    const globalGrant = service.grantBundleAccess({
      bundleId: "com.Liguangming.Shadowrocket",
      appName: "Shadowrocket",
      capability: "computer.act",
    });
    assert.equal(globalGrant.bundleId, "com.liguangming.shadowrocket");
    assert.equal(globalGrant.appName, "Shadowrocket");

    const status = await service.getComputerUseStatus(sessionB);
    assert.ok(status.grants.some((g) => g.bundleId === "com.liguangming.shadowrocket"));

    const aliasResult = await service.executeComputerUseAction({
      sessionId: sessionA,
      toolCallId: "tc-alias",
      toolName: "ComputerClick",
      args: { bundle: "COM.Liguangming.Shadowrocket", ref: "e7" },
      requireBundleGrant: true,
    });
    assert.equal(aliasResult.delivered, true);

    const pidResult = await service.executeComputerUseAction({
      sessionId: sessionB,
      toolCallId: "tc-pid",
      toolName: "ComputerTypeText",
      args: { pid: 1234, text: "hello" },
      requireBundleGrant: true,
    });
    assert.equal(pidResult.delivered, true);

    // 4. Revoking an unrelated ephemeral grantId preserves the global grant.
    const tempGrant = service.grantBundleAccess({
      sessionId: sessionA,
      bundleId: "com.liguangming.shadowrocket",
      capability: "computer.act",
    });
    assert.equal(
      service.revokeComputerUseGrant({
        bundleId: "com.liguangming.shadowrocket",
        capability: "computer.act",
        grantId: tempGrant.id,
      }).revoked,
      true,
    );
    const stillAllowed = await service.executeComputerUseAction({
      sessionId: sessionB,
      toolCallId: "tc-still-global",
      toolName: "ComputerClick",
      args: { pid: 1234, ref: "e7" },
      requireBundleGrant: true,
    });
    assert.equal(stillAllowed.delivered, true);

    // 5. Revoking by bundleId (Settings revoke) removes the global grant immediately.
    assert.equal(
      service.revokeComputerUseGrant({
        bundleId: "COM.Liguangming.Shadowrocket",
        capability: "computer.act",
      }).revoked,
      true,
    );
    await assert.rejects(
      () =>
        service.executeComputerUseAction({
          sessionId: sessionB,
          toolCallId: "tc-after-global-revoke",
          toolName: "ComputerClick",
          args: { pid: 1234, ref: "e7" },
          requireBundleGrant: true,
        }),
      /grant required for bundle com\.liguangming\.shadowrocket/i,
    );
  } finally {
    await store.close();
    await new Promise((res) => {
      for (const s of sockets) s.destroy();
      server.close(() => res());
    });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ComputerClick returns post-action screenshotArtifact readable via readArtifactRange and respects includeScreenshot", async () => {
  const dir = makeTempDir("loom-cu-click-shot-");
  const socketPath = join(dir, "click-shot.sock");
  const dbPath = join(dir, "host.sqlite");
  const fake = await createFakeDaemon(socketPath);
  const store = new NodeHostStore(dbPath);
  const service = new ComputerUseService(store, {
    hostDataDir: dir,
    socketPathOverride: socketPath,
  });

  try {
    const sessionId = createSession(store, "sess-cu-click-shot");
    service.grantBundleAccess({
      sessionId,
      bundleId: "com.liguangming.Shadowrocket",
      capability: "computer.act",
    });

    const clickRes = await service.executeComputerUseAction({
      sessionId,
      toolCallId: "tc-click-shot-1",
      toolName: "ComputerClick",
      args: { bundleId: "com.liguangming.Shadowrocket", ref: "e1" },
      requireBundleGrant: true,
    });
    assert.equal(clickRes.delivered, true);
    assert.equal("screenshot" in clickRes, false);
    assert.ok(clickRes.screenshotArtifact, "expected ComputerClick to return screenshotArtifact");
    assert.match(clickRes.screenshotArtifact.artifactId, /^artifact_[0-9a-f]{32}$/);

    const read = await readArtifactRange(
      store,
      sessionId,
      clickRes.screenshotArtifact.artifactId,
      0,
      TINY_PNG.length + 10,
      new AbortController().signal,
    );
    assert.deepEqual(read.data, TINY_PNG);
    assert.equal(read.eof, true);

    const noShotRes = await service.executeComputerUseAction({
      sessionId,
      toolCallId: "tc-click-no-shot",
      toolName: "ComputerClick",
      args: { bundleId: "com.liguangming.shadowrocket", ref: "e1", includeScreenshot: false },
      requireBundleGrant: true,
    });
    assert.equal(noShotRes.delivered, true);
    const noShotReq = fake.received.findLast((req) => req.cmd === "click");
    assert.equal(noShotReq?.args?.includeScreenshot, false);
  } finally {
    await store.close();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveTargetBundle returns forbidden apps and helper errors map to proper gRPC codes (BUG-4, BUG-10)", async () => {
  const dir = makeTempDir("loom-cu-errors-");
  const socketPath = join(dir, "cu.sock");
  const dbPath = join(dir, "host.sqlite");
  const { createServer } = await import("node:net");
  const sockets = new Set();
  const server = createServer((sock) => {
    sockets.add(sock);
    sock.setEncoding("utf8");
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        if (!line) continue;
        const req = JSON.parse(line);
        if (req.cmd === "list_apps") {
          sock.write(`${JSON.stringify({
            id: req.id,
            ok: true,
            data: {
              apps: [
                { name: "Dock", bundleId: "com.apple.dock", pid: 426, hidden: false, windowCount: 1 },
                { name: "Calculator", bundleId: "com.apple.calculator", pid: 555, hidden: false, windowCount: 1 },
              ],
            },
          })}\n`);
        } else if (req.cmd === "get_app_state" && req.args?.pid === 999) {
          sock.write(`${JSON.stringify({
            id: req.id,
            ok: false,
            error: {
              code: "invalid_arg",
              message: "pid 999 belongs to 'com.apple.finder', which does not match bundleId 'com.apple.calculator'.",
            },
          })}\n`);
        } else if (req.cmd === "get_app_state" && req.args?.pid === 426) {
          sock.write(`${JSON.stringify({
            id: req.id,
            ok: false,
            error: {
              code: "forbidden_target",
              message: "Target application 'com.apple.dock' is on the hard security blocklist.",
            },
          })}\n`);
        } else {
          sock.write(`${JSON.stringify({ id: req.id, ok: true, data: {} })}\n`);
        }
      }
    });
    sock.on("close", () => sockets.delete(sock));
  });
  await new Promise((res) => server.listen(socketPath, res));

  const store = new NodeHostStore(dbPath);
  const service = new ComputerUseService(store, {
    hostDataDir: dir,
    platform: "darwin",
    socketPathOverride: socketPath,
  });
  try {
    const sessionId = createSession(store, "sess-cu-errors");

    // BUG-4: resolveTargetBundle exposes forbidden bundle for fail-closed policy checks.
    const dock = await service.resolveTargetBundle(426);
    assert.deepEqual(dock, { bundleId: "com.apple.dock", name: "Dock", forbidden: true });
    const calc = await service.resolveTargetBundle(555);
    assert.deepEqual(calc, { bundleId: "com.apple.calculator", name: "Calculator", forbidden: false });
    const missing = await service.resolveTargetBundle(777);
    assert.deepEqual(missing, { bundleId: null, forbidden: false });

    // BUG-10: helper invalid_arg -> gRPC INVALID_ARGUMENT (3), forbidden_target -> PERMISSION_DENIED (7).
    await assert.rejects(
      () =>
        service.executeComputerUseAction({
          sessionId,
          toolCallId: "tc-mismatch",
          toolName: "ComputerAppState",
          args: { bundleId: "com.apple.calculator", pid: 999 },
        }),
      (err) => err?.code === 3 && err?.errorCode === "invalid_arg",
    );

    await assert.rejects(
      () =>
        service.executeComputerUseAction({
          sessionId,
          toolCallId: "tc-forbidden-helper",
          toolName: "ComputerAppState",
          args: { bundleId: "com.apple.calculator", pid: 426 },
        }),
      (err) => err?.code === 7 && err?.errorCode === "forbidden_target",
    );
  } finally {
    await store.close();
    await new Promise((res) => {
      for (const s of sockets) s.destroy();
      server.close(() => res());
    });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("screenshotError is normalized strictly and screen_locked maps to gRPC FAILED_PRECONDITION (9)", async () => {
  const dir = makeTempDir("loom-cu-shoterr-");
  const socketPath = join(dir, "shoterr.sock");
  const dbPath = join(dir, "host.sqlite");
  const { createServer } = await import("node:net");
  const sockets = new Set();
  const server = createServer((sock) => {
    sockets.add(sock);
    sock.setEncoding("utf8");
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        if (!line) continue;
        const req = JSON.parse(line);
        if (req.cmd === "get_app_state" && req.args?.pid === 101) {
          sock.write(`${JSON.stringify({
            id: req.id,
            ok: true,
            data: {
              app: { name: "Calculator", bundleId: "com.apple.calculator", pid: 101 },
              elements: [],
              screenshotError: {
                code: "screen_locked",
                message: "macOS screen is locked; unlock the display to capture windows.",
                extraField: "should-be-stripped",
              },
            },
          })}\n`);
        } else if (req.cmd === "get_app_state" && req.args?.pid === 102) {
          sock.write(`${JSON.stringify({
            id: req.id,
            ok: true,
            data: {
              app: { name: "Calculator", bundleId: "com.apple.calculator", pid: 102 },
              elements: [],
              screenshotError: { code: "   ", message: 123 },
            },
          })}\n`);
        } else if (req.cmd === "get_app_state" && req.args?.pid === 103) {
          sock.write(`${JSON.stringify({
            id: req.id,
            ok: false,
            error: {
              code: "screen_locked",
              message: "macOS screen is locked; unlock the display to capture windows.",
            },
          })}\n`);
        } else if (req.cmd === "list_apps") {
          sock.write(`${JSON.stringify({
            id: req.id,
            ok: true,
            data: {
              apps: [
                { name: "Calculator", bundleId: "com.apple.calculator", pid: 101, hidden: false, windowCount: 1 },
                { name: "Calculator", bundleId: "com.apple.calculator", pid: 102, hidden: false, windowCount: 1 },
                { name: "Calculator", bundleId: "com.apple.calculator", pid: 103, hidden: false, windowCount: 1 },
              ],
            },
          })}\n`);
        } else {
          sock.write(`${JSON.stringify({ id: req.id, ok: true, data: {} })}\n`);
        }
      }
    });
    sock.on("close", () => sockets.delete(sock));
  });
  await new Promise((res) => server.listen(socketPath, res));

  const store = new NodeHostStore(dbPath);
  const service = new ComputerUseService(store, {
    hostDataDir: dir,
    platform: "darwin",
    socketPathOverride: socketPath,
  });
  try {
    const sessionId = createSession(store, "sess-cu-shoterr");

    const lockedState = await service.executeComputerUseAction({
      sessionId,
      toolCallId: "tc-shoterr-locked",
      toolName: "ComputerAppState",
      args: { bundleId: "com.apple.calculator", pid: 101 },
    });
    assert.deepEqual(lockedState.screenshotError, {
      code: "screen_locked",
      message: "macOS screen is locked; unlock the display to capture windows.",
    });

    const malformedState = await service.executeComputerUseAction({
      sessionId,
      toolCallId: "tc-shoterr-malformed",
      toolName: "ComputerAppState",
      args: { bundleId: "com.apple.calculator", pid: 102 },
    });
    assert.equal("screenshotError" in malformedState, false);

    await assert.rejects(
      () =>
        service.executeComputerUseAction({
          sessionId,
          toolCallId: "tc-err-locked",
          toolName: "ComputerAppState",
          args: { bundleId: "com.apple.calculator", pid: 103 },
        }),
      (err) => err?.code === 9 && err?.errorCode === "screen_locked",
    );
  } finally {
    await store.close();
    await new Promise((res) => {
      for (const s of sockets) s.destroy();
      server.close(() => res());
    });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("activity events cover ComputerAppState (observe) and act tools with toolCallId, appName caching, and skip lightweight queries", async () => {
  const dir = makeTempDir("loom-cu-activity-");
  const dbPath = join(dir, "host.sqlite");
  const socketPath = join(dir, "cu.sock");
  const sockets = new Set();
  const server = createServer((sock) => {
    sockets.add(sock);
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        let result = { ok: true };
        if (msg.cmd === "permissions") {
          result = { accessibility: true, screenRecording: true };
        } else if (msg.cmd === "list_apps") {
          result = {
            apps: [{ name: "Calculator", bundleId: "com.apple.calculator", pid: 777 }],
          };
        } else if (msg.cmd === "get_app_state") {
          result = {
            app: { name: "Calculator", bundleId: "com.apple.calculator", pid: 777 },
            elements: [],
          };
        } else if (msg.cmd === "click") {
          result = { delivered: true };
        }
        sock.write(`${JSON.stringify({ id: msg.id, ok: true, data: result })}\n`);
      }
    });
    sock.on("close", () => sockets.delete(sock));
  });
  await new Promise((res) => server.listen(socketPath, res));

  const store = new NodeHostStore(dbPath);
  const events = [];
  const service = new ComputerUseService(store, {
    hostDataDir: dir,
    platform: "darwin",
    socketPathOverride: socketPath,
    onActivity: (event) => events.push(event),
  });
  try {
    const sessionId = createSession(store, "sess-cu-activity");

    // Lightweight global queries must NOT emit activity events.
    await service.executeComputerUseAction({
      sessionId,
      toolCallId: "tc-perms",
      toolName: "ComputerPermissions",
      args: {},
    });
    await service.executeComputerUseAction({
      sessionId,
      toolCallId: "tc-list",
      toolName: "ComputerListApps",
      args: {},
    });
    assert.equal(events.length, 0);

    // ComputerAppState emits exactly 1 pair (observe) with toolCallId + appName.
    await service.executeComputerUseAction({
      sessionId,
      turnId: "turn-1",
      toolCallId: "tc-state-1",
      toolName: "ComputerAppState",
      args: { pid: 777 },
    });
    assert.equal(events.length, 2);
    assert.equal(events[0].active, true);
    assert.equal(events[0].phase, "observe");
    assert.equal(events[0].toolCallId, "tc-state-1");
    assert.equal(events[0].appName, "Calculator");
    assert.equal(events[0].bundleId, "com.apple.calculator");
    assert.equal(events[1].active, false);
    assert.equal(events[1].phase, "observe");
    assert.equal(events[1].toolCallId, "tc-state-1");
    assert.equal(events[1].appName, "Calculator");

    // Act tool reuses cached appName even when response omits `app`.
    service.grantBundleAccess({
      sessionId,
      bundleId: "com.apple.calculator",
      capability: "computer.act",
    });
    await service.executeComputerUseAction({
      sessionId,
      turnId: "turn-1",
      toolCallId: "tc-click-1",
      toolName: "ComputerClick",
      args: { bundleId: "com.apple.calculator", x: 10, y: 10 },
      requireBundleGrant: true,
    });
    assert.equal(events.length, 4);
    assert.equal(events[2].active, true);
    assert.equal(events[2].phase, "act");
    assert.equal(events[2].toolCallId, "tc-click-1");
    assert.equal(events[2].appName, "Calculator");
    assert.equal(events[3].active, false);
    assert.equal(events[3].phase, "act");
    assert.equal(events[3].toolCallId, "tc-click-1");
    assert.equal(events[3].appName, "Calculator");
  } finally {
    await store.close();
    await new Promise((res) => {
      for (const s of sockets) s.destroy();
      server.close(() => res());
    });
    rmSync(dir, { recursive: true, force: true });
  }
});
