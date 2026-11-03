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
const groupsModule = await import("../electron/main/project-group-host.ts");
const { ProjectGroupHost } = groupsModule;
const require = createRequire(new URL("../package.json", import.meta.url));
const grpc = require("@grpc/grpc-js");
const loader = require("@grpc/proto-loader");

test("project group timestamps survive the real protobuf boundary and desktop projection", async () => {
  const directory = await mkdtemp(join(tmpdir(), "group-wire-"));
  const protoPath = fileURLToPath(new URL("../../../packages/host-protocol/proto/agent_host/v1/host.proto", import.meta.url));
  const definition = loader.loadSync(protoPath, { longs: Number, defaults: true });
  const proto = grpc.loadPackageDefinition(definition).agent_host.v1;
  const server = new grpc.Server();
  const group = {
    id: "one", name: "One", primaryPath: "/fixture", roots: [],
    createdAtMs: 10, updatedAtMs: 20, lastOpenedAtMs: 30, pinned: false,
    memory: { content: "", entries: [], updatedAt: 0 }, instructions: "",
  };
  const reply = (_call, callback) => callback(null, { group, groups: [group] });
  server.addService(proto.HostControl.service, {
    listSessions: (_call, callback) => callback(null, { sessions: [{ projectRoot: "/fixture" }] }),
    replaceProjectGroupSessionRoots: (_call, callback) => callback(null, { replaced: true }),
    listProjectGroups: reply,
    createProjectGroup: reply,
    updateProjectGroup: reply,
    renameProjectGroup: reply,
  });
  const socketPath = join(directory, "wire.sock");
  await new Promise((done, reject) => server.bindAsync(`unix://${socketPath}`, grpc.ServerCredentials.createInsecure(),
    (error) => error ? reject(error) : done()));
  const client = new PythonHostClient({ socketPath, authToken: randomBytes(32).toString("hex"), protoPath });
  try {
    await client.connect();
    const router = new ProjectGroupHost(client);
    const listed = await router.call("project.groups.list");
    assert.deepEqual(
      [listed.groups[0].createdAt, listed.groups[0].updatedAt, listed.groups[0].lastOpenedAt],
      [10, 20, 30],
    );
    for (const method of ["project.group.create", "project.group.update", "project.group.rename"]) {
      const { group: projected } = await router.call(method, { groupId: "one", name: "One", folders: ["/fixture"] });
      assert.deepEqual([projected.createdAt, projected.updatedAt, projected.lastOpenedAt], [10, 20, 30]);
    }
  } finally {
    client.close();
    server.forceShutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("project groups initialize only after the Python Host is available", async () => {
  assert.equal(typeof groupsModule.initializeProjectGroups, "function");
  const python = {
    isAvailable: () => true,
  };
  const state = { projectGroupHost: null };
  await groupsModule.initializeProjectGroups({ start: async () => python }, state);
  assert.ok(state.projectGroupHost.isAvailable());

  const unavailable = { projectGroupHost: null };
  await assert.rejects(groupsModule.initializeProjectGroups({
    start: async () => { throw new Error("Python unavailable"); },
  }, unavailable), /Python unavailable/);
  assert.equal(unavailable.projectGroupHost, null);
});
