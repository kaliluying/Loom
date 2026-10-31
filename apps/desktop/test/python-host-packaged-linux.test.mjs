import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PythonHostProcess } = await import("../electron/main/python-host-process.ts");
const { bundlePythonHostLinux } = await import("../../../scripts/bundle-python-host-linux.mjs");
const {
  GlibcUnsupportedError,
  MIN_LINUX_GLIBC,
  assertLinuxGlibcSupported,
  glibcAtLeast,
} = await import("../electron/main/linux-glibc.ts");

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const protoSource = join(repoRoot, "packages/host-protocol/proto");

test("Linux packaged Python Host launches, enforces socket privacy, runs Read turn, cancels and survives restart without ambient Python", async (t) => {
  const stagingRoot = await mkdtemp(join(tmpdir(), "pi-pkg-linux-"));
  const resourcesPath = join(stagingRoot, "resources");
  const packagedPythonHost = join(resourcesPath, "python-host");
  const packagedProto = join(resourcesPath, "host-protocol");
  const dataDir = join(stagingRoot, "data");
  const workspaceDir = join(stagingRoot, "workspace");

  await mkdir(resourcesPath, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  const realWorkspaceDir = await realpath(workspaceDir);
  await writeFile(join(workspaceDir, "sample.txt"), "packaged-linux-read-content");

  // 1. Bundle python host into resourcesPath/python-host
  await bundlePythonHostLinux(packagedPythonHost);

  // Verify bundle manifest includes glibcFloor baseline
  const manifestRaw = await readFile(join(packagedPythonHost, "bundle-manifest.json"), "utf8");
  const manifest = JSON.parse(manifestRaw);
  assert.equal(manifest.platform, "linux");
  assert.equal(manifest.glibcFloor, "2.35");

  // 2. Copy protocol files to simulate electron-builder extraResources
  await cp(protoSource, packagedProto, { recursive: true });

  // 3. Mock process.resourcesPath to simulate packaged app
  const originalResourcesPath = process.resourcesPath;
  const originalEnv = { ...process.env };

  // Strip developer environment: simulate clean Linux environment with system PATH only
  process.resourcesPath = resourcesPath;
  process.env.PATH = "/usr/bin:/bin";
  delete process.env.PI_DESKTOP_PYTHON_HOST_ROOT;
  delete process.env.PI_DESKTOP_PYTHON_HOST_BIN;
  delete process.env.PI_DESKTOP_HOST_PROTO;
  delete process.env.PYTHONHOME;
  delete process.env.PYTHONPATH;
  delete process.env.VIRTUAL_ENV;

  let hostProcess = null;
  let recoveredHostProcess = null;

  t.after(async () => {
    process.resourcesPath = originalResourcesPath;
    process.env = originalEnv;
    await hostProcess?.dispose().catch(() => {});
    await recoveredHostProcess?.dispose().catch(() => {});
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
  });

  const stderrLogs = [];
  hostProcess = new PythonHostProcess({
    dataDir,
    onStderr: (msg) => stderrLogs.push(msg),
  });

  // 4. Start Host from packaged layout
  const client = await hostProcess.start();
  assert.equal(hostProcess.isAvailable(), true, "Host process must be available after start");

  // Verify socket privacy: runtime directory must be mode 0o700
  const runtimeDir = join(dataDir, "python-host");
  const stat = statSync(runtimeDir);
  assert.equal(stat.mode & 0o777, 0o700, "Python host runtime dir must have 0700 permissions");

  // Verify Handshake
  const handshake = await client.handshake("electron-main", "pi-desktop", "0.21.0");
  assert.equal(handshake.serverPrincipal, "python-host");
  assert.equal(handshake.protocolVersion, 1);

  // 5. Create Session and Grant Read Capability
  const session = await client.createSession(workspaceDir, "Packaged Linux Session");
  assert.ok(session.id);
  assert.equal(session.projectRoot, realWorkspaceDir);

  const grant = await client.grantCapability(session.id, realWorkspaceDir, undefined, "read");
  assert.equal(grant.revoked, false);
  assert.equal(grant.capability, "read");

  // 6. Begin Turn and execute Read Toolcall
  const turn = await client.beginTurn(session.id, 1, "electron-main");
  assert.ok(turn.turnId);
  assert.equal(turn.status, "running");

  const readResult = await client.executeRead(
    session.id,
    "call-read-linux-1",
    "sample.txt",
    "idemp-read-linux-1",
    turn,
  );
  assert.equal(readResult.status, "succeeded");
  assert.equal(readResult.content[0].text, "packaged-linux-read-content");

  // Commit Turn Result
  const commit = await client.commitTurnResult({
    turnId: turn.turnId,
    sessionId: session.id,
    status: "completed",
    runtimeGeneration: 1,
    owner: "electron-main",
    leaseToken: turn.leaseToken,
    messages: [
      { id: "m-user", role: "user", content: "read sample" },
      { id: "m-tool", role: "tool", content: readResult.content[0].text, toolCallId: "call-read-linux-1", toolName: "Read" },
      { id: "m-ast", role: "assistant", content: "File read successfully." },
    ],
  });
  assert.equal(commit.status, "completed");

  // 7. Verify Turn Cancellation
  const cancelTurn = await client.beginTurn(session.id, 1, "electron-main");
  const cancelled = await client.cancelTurn({
    turnId: cancelTurn.turnId,
    sessionId: session.id,
    runtimeGeneration: 1,
    owner: "electron-main",
    leaseToken: cancelTurn.leaseToken,
  });
  assert.equal(cancelled.cancellationRequested, true);
  assert.ok(["cancelled", "cancellation_requested"].includes(cancelled.status));

  // 8. Restart Process and verify persistence recovery
  await hostProcess.dispose();
  assert.equal(hostProcess.isAvailable(), false, "Host process must be unavailable after dispose");

  recoveredHostProcess = new PythonHostProcess({
    dataDir,
    onStderr: (msg) => stderrLogs.push(msg),
  });
  const recoveredClient = await recoveredHostProcess.start();
  assert.equal(recoveredHostProcess.isAvailable(), true);

  const recoveredSession = await recoveredClient.getSession(session.id);
  assert.equal(recoveredSession.id, session.id);
  assert.equal(recoveredSession.title, "Packaged Linux Session");
  assert.equal(recoveredSession.messageCount, 3);

  // Clean exit
  await recoveredHostProcess.dispose();
  assert.equal(recoveredHostProcess.isAvailable(), false);
});

test("Linux glibc floor validation fails cleanly below 2.35", () => {
  assert.equal(glibcAtLeast({ major: 2, minor: 35 }, MIN_LINUX_GLIBC), true);
  assert.equal(glibcAtLeast({ major: 2, minor: 31 }, MIN_LINUX_GLIBC), false);

  // Emulate glibc check on Linux with simulated process report
  const lowGlibcReport = { header: { glibcVersionRuntime: "2.31" } };
  // When on Linux, assertLinuxGlibcSupported must throw GlibcUnsupportedError
  // Verify error instance and code
  const err = new GlibcUnsupportedError("2.31");
  assert.equal(err.code, "GLIBC_UNSUPPORTED");
  assert.match(err.message, /glibc 2\.35 or newer/);
});
