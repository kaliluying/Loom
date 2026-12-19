import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, readFileSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app } from "electron";
import {
  FallbackLocalHostProcess,
  resolveLocalHostKind,
} from "./local-host-process.ts";
import { NodeHostProcess } from "./node-host-process.ts";
import { PythonHostProcess } from "./python-host-process.ts";
import { PythonHostBridge } from "./python-host-bridge.ts";
import { PythonHostClient } from "./python-host-client.ts";

const profile = process.env.PI_PYTHON_HOST_TEST_PROFILE;
if (!profile) {
  throw new Error("Node Host Electron E2E requires an isolated profile directory");
}

app.setPath("userData", profile);
app.setPath("sessionData", profile);

async function waitForProcessGone(pid: number): Promise<void> {
  await waitFor(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      throw error;
    }
  }, 5_000, `process ${pid} to exit`);
}

async function waitFor(condition: () => boolean, timeoutMs: number, description: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for " + description);
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 25));
  }
}

async function verifyNodeFallbackToPython(parentProfile: string): Promise<void> {
  const fallbackProfile = join(parentProfile, "f");
  const workspaceDir = join(fallbackProfile, "w");
  const failingEntry = join(parentProfile, "node-host-failing-entry.js");
  await mkdir(fallbackProfile, { recursive: true, mode: 0o700 });
  await mkdir(workspaceDir, { recursive: true, mode: 0o700 });
  await writeFile(failingEntry, "process.exit(42);\n", "utf8");

  const previousEntry = process.env.LOOM_NODE_HOST_ENTRY;
  if (previousEntry === undefined) delete process.env.LOOM_NODE_HOST_ENTRY;
  const primary = new NodeHostProcess({ dataDir: fallbackProfile });
  const fallback = new PythonHostProcess({ dataDir: fallbackProfile });
  const host = new FallbackLocalHostProcess(primary, fallback);
  try {
    const nodeClient = await host.start();
    const nodePid = primary.getPid();
    assert.ok(typeof nodePid === "number" && nodePid > 0, "fallback probe Node pid must be present");
    const created = await nodeClient.createSession(workspaceDir, "fallback recovery", "fallback-key");

    process.kill(nodePid, "SIGKILL");
    await waitFor(() => !primary.isAvailable(), 5_000, "Node Host crash to be observed");
    await waitForProcessGone(nodePid);
    process.env.LOOM_NODE_HOST_ENTRY = failingEntry;

    const pythonClient = await host.start();
    assert.equal(pythonClient, fallback.getClient());
    assert.equal((await pythonClient.health()).status, "SERVING");
    assert.equal((await pythonClient.getSession(created.id)).title, "fallback recovery");

    process.env.LOOM_NODE_HOST_ENTRY = failingEntry;
    assert.equal(await host.start(), pythonClient);
  } finally {
    await host.dispose();
    if (previousEntry === undefined) delete process.env.LOOM_NODE_HOST_ENTRY;
    else process.env.LOOM_NODE_HOST_ENTRY = previousEntry;
  }
}

