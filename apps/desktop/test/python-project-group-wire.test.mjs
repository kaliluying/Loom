import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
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
  let imported;
  const reply = (_call, callback) => callback(null, { group: imported, groups: [imported] });
  server.addService(proto.HostControl.service, {
    importProjectGroups(call, callback) {
      if (call.request.groups.length) imported = call.request.groups[0].group;
      callback(null, { imported: 1, alreadyComplete: false });
    },
    listProjectGroups: reply,
    createProjectGroup: reply,
    updateProjectGroup: reply,
    renameProjectGroup: reply,
  });
  const socketPath = join(directory, "wire.sock");
  await new Promise((done, reject) => server.bindAsync(`unix://${socketPath}`, grpc.ServerCredentials.createInsecure(),
    (error) => error ? reject(error) : done()));
  const client = new PythonHostClient({ socketPath, authToken: randomBytes(32).toString("hex"), protoPath });
  const group = {
    id: "one", name: "One", primaryPath: "/fixture", roots: [],
    createdAt: 10, updatedAt: 20, lastOpenedAt: 30, pinned: false,
    memory: { content: "", entries: [], updatedAt: 0 }, instructions: "",
  };
  try {
    await client.connect();
    await client.importProjectGroups({ migrationId: "test", groups: [group], sessionRoots: [] });
    assert.deepEqual([imported.createdAtMs, imported.updatedAtMs, imported.lastOpenedAtMs], [10, 20, 30]);
    const rust = { isAvailable: () => true, call: async (method) =>
      method === "session.list" ? { sessions: [] } : { groups: [] } };
    const router = new ProjectGroupHost(rust, client);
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

test("a cold Main restart fails closed after ownership was persisted", async () => {
  assert.equal(typeof groupsModule.initializeProjectGroups, "function");
  const directory = await mkdtemp(join(tmpdir(), "group-owner-"));
  const calls = [];
  const rust = { isAvailable: () => true, call: async (method) => {
    calls.push(method);
    return method === "session.list" ? { sessions: [] } : { groups: [] };
  } };
  const python = {
    isAvailable: () => true,
    importProjectGroups: async () => ({ imported: 0, alreadyComplete: false }),
  };
  try {
    const first = { projectGroupHost: null };
    await groupsModule.initializeProjectGroups(directory, rust, { start: async () => python }, first);
    const cold = { projectGroupHost: null };
    calls.length = 0;
    await assert.rejects(groupsModule.initializeProjectGroups(directory, rust, {
      start: async () => { throw new Error("Python unavailable"); },
    }, cold), /Python unavailable/);
    assert.ok(cold.projectGroupHost);
    for (const method of ["project.groups.list", "project.group.context", "project.memory.get", "project.memory.set"]) {
      await assert.rejects(cold.projectGroupHost.call(method, { path: "/fixture" }), /unavailable/);
    }
    assert.deepEqual(calls, []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("pre-marker Python databases also prevent a cold fallback", async () => {
  assert.equal(typeof groupsModule.initializeProjectGroups, "function");
  const directory = await mkdtemp(join(tmpdir(), "group-upgrade-"));
  try {
    await mkdir(join(directory, "python-host"));
    await writeFile(join(directory, "python-host/host.sqlite"), "");
    const state = { projectGroupHost: null };
    await assert.rejects(groupsModule.initializeProjectGroups(directory, { isAvailable: () => true }, {
      start: async () => { throw new Error("Python unavailable"); },
    }, state));
    assert.ok(state.projectGroupHost);
    await assert.rejects(state.projectGroupHost.call("project.group.context"), /unavailable/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
