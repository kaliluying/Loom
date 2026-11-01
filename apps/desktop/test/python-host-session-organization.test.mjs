import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { register, createRequire } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PythonHostClient } = await import("../electron/main/python-host-client.ts");
const { PythonReadTurn } = await import("../electron/main/python-read-turn.ts");
const require = createRequire(new URL("../package.json", import.meta.url));
const grpc = require("@grpc/grpc-js");
const loader = require("@grpc/proto-loader");

test("session organization and search survive protobuf boundary and map to desktop projections", async () => {
  const directory = await mkdtemp(join(tmpdir(), "session-org-"));
  const protoPath = fileURLToPath(new URL("../../../packages/host-protocol/proto/agent_host/v1/host.proto", import.meta.url));
  const definition = loader.loadSync(protoPath, { longs: Number, defaults: true });
  const proto = grpc.loadPackageDefinition(definition).agent_host.v1;
  const server = new grpc.Server();

  let sessionState = {
    id: "sess-1",
    projectRoot: "/workspace/my-app",
    title: "Initial Title",
    status: "active",
    createdAtMs: 1700000000000,
    updatedAtMs: 1700000000000,
    messageCount: 5,
    deletedAtMs: 0,
  };

  server.addService(proto.HostControl.service, {
    createSession(call, callback) {
      callback(null, sessionState);
    },
    getSession(call, callback) {
      callback(null, sessionState);
    },
    listSessions(call, callback) {
      callback(null, { sessions: [sessionState] });
    },
    renameSession(call, callback) {
      sessionState = { ...sessionState, title: call.request.title, updatedAtMs: 1700000001000 };
      callback(null, sessionState);
    },
    archiveSession(call, callback) {
      sessionState = { ...sessionState, status: "archived", updatedAtMs: 1700000002000 };
      callback(null, sessionState);
    },
    restoreSession(call, callback) {
      sessionState = { ...sessionState, status: "active", deletedAtMs: 0, updatedAtMs: 1700000003000 };
      callback(null, sessionState);
    },
    deleteSession(call, callback) {
      callback(null, { ok: true, sessionId: call.request.sessionId, mode: call.request.mode });
    },
    moveSessionProject(call, callback) {
      sessionState = { ...sessionState, projectRoot: call.request.projectRoot, updatedAtMs: 1700000004000 };
      callback(null, sessionState);
    },
    searchSessions(call, callback) {
      callback(null, {
        hits: [
          {
            session: sessionState,
            projectName: "my-app",
            metadataMatch: true,
            messageCount: 1,
            matches: [
              {
                messageId: "msg-1",
                role: "user",
                createdAt: "2026-10-31T00:00:00.000Z",
                snippet: "search match in transcript",
              },
            ],
          },
        ],
        nextOffset: 0,
        hasMore: false,
      });
    },
  });

  const socketPath = join(directory, "session-org.sock");
  await new Promise((done, reject) =>
    server.bindAsync(`unix://${socketPath}`, grpc.ServerCredentials.createInsecure(), (error) =>
      error ? reject(error) : done(),
    ),
  );

  const client = new PythonHostClient({
    socketPath,
    authToken: randomBytes(32).toString("hex"),
    protoPath,
  });

  const readTurn = new PythonReadTurn({
    client,
    provider: {},
    emit: () => {},
  });

  try {
    await client.connect();

    const listed = await readTurn.listSessions();
    assert.equal(listed.sessions[0].capabilities?.canEditMessages, false);

    // Rename session
    const renamed = await readTurn.renameSession("sess-1", "Renamed Title");
    assert.equal(renamed.ok, true);
    assert.equal(renamed.session.title, "Renamed Title");

    // Archive session
    const archived = await readTurn.archiveSession("sess-1");
    assert.equal(archived.ok, true);
    assert.equal(archived.session.title, "Renamed Title");

    // Restore session
    const restored = await readTurn.restoreSession("sess-1");
    assert.equal(restored.ok, true);
    assert.equal(restored.session.title, "Renamed Title");

    // Move project
    const moved = await readTurn.moveSessionProject({
      sessionId: "sess-1",
      projectPath: "/workspace/new-app",
    });
    assert.equal(moved.session.projectPath, "/workspace/new-app");

    // Search sessions
    const search = await readTurn.searchSessions({ query: "Renamed" });
    assert.equal(search.hits.length, 1);
    assert.equal(search.hits[0].session.title, "Renamed Title");
    assert.equal(search.hits[0].projectName, "my-app");
    assert.equal(search.hits[0].matches.length, 1);
    assert.equal(search.hits[0].matches[0].snippet, "search match in transcript");
    assert.equal(search.nextOffset, null);

    // Delete session
    const deleted = await readTurn.deleteSession("sess-1", "trash");
    assert.equal(deleted.ok, true);
  } finally {
    client.close();
    server.forceShutdown();
    await rm(directory, { recursive: true, force: true });
  }
});
