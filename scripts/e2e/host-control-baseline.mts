import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PythonHostClient,
  type HostEvent,
  type HostSession,
  type HostSnapshot,
} from "../../apps/desktop/electron/main/python-host-client.ts";
import {
  resolveHostLauncher,
  type HostLauncher,
  type RunningHost,
} from "./host-control-launcher.mts";

export type HostControlBaselineResult = {
  launcher: string;
  projectPath: string;
  profileRoot: string;
  session: HostSession;
  beforeRestartSnapshot: HostSnapshot;
  renamedSession: HostSession;
  liveRenameEvent: HostEvent;
};

type ResponseLossProxy = {
  socketPath: string;
  armDropNextServerResponse: () => Promise<void>;
  close: () => Promise<void>;
};

const GRPC_STATUS = {
  CANCELLED: 1,
  ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7,
  UNIMPLEMENTED: 12,
  UNAUTHENTICATED: 16,
} as const;

function hasGrpcCode(code: number): (error: unknown) => boolean {
  return (error) => typeof error === "object" && error !== null && "code" in error && error.code === code;
}

/**
 * Unix domain socket proxy forwarding bytes between a production PythonHostClient and the Host.
 * Once armed after handshake, it forwards the next RPC request to the Host and drops the
 * first server-to-client response bytes while tearing down both sockets.
 */
