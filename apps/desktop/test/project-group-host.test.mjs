import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { ProjectGroupHost } = await import("../electron/main/project-group-host.ts");

function group(id, primaryPath, remote = false) {
  return {
    id,
    name: id,
    primaryPath,
    roots: [{ path: primaryPath, name: id, position: 0 }],
    createdAt: 1,
    updatedAt: 2,
    pinned: false,
    lastOpenedAt: 0,
    ...(remote ? { remote: { hostKey: "ssh", path: primaryPath } } : {}),
  };
}

function pythonGroup(id, primaryPath) {
  const { createdAt, updatedAt, lastOpenedAt, ...record } = group(id, primaryPath);
  return {
    ...record, createdAtMs: createdAt, updatedAtMs: updatedAt, lastOpenedAtMs: lastOpenedAt,
    legacy: false,
    detachedPaths: [],
  };
}

function fixture({ local = [], remote = [] } = {}) {
  const pythonCalls = [];
  let pythonAvailable = true;
  const python = {
    isAvailable: () => pythonAvailable,
    async listProjectGroups() {
      pythonCalls.push({ method: "listProjectGroups" });
      return {
        groups: local
          .map((item) => pythonGroup(item.id, item.primaryPath)),
      };
    },
    async createProjectGroup(name, folders) {
      pythonCalls.push({ method: "createProjectGroup", name, folders });
      return { group: pythonGroup("new", folders[0]) };
    },
    async listSessions(options) {
      pythonCalls.push({ method: "listSessions", options });
      return { sessions: [{ projectRoot: "/active/session" }] };
    },
    async syncProjectGroupSessionRoots(sessionRoots) {
      pythonCalls.push({ method: "syncProjectGroupSessionRoots", sessionRoots });
    },
    async updateProjectGroup(...args) {
      pythonCalls.push({ method: "updateProjectGroup", args });
      return { group: pythonGroup(args[0], args[2][0]) };
    },
    async renameProjectGroup(...args) {
      pythonCalls.push({ method: "renameProjectGroup", args });
      return { group: pythonGroup(args[0], "/local/project") };
    },
    async getProjectGroupMemory(groupId) {
      pythonCalls.push({ method: "getProjectGroupMemory", groupId });
      return { memory: { content: "", entries: [], updatedAt: 0 } };
    },
    async setProjectGroupMemory(...args) {
      pythonCalls.push({ method: "setProjectGroupMemory", args });
      return { memory: { content: "", entries: args[1], updatedAt: 3 } };
    },
    async getProjectGroupInstructions(groupId) {
      pythonCalls.push({ method: "getProjectGroupInstructions", groupId });
      return { content: "python" };
    },
    async setProjectGroupInstructions(...args) {
      pythonCalls.push({ method: "setProjectGroupInstructions", args });
      return { content: args[1] };
    },
    async getProjectGroupContext(path) {
      pythonCalls.push({ method: "getProjectGroupContext", path });
      return { context: null };
    },
  };
  const host = new ProjectGroupHost(python);
  return { host, python, pythonCalls, setPython: (value) => { pythonAvailable = value; } };
}

test("lists local groups from Python Host", async () => {
  const local = group("local", "/local/project");
  const fixtureState = fixture({ local: [local] });

  const result = await fixtureState.host.call("project.groups.list");
  assert.deepEqual(result.groups.map((item) => item.id), ["local"]);
  assert.deepEqual(fixtureState.pythonCalls.map((call) => call.method), ["listProjectGroups"]);
});

test("routes local mutations to Python Host", async () => {
  const local = group("local", "/local/project");
  const fixtureState = fixture({ local: [local] });
  await fixtureState.host.call("project.groups.list");

  await fixtureState.host.call("project.group.rename", { groupId: "local", name: "renamed" });
  assert.deepEqual(fixtureState.pythonCalls.map((call) => call.method), ["listProjectGroups", "renameProjectGroup"]);
});

test("updates local groups through Python Host", async () => {
  const local = group("local", "/local/project");
  const fixtureState = fixture({ local: [local] });
  await fixtureState.host.call("project.groups.list");

  await fixtureState.host.call("project.group.update", {
    groupId: "local",
    name: "renamed",
    folders: ["/local/project"],
  });
  assert.deepEqual(
    fixtureState.pythonCalls.map((call) => call.method),
    ["listProjectGroups", "listSessions", "syncProjectGroupSessionRoots", "updateProjectGroup"],
  );
  assert.deepEqual(fixtureState.pythonCalls[2].sessionRoots, ["/active/session"]);
});

test("routes every local group through Python", async () => {
  const legacy = { ...group("legacy", "/legacy/project"), legacy: true };
  const fixtureState = fixture({ local: [legacy] });

  const result = await fixtureState.host.call("project.groups.list");
  assert.deepEqual(result.groups.map((item) => item.id), ["legacy"]);
  await fixtureState.host.call("project.group.context", { path: "/legacy/project" });
  await fixtureState.host.call("project.group.rename", { groupId: "legacy", name: "renamed" });
  assert.deepEqual(fixtureState.pythonCalls.map((call) => call.method), [
    "listProjectGroups", "getProjectGroupContext", "renameProjectGroup",
  ]);
});

test("does not route through a migrated host after Python becomes unavailable", async () => {
  const local = group("local", "/local/project");
  const fixtureState = fixture({ local: [local] });
  fixtureState.pythonCalls.length = 0;
  fixtureState.setPython(false);

  await assert.rejects(
    fixtureState.host.call("project.groups.list"),
    /project group host unavailable/,
  );
  assert.equal(fixtureState.pythonCalls.length, 0);
  for (const method of ["project.memory.get", "project.memory.set", "project.group.context"]) {
    await assert.rejects(fixtureState.host.call(method, { path: "/local/project" }), /unavailable/);
  }
});

test("legacy memory IPC routes a migrated project's settings to Python", async () => {
  const f = fixture({ local: [group("local", "/local/project")] });
  f.python.getProjectGroupContext = async () => ({ context: { groupId: "local" } });
  await f.host.call("project.memory.get", { path: "/local/project" });
  await f.host.call("project.memory.set", { path: "/local/project", content: "new memory" });
  assert.equal(f.pythonCalls.at(-1).method, "setProjectGroupMemory");
  assert.equal(f.pythonCalls.at(-1).args[1][0].content, "new memory");
});