async function verifyUnsafeEndpointsRejected(parentProfile: string): Promise<void> {
  // 1. Loose 0755 state directory must fail closed without silent chmod.
  const looseProfile = await mkdtemp(join(parentProfile, "unsafe-dir-"));
  const looseRuntimeDir = join(looseProfile, "python-host");
  await mkdir(looseRuntimeDir, { mode: 0o755 });
  chmodSync(looseRuntimeDir, 0o755);
  const looseHost = new NodeHostProcess({ dataDir: looseProfile });
  await assert.rejects(looseHost.start());
  assert.equal(existsSync(join(looseRuntimeDir, "host.sqlite")), false);
  await looseHost.dispose();

  // 2. Pre-existing regular file at host.sock must fail closed and preserve file contents.
  const fileProfile = await mkdtemp(join(parentProfile, "unsafe-file-"));
  const fileRuntimeDir = join(fileProfile, "python-host");
  await mkdir(fileRuntimeDir, { mode: 0o700 });
  const regularSocketPath = join(fileRuntimeDir, "host.sock");
  await writeFile(regularSocketPath, "keep-regular-file", "utf8");
  const fileHost = new NodeHostProcess({ dataDir: fileProfile });
  await assert.rejects(fileHost.start());
  assert.equal(readFileSync(regularSocketPath, "utf8"), "keep-regular-file");
  assert.equal(existsSync(join(fileRuntimeDir, "host.sqlite")), false);
  await fileHost.dispose();

  // 3. Pre-existing symlink at host.sock must fail closed and leave symlink + target intact.
  const symlinkProfile = await mkdtemp(join(parentProfile, "unsafe-link-"));
  const symlinkRuntimeDir = join(symlinkProfile, "python-host");
  await mkdir(symlinkRuntimeDir, { mode: 0o700 });
  const targetFile = join(symlinkRuntimeDir, "target.txt");
  await writeFile(targetFile, "keep-target", "utf8");
  const symlinkSocketPath = join(symlinkRuntimeDir, "host.sock");
  symlinkSync(targetFile, symlinkSocketPath);
  const symlinkHost = new NodeHostProcess({ dataDir: symlinkProfile });
  await assert.rejects(symlinkHost.start());
  assert.equal(lstatSync(symlinkSocketPath).isSymbolicLink(), true);
  assert.equal(readFileSync(targetFile, "utf8"), "keep-target");
  await symlinkHost.dispose();
}