export async function createResponseLossProxy(
  targetSocketPath: string,
  proxySocketPath: string,
): Promise<ResponseLossProxy> {
  const activePairs = new Set<{ client: Socket; upstream: Socket }>();
  let armed = false;
  let settleDropped: (() => void) | undefined;
  let rejectDropped: ((error: Error) => void) | undefined;
  let dropPromise: Promise<void> | undefined;

  const server = createServer((clientSocket) => {
    const upstreamSocket = createConnection(targetSocketPath);
    const pair = { client: clientSocket, upstream: upstreamSocket };
    activePairs.add(pair);

    const destroyPair = () => {
      activePairs.delete(pair);
      clientSocket.destroy();
      upstreamSocket.destroy();
    };

    clientSocket.on("data", (chunk: Buffer) => {
      if (!upstreamSocket.destroyed) {
        upstreamSocket.write(chunk);
      }
    });

    upstreamSocket.on("data", (chunk: Buffer) => {
      if (armed) {
        armed = false;
        dropPromise = undefined;
        const done = settleDropped;
        settleDropped = undefined;
        rejectDropped = undefined;
        destroyPair();
        done?.();
        return;
      }
      if (!clientSocket.destroyed) {
        clientSocket.write(chunk);
      }
    });

    clientSocket.on("error", destroyPair);
    upstreamSocket.on("error", destroyPair);
    clientSocket.on("close", destroyPair);
    upstreamSocket.on("close", destroyPair);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(proxySocketPath, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  return {
    socketPath: proxySocketPath,
    armDropNextServerResponse(): Promise<void> {
      if (armed || dropPromise) {
        throw new Error("Response-loss proxy is already armed");
      }
      armed = true;
      dropPromise = new Promise<void>((resolveDrop, rejectDrop) => {
        settleDropped = resolveDrop;
        rejectDropped = rejectDrop;
      });
      return dropPromise;
    },
    async close(): Promise<void> {
      armed = false;
      dropPromise = undefined;
      if (rejectDropped) {
        rejectDropped(new Error("Response-loss proxy closed before dropping a server response"));
        settleDropped = undefined;
        rejectDropped = undefined;
      }
      for (const pair of activePairs) {
        pair.client.destroy();
        pair.upstream.destroy();
      }
      activePairs.clear();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
      await rm(proxySocketPath, { force: true });
    },
  };
}

function subscribeNextEvent(
  client: PythonHostClient,
  sessionId: string,
  afterRevision: number,
  expectedType?: string,
): Promise<HostEvent> {
  const stream = client.subscribeEvents(sessionId, afterRevision);
  return new Promise<HostEvent>((resolveEvent, rejectEvent) => {
    let received: HostEvent | undefined;
    const timeout = setTimeout(() => {
      stream.cancel();
      rejectEvent(new Error("Timed out waiting for HostEvent"));
    }, 5_000);
    stream.once("error", (error: Error & { code?: number }) => {
      if (error.code !== GRPC_STATUS.CANCELLED || !received) {
        clearTimeout(timeout);
        rejectEvent(error);
      }
    });
    stream.once("status", (status) => {
      clearTimeout(timeout);
      if (status.code === GRPC_STATUS.CANCELLED && received) {
        resolveEvent(received);
      } else {
        rejectEvent(new Error(`Unexpected event stream status: ${status.code}`));
      }
    });
    stream.on("data", (event: HostEvent) => {
      if (expectedType && event.type !== expectedType) return;
      received = event;
      stream.cancel();
    });
  });
}

/**
 * Run the HostControl baseline conformance scenario through the production Main client against
 * any launcher on a disposable profile: auth, Session creation, response loss, retry, restart,
 * recovery, and unsupported ExecuteDesktopRpc behavior.
 */
export async function runHostControlBaselineScenario(
  launcher: HostLauncher = resolveHostLauncher(),
  scratchParent = tmpdir(),
): Promise<HostControlBaselineResult> {
  if (process.platform === "win32") {
    throw new Error("HostControl baseline requires Unix domain sockets");
  }
  const root = await mkdtemp(join(scratchParent, "hcb-"));
  const project = join(root, "project");
  let canonicalRoot = root;
  let canonicalProject = project;
  let running: RunningHost | undefined;
  let proxy: ResponseLossProxy | undefined;
  let proxyClient: PythonHostClient | undefined;
  let unauthorizedClient: PythonHostClient | undefined;
  let staleClient: PythonHostClient | undefined;

  try {
    await mkdir(project);
    canonicalRoot = realpathSync(root);
    canonicalProject = realpathSync(project);

    // 1. Authenticated startup and access control boundaries
    running = await launcher.start({ root });
    const { client } = running;
    assert.equal((await client.health()).status, "SERVING");

    const handshake = await client.handshake("electron-main", "loom-baseline");
    assert.equal(handshake.protocolVersion, 1);
    assert.ok(handshake.serverPrincipal.length > 0);
    assert.ok(handshake.capabilities.includes("turn.durable-prompt"));
    assert.ok(handshake.capabilities.includes("sessions.history-window"));

    await assert.rejects(client.handshake("plugin"), hasGrpcCode(GRPC_STATUS.PERMISSION_DENIED));

    unauthorizedClient = new PythonHostClient({
      ...running.options,
      authToken: "0".repeat(64),
    });
    await unauthorizedClient.connect();
    await assert.rejects(
      unauthorizedClient.createSession(project, "unauthorized"),
      hasGrpcCode(GRPC_STATUS.UNAUTHENTICATED),
    );
    unauthorizedClient.close();
    unauthorizedClient = undefined;

    // 2. Session creation, real transport response loss after commit, idempotent retry, conflict
    proxy = await createResponseLossProxy(running.options.socketPath, join(root, "p.sock"));
    proxyClient = new PythonHostClient({
      socketPath: proxy.socketPath,
      authToken: running.options.authToken,
      protoPath: running.options.protoPath,
      callTimeoutMs: 5_000,
    });
    await proxyClient.connect();
    await proxyClient.handshake("electron-main", "loom-baseline-proxy");

    const responseDropped = proxy.armDropNextServerResponse();
    try {
      await assert.rejects(
        proxyClient.createSession(project, "baseline response loss", "baseline-session-key"),
        (error) => typeof error === "object" && error !== null && "code" in error,
      );
      await responseDropped;
    } finally {
      proxyClient.close();
      proxyClient = undefined;
      await proxy.close();
      proxy = undefined;
    }

    const preRetrySessions = await client.listSessions();
    const committedMatches = preRetrySessions.sessions.filter(
      (item) => item.title === "baseline response loss" && item.projectRoot === canonicalProject,
    );
    assert.equal(committedMatches.length, 1);
    const committedId = committedMatches[0].id;

    const retries = await Promise.all(
      Array.from({ length: 4 }, () =>
        client.createSession(project, "baseline response loss", "baseline-session-key"),
      ),
    );
    const session = retries[0];
    assert.equal(session.id, committedId);
    assert.ok(session.id.length > 0);
    assert.equal(session.title, "baseline response loss");
    assert.equal(session.status, "active");
    assert.ok(retries.every((candidate) => JSON.stringify(candidate) === JSON.stringify(session)));

    const listedBeforeRestart = await client.listSessions();
    assert.equal(
      listedBeforeRestart.sessions.filter((item) => item.id === session.id).length,
      1,
    );

    await assert.rejects(
      client.createSession(project, "conflicting title", "baseline-session-key"),
      hasGrpcCode(GRPC_STATUS.ALREADY_EXISTS),
    );
    await assert.rejects(
      client.createSession(root, "baseline response loss", "baseline-session-key"),
      hasGrpcCode(GRPC_STATUS.ALREADY_EXISTS),
    );

    const fetched = await client.getSession(session.id);
    assert.equal(fetched.id, session.id);
    assert.equal(fetched.title, session.title);

    const beforeRestartSnapshot = await client.getSnapshot(session.id);
    assert.equal(beforeRestartSnapshot.session.id, session.id);
    assert.equal(beforeRestartSnapshot.events[0]?.type, "session.created");

    // 3. Explicit unsupported ExecuteDesktopRpc negative cases
    await assert.rejects(
      client.executeDesktopRpc("network.configureSystemProxyRelay", {}),
      hasGrpcCode(GRPC_STATUS.UNIMPLEMENTED),
    );
    await assert.rejects(
      client.executeDesktopRpc("nonexistent.desktop.method", {}),
      hasGrpcCode(GRPC_STATUS.UNIMPLEMENTED),
    );

    // 4. Clean Host restart, stale-token fencing, and durable recovery
    const oldToken = running.options.authToken;
    const stopResult = await running.stop();
    assert.equal(stopResult.code, 0);
    running = undefined;

    running = await launcher.start({ root });
    staleClient = new PythonHostClient({
      ...running.options,
      authToken: oldToken,
    });
    await staleClient.connect();
    await assert.rejects(
      staleClient.getSession(session.id),
      hasGrpcCode(GRPC_STATUS.UNAUTHENTICATED),
    );
    staleClient.close();
    staleClient = undefined;

    const restartedClient = running.client;
    await restartedClient.handshake("electron-main", "loom-baseline-restarted");

    const recoveredSession = await restartedClient.getSession(session.id);
    assert.equal(recoveredSession.id, session.id);
    assert.equal(recoveredSession.title, session.title);
    assert.equal(recoveredSession.projectRoot, session.projectRoot);
    assert.equal(recoveredSession.createdAtMs, session.createdAtMs);

    const retriedAfterRestart = await restartedClient.createSession(
      project,
      "baseline response loss",
      "baseline-session-key",
    );
    assert.deepEqual(retriedAfterRestart, session);

    const afterRestartSnapshot = await restartedClient.getSnapshot(session.id);
    assert.deepEqual(afterRestartSnapshot.events, beforeRestartSnapshot.events);

    const pendingRenameEvent = subscribeNextEvent(
      restartedClient,
      session.id,
      afterRestartSnapshot.eventRevision,
      "session.renamed",
    );
    pendingRenameEvent.catch(() => {});
    const renamedSession = await restartedClient.renameSession(
      session.id,
      "baseline recovered title",
    );
    const liveRenameEvent = await pendingRenameEvent;
    assert.equal(liveRenameEvent.type, "session.renamed");
    assert.ok(liveRenameEvent.revision > afterRestartSnapshot.eventRevision);
    assert.equal(renamedSession.id, session.id);
    assert.equal(renamedSession.title, "baseline recovered title");
    assert.equal((await restartedClient.getSession(session.id)).title, "baseline recovered title");

    assert.equal((await running.stop()).code, 0);
    running = undefined;

    return {
      launcher: launcher.name,
      projectPath: canonicalProject,
      profileRoot: canonicalRoot,
      session,
      beforeRestartSnapshot,
      renamedSession,
      liveRenameEvent,
    };
  } finally {
    unauthorizedClient?.close();
    staleClient?.close();
    proxyClient?.close();
    if (proxy) await proxy.close().catch(() => undefined);
    if (running) await running.stop().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}
