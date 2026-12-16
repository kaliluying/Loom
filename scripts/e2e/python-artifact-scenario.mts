import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { PythonHostAgent } from "../../apps/desktop/electron/main/python-host-agent.ts";
import { resolveHostLauncher, type HostLauncher } from "./host-control-launcher.mts";
import { startProviderFixture } from "./python-host-scenario.mts";

const code = (expected: number) => (error: unknown) =>
  !!error && typeof error === "object" && "code" in error && error.code === expected;

export async function runArtifactScenario(
  launcher: HostLauncher = resolveHostLauncher(),
  scratchParent = tmpdir(),
) {
  const root = await mkdtemp(join(scratchParent, "pi-artifacts-"));
  const project = join(root, "project");
  const data = Buffer.from("immutable Read fixture\n".repeat(10_000));
  await mkdir(project);
  await writeFile(join(project, "LARGE.txt"), data);
  await writeFile(join(project, "BINARY.bin"), Buffer.from([0, 255, 23, 0, 128]));
  let host = await launcher.start({ root });
  const fixture = await startProviderFixture();
  let agent: PythonHostAgent | undefined;
  try {
    await host.client.handshake("electron-main");
    const session = await host.client.createSession(project, "Artifact owner");
    const foreign = await host.client.createSession(project, "Another Session");
    await host.client.grantCapability(session.id, project);
    agent = new PythonHostAgent({ client: host.client });
    const turn = await agent.runTurn({
      sessionId: session.id, projectPath: project,
      provider: fixture.provider, content: "large read through Python Host",
    });
    assert.equal(turn.result.status, "completed");
    const tool = turn.result.messagesJson.map((json) => JSON.parse(json))
      .find((message) => message.role === "tool");
    const artifact = tool.toolResult.details.artifact;
    assert.equal(artifact.sessionId, session.id);
    assert.equal(artifact.size, data.length);
    assert.equal(artifact.sha256, createHash("sha256").update(data).digest("hex"));
    assert.ok(JSON.stringify(tool).length < 48_000, "transcript must retain only a bounded preview and identity");
    assert.equal(await readFile(join(root, "host.sqlite.artifacts", artifact.id), "utf8"), data.toString());
    await assert.rejects(readFile(join(project, artifact.id)), { code: "ENOENT" });
    await assert.rejects(host.client.readArtifact({ sessionId: foreign.id, artifactId: artifact.id, offset: 0, length: 100 }), code(7));
    await assert.rejects(host.client.readArtifact({ sessionId: session.id, artifactId: artifact.id, offset: 0, length: 65_537 }), code(3));
    const chunk = await host.client.readArtifact({ sessionId: session.id, artifactId: artifact.id, offset: 17, length: 113 });
    assert.deepEqual(Buffer.from(chunk.data), data.subarray(17, 130));
    assert.equal(chunk.eof, false);
    // Active server cancellation is synchronized in test_artifact_cancellation.py.
    const cancellation = new AbortController();
    cancellation.abort();
    await assert.rejects(host.client.readArtifact({
      sessionId: session.id, artifactId: artifact.id, offset: 0, length: 65_536,
    }, cancellation.signal), code(1));
    const binary = await host.client.executeRead(session.id, "binary", "BINARY.bin", "binary");
    assert.equal(binary.artifact?.mediaType, "application/octet-stream");
    assert.equal(binary.artifact?.size, 5);
    const binaryChunk = await host.client.readArtifact({ sessionId: session.id, artifactId: binary.artifact!.id, offset: 0, length: 5 });
    assert.deepEqual(Buffer.from(binaryChunk.data), Buffer.from([0, 255, 23, 0, 128]));
    await agent.dispose();
    agent = undefined;
    await host.stop();
    host = await launcher.start({ root });
    await host.client.handshake("electron-main");
    const restored = await host.client.readArtifact({ sessionId: session.id, artifactId: artifact.id, offset: data.length - 23, length: 100 });
    assert.deepEqual(Buffer.from(restored.data), data.subarray(-23));
    assert.equal(restored.eof, true);
    assert.ok((await host.client.getSession(session.id)).messagesJson!.some((json) => json.includes(artifact.id)));
    // Retrieval validates the snapshot itself, independent of the mutable source.
    await writeFile(join(project, "LARGE.txt"), "changed source");
    const original = await host.client.readArtifact({ sessionId: session.id, artifactId: artifact.id, offset: 0, length: 20 });
    assert.deepEqual(Buffer.from(original.data), data.subarray(0, 20));
    const artifactPath = join(root, "host.sqlite.artifacts", artifact.id);
    const { chmod } = await import("node:fs/promises");
    await chmod(artifactPath, 0o600);
    await writeFile(artifactPath, Buffer.alloc(data.length, 1));
    await assert.rejects(host.client.readArtifact({ sessionId: session.id, artifactId: artifact.id, offset: 0, length: 1 }), code(3));
    await rm(artifactPath);
    await assert.rejects(host.client.readArtifact({ sessionId: session.id, artifactId: artifact.id, offset: 0, length: 1 }), code(5));
    console.log("python-artifact-process: PASS (Runtime Read, bounded preview/ranges, binary, scope, pre-aborted request, restart, corruption, missing)");
  } finally {
    await agent?.dispose();
    await host.stop();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
}