void app.whenReady().then(async () => {
  const primaryDataDir = join(profile, "primary-data");
  const workspaceDir = join(profile, "workspace");
  await mkdir(primaryDataDir, { recursive: true, mode: 0o700 });
  await mkdir(workspaceDir, { recursive: true, mode: 0o700 });

  assert.equal(resolveLocalHostKind(undefined, {}), "python");
  assert.equal(resolveLocalHostKind(undefined, { LOOM_HOST_LAUNCHER: "node" }), "node");

  const nodeHost = new NodeHostProcess({
    dataDir: primaryDataDir,
    onStderr: (text) => process.stderr.write(text),
  });

  try {
    await verifyUnsafeEndpointsRejected(profile);

    // 1. Launch utilityProcess Node Host, wire production client & bridge, verify auth/capabilities.
    const client = await nodeHost.start();
    const firstPid = nodeHost.getPid();
    assert.ok(typeof firstPid === "number" && firstPid > 0, "utilityProcess pid must be present");
    assert.equal(nodeHost.isAvailable(), true);

    const bridge = new PythonHostBridge(primaryDataDir, client, nodeHost);
    assert.equal(bridge.isAvailable(), true);
    const listedViaBridge = await bridge.call<{ sessions: Array<{ id: string }> }>("session.list");
    assert.deepEqual(listedViaBridge.sessions, []);

    const runtimeDir = join(primaryDataDir, "python-host");
    const socketPath = join(runtimeDir, "host.sock");
    assert.equal(lstatSync(socketPath).mode & 0o777, 0o600);

    // Reject wrong token on private Unix socket even while Main client is active.
    const unauthorizedClient = new PythonHostClient({
      socketPath,
      authToken: "0".repeat(64),
    });
    try {
      await unauthorizedClient.connect();
      await assert.rejects(
        unauthorizedClient.health(),
        (error: Error & { code?: number }) => error.code === 16,
      );
    } finally {
      unauthorizedClient.close();
    }

    // Reject non-main handshake principal.
    await assert.rejects(
      client.handshake("plugin"),
      (error: Error & { code?: number }) => error.code === 7,
    );

    // 2. Create Session via bridge (Renderer/Agent Runtime path) and verify idempotent retry & conflict.
    const createdViaBridge = await bridge.call<{ session: { id: string; title: string } }>(
      "session.create",
      {
        projectPath: workspaceDir,
        title: "electron utility session",
      },
    );
    assert.ok(createdViaBridge.session.id.startsWith("sess_"));

    const created = await client.createSession(
      workspaceDir,
      "electron keyed session",
      "electron-create-key",
    );
    const retried = await Promise.all(
      Array.from({ length: 4 }, () =>
        client.createSession(workspaceDir, "electron keyed session", "electron-create-key"),
      ),
    );
    assert.ok(retried.every((item) => item.id === created.id && item.title === created.title));

    await assert.rejects(
      client.createSession(workspaceDir, "conflicting title", "electron-create-key"),
      (error: Error & { code?: number }) => error.code === 6,
    );
    await assert.rejects(
      client.executeDesktopRpc("network.configureSystemProxyRelay", {}),
      (error: Error & { code?: number }) => error.code === 12,
    );

    // 3. Dispose cleanly: utilityProcess terminates and owned socket is removed, lockfile remains.
    await bridge.dispose();
    await nodeHost.dispose();
    assert.equal(nodeHost.isAvailable(), false);
    await waitForProcessGone(firstPid);
    assert.equal(existsSync(socketPath), false);
    assert.equal(existsSync(`${socketPath}.lock`), true);

    // 4. Restart Node Host on the same database and verify Session + event stream recovery.
    const restartedClient = await nodeHost.start();
    const secondPid = nodeHost.getPid();
    assert.ok(typeof secondPid === "number" && secondPid !== firstPid);

    const staleAuthClient = new PythonHostClient({
      socketPath,
      authToken: "f".repeat(64),
    });
    try {
      await staleAuthClient.connect();
      await assert.rejects(
        staleAuthClient.health(),
        (error: Error & { code?: number }) => error.code === 16,
      );
    } finally {
      staleAuthClient.close();
    }

    const recovered = await restartedClient.getSession(created.id);
    assert.equal(recovered.id, created.id);
    assert.equal(recovered.title, "electron keyed session");

    const retriedAfterRestart = await restartedClient.createSession(
      workspaceDir,
      "electron keyed session",
      "electron-create-key",
    );
    assert.equal(retriedAfterRestart.id, created.id);

    const beforeRenameSnapshot = await restartedClient.getSnapshot(created.id);
    assert.equal(beforeRenameSnapshot.events[0]?.type, "session.created");

    const renameStream = restartedClient.subscribeEvents(
      created.id,
      beforeRenameSnapshot.eventRevision,
    );
    const nextRenameEvent = new Promise<string>((resolveEvent, rejectEvent) => {
      const timer = setTimeout(() => {
        renameStream.cancel();
        rejectEvent(new Error("Timed out waiting for session.renamed in Electron E2E"));
      }, 5_000);
      renameStream.on("data", (event) => {
        if (event.type !== "session.renamed") return;
        clearTimeout(timer);
        renameStream.cancel();
        resolveEvent(event.type);
      });
      renameStream.once("error", (error: Error & { code?: number }) => {
        if (error.code === 1) return;
        clearTimeout(timer);
        rejectEvent(error);
      });
    });
    nextRenameEvent.catch(() => {});

    const restartedBridge = new PythonHostBridge(primaryDataDir, restartedClient, nodeHost);
    const renameResult = await restartedBridge.call<{ ok: boolean }>("session.rename", {
      id: created.id,
      title: "electron utility renamed",
    });
    assert.equal(renameResult.ok, true);
    assert.equal(await nextRenameEvent, "session.renamed");
    assert.equal((await restartedClient.getSession(created.id)).title, "electron utility renamed");

    // 5. A crashed Node Host falls back to Python and recovers the same profile.
    await verifyNodeFallbackToPython(profile);

    // 6. Final shutdown & cleanup verification.
    await restartedBridge.dispose();
    await nodeHost.dispose();
    await waitForProcessGone(secondPid);
    assert.equal(existsSync(socketPath), false);

    console.log("node-host-electron-startup: PASS");
    app.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.stack : String(error));
    if (error instanceof AggregateError) {
      console.error(error.errors.map((cause) => cause instanceof Error ? cause.stack : String(cause)).join("\n---\n"));
    }
    await nodeHost.dispose().catch(() => {});
    app.exit(1);
  }
});
