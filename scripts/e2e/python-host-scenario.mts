import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  PythonHostClient,
  type HostEvent,
} from "../../apps/desktop/electron/main/python-host-client.ts";

function hasCode(code: number): (error: unknown) => boolean {
  return (error) => typeof error === "object" && error !== null && "code" in error && error.code === code;
}

async function startHost(root: string) {
  const authToken = randomBytes(32).toString("hex");
  const child = spawn(
    resolve("apps/python-host/.venv/bin/python"),
    ["-m", "pi_host.server", "--socket", join(root, "host.sock"), "--db", join(root, "host.sqlite")],
    {
      cwd: resolve("apps/python-host"),
      stdio: ["pipe", "ignore", "pipe"],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "en_US.UTF-8" },
    },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-8_000); });
  child.stdin.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") stderr += error.message;
  });
  const closed = new Promise<{ code: number | null; error?: Error }>((resolveExit) => {
    child.once("error", (error) => resolveExit({ code: null, error }));
    child.once("close", (code) => resolveExit({ code }));
  });
  child.stdin.end(`${authToken}\n`);
  const options = {
    socketPath: join(root, "host.sock"),
    authToken,
    protoPath: resolve("packages/host-protocol/proto/agent_host/v1/host.proto"),
  };
  const client = new PythonHostClient(options);
  const stop = async () => {
    client.close();
    const force = setTimeout(() => child.kill("SIGKILL"), 3_000);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    try {
      return await closed;
    } finally {
      clearTimeout(force);
    }
  };
  try {
    await Promise.race([
      client.connect(),
      closed.then(({ error }) => {
        throw new Error(`Python Host exited during startup: ${error?.message ?? stderr}`);
      }),
    ]);
    return { client, options, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

function nextEvent(client: PythonHostClient, sessionId: string, afterRevision: number) {
  const stream = client.subscribeEvents(sessionId, afterRevision);
  return new Promise<HostEvent>((resolveEvent, reject) => {
    let received: HostEvent | undefined;
    const timeout = setTimeout(() => {
      stream.cancel();
      reject(new Error("Timed out waiting for a Host event"));
    }, 3_000);
    stream.once("error", (error: Error & { code?: number }) => {
      if (error.code !== 1 || !received) { clearTimeout(timeout); reject(error); }
    });
    stream.once("status", (status) => {
      clearTimeout(timeout);
      if (status.code === 1 && received) resolveEvent(received);
      else reject(new Error(`Event stream did not cancel: ${status.code}`));
    });
    stream.once("data", (event: HostEvent) => {
      received = event;
      stream.cancel();
    });
  });
}

async function replaySnapshot(client: PythonHostClient, sessionId: string, afterRevision = 0) {
  const events: HostEvent[] = [];
  let cursor = afterRevision;
  let target = 0;
  for (;;) {
    const page = await client.getSnapshot(sessionId, cursor, target);
    target ||= page.eventRevision;
    assert.equal(page.eventRevision, target);
    assert.ok(page.events.length <= 256);
    assert.ok(page.events.every((event) => event.revision > cursor && event.revision <= target));
    events.push(...page.events);
    assert.ok(page.nextRevision > cursor || !page.hasMore);
    cursor = page.nextRevision;
    if (!page.hasMore) {
      assert.equal(cursor, target);
      assert.equal(new Set(events.map((event) => event.eventId)).size, events.length);
      return { events, revision: cursor };
    }
  }
}

export async function runPythonHostScenario(scratchParent = tmpdir()): Promise<void> {
  if (process.platform === "win32") throw new Error("Python Host E2E currently requires Unix sockets");
  const root = await mkdtemp(join(scratchParent, "ph-"));
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  try {
    const project = join(root, "project");
    await mkdir(project);
    await writeFile(join(project, "README.md"), "hello from the Python Host\n", "utf8");
    await writeFile(join(root, "private.txt"), "must remain outside the project", "utf8");
    await symlink(join(root, "private.txt"), join(project, "outside-link"));
    host = await startHost(root);
    const { client } = host;
    assert.equal((await client.health()).status, "SERVING");
    assert.equal((await client.handshake("electron-main")).serverPrincipal, "python-host");
    await assert.rejects(client.handshake("plugin"), hasCode(7));
    const unauthorized = new PythonHostClient({ ...host.options, authToken: "0".repeat(64) });
    try {
      await assert.rejects(unauthorized.createSession(project, "unauthorized"), hasCode(16));
    } finally {
      unauthorized.close();
    }
    await assert.rejects(client.createSession(join(root, "missing"), "invalid"), hasCode(3));
    const session = await client.createSession(project, "vertical slice");
    await assert.rejects(client.executeRead(session.id, "denied", "README.md", "denied"), hasCode(7));
    await assert.rejects(client.grantCapability(session.id, root), hasCode(7));
    await client.grantCapability(session.id, project);
    await assert.rejects(client.executeRead(session.id, "escape", "outside-link", "escape"), hasCode(7));
    const first = await client.executeRead(session.id, "call-1", "README.md", "idem-1");
    const retries = await Promise.all(
      Array.from({ length: 4 }, () => client.executeRead(session.id, "call-1", "README.md", "idem-1")),
    );
    assert.ok(retries.every((retry) => JSON.stringify(retry) === JSON.stringify(first)));
    assert.equal(first.content[0].text, "hello from the Python Host\n");
    await assert.rejects(client.executeRead(session.id, "different-call", "README.md", "idem-1"), hasCode(6));
    const snapshot = await client.getSnapshot(session.id);
    assert.equal(snapshot.events.length, 3);
    assert.equal(snapshot.session.id, session.id);
    assert.equal(snapshot.eventRevision, first.eventRevision);
    assert.equal((await nextEvent(client, session.id, 0)).type, "session.created");
    const pendingEvent = nextEvent(client, session.id, snapshot.eventRevision);
    const next = await client.executeRead(session.id, "call-2", "README.md", "idem-2");
    const event = await pendingEvent;
    assert.equal(event.revision, next.eventRevision);
    assert.equal(event.type, "tool.succeeded");
    const unrelated = await client.createSession(project, "filtered revision gaps");
    for (let index = 0; index < 520; index++) {
      await client.executeRead(session.id, `recovery-${index}`, "README.md", `recovery-${index}`);
      if (index % 64 === 0) {
        await client.createSession(project, `unrelated-${index}`);
      }
    }
    await client.grantCapability(session.id, project);
    const stale = client.subscribeEvents(session.id, snapshot.eventRevision);
    const overflow = new Promise<number>((resolveStatus, reject) => {
      const timeout = setTimeout(() => { stale.cancel(); reject(new Error("Overflow did not terminate")); }, 3_000);
      stale.on("error", () => {});
      stale.once("status", (status) => { clearTimeout(timeout); resolveStatus(status.code); });
      stale.resume();
    });
    assert.equal(await overflow, 8);
    assert.equal((await nextEvent(client, unrelated.id, 0)).type, "session.created");
    const page = await client.getSnapshot(session.id, snapshot.eventRevision);
    assert.ok(page.hasMore);
    const late = await client.executeRead(session.id, "after-snapshot", "README.md", "after-snapshot");
    const pinnedEvents = [...page.events];
    let cursor = page.nextRevision;
    while (cursor < page.eventRevision) {
      const more = await client.getSnapshot(session.id, cursor, page.eventRevision);
      assert.equal(more.eventRevision, page.eventRevision);
      pinnedEvents.push(...more.events);
      assert.ok(more.nextRevision > cursor);
      cursor = more.nextRevision;
    }
    assert.equal(pinnedEvents.length, 522);
    assert.equal(new Set(pinnedEvents.map((item) => item.eventId)).size, 522);
    assert.equal(pinnedEvents.at(-1)?.type, "capability.granted");
    assert.equal((await nextEvent(client, session.id, page.eventRevision)).revision, late.eventRevision);
    const oldToken = host.options.authToken;
    assert.equal((await host.stop()).code, 0);
    host = undefined;
    await writeFile(join(project, "README.md"), "changed after restart", "utf8");
    host = await startHost(root);
    const staleClient = new PythonHostClient({ ...host.options, authToken: oldToken });
    try {
      await assert.rejects(staleClient.getSession(session.id), hasCode(16));
    } finally {
      staleClient.close();
    }
    assert.equal((await host.client.getSession(session.id)).title, session.title);
    assert.deepEqual(await host.client.executeRead(session.id, "call-1", "README.md", "idem-1"), first);
    const recovered = await replaySnapshot(host.client, session.id, snapshot.eventRevision);
    assert.equal(recovered.events.length, 523);
    assert.equal(recovered.events[0].revision, event.revision);
    assert.deepEqual(recovered.events.slice(0, -1).map((item) => item.eventId), pinnedEvents.map((item) => item.eventId));
    assert.equal(recovered.events.at(-1)?.revision, late.eventRevision);
    const live = nextEvent(host.client, session.id, recovered.revision);
    const liveResult = await host.client.executeRead(session.id, "reconnected", "README.md", "reconnected");
    assert.equal((await live).revision, liveResult.eventRevision);
    assert.equal((await host.stop()).code, 0);
    host = undefined;
  } finally {
    if (host) await host.stop();
    await rm(root, { recursive: true, force: true });
  }
}
