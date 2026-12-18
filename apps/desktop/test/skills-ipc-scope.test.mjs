import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import ts from "typescript";
import { IPC } from "../../../packages/shared/src/protocol.ts";

const file = new URL("../electron/main/ipc/skills-ipc.ts", import.meta.url);
const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  fileName: file.pathname,
});
const moduleUnderTest = { exports: {} };
const revealed = [];
new Function("require", "exports", "module", outputText)(
  (id) => {
    if (id === "electron") return { app: {}, dialog: {}, shell: { showItemInFolder: (path) => revealed.push(path) } };
    if (id === "node:path") return { resolve };
    if (id === "../skill-folder-import") return {};
    if (id === "@loom/shared") return { IPC, ErrorCodes: {} };
    if (id === "@loom/agent-runtime") return { loadSubagentDefinitions: async () => ({ definitions: [], builtins: [], diagnostics: [] }) };
    if (id === "../builtin-skills") return { builtinSkillCatalog: () => [] };
    if (id === "../skill-market-scan") return { skillMarketFailureDetail: () => ({ kind: "network" }) };
    if (id === "./types") {
      return {
        scopedRegistrar: (registrar, beforeInvoke) => ({
          ...registrar,
          handle: (channel, handler) => registrar.handle(channel, async (...args) => {
            beforeInvoke();
            return handler(...args);
          }),
        }),
      };
    }
    throw new Error(`unexpected dependency: ${id}`);
  },
  moduleUnderTest.exports,
  moduleUnderTest,
);

function fixture() {
  const handlers = new Map();
  const calls = [];
  const host = {
    call: async (method, input) => {
      if (method === "projects.list") return { projects: [{ path: "/workspace/recent" }] };
      calls.push({ method, input });
      return { skills: [], skill: { path: "/workspace/current/.agents/skills/project-skill/SKILL.md" }, subagents: [] };
    },
  };
  moduleUnderTest.exports.registerSkillsIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    optionalWorkspaceRoot: async () => "/workspace/current",
    activeUserSubagentDocuments: async () => [],
    disabledBuiltinSubagents: async () => [],
    disabledBuiltinSkills: async () => [],
    stripWinLongPrefix: (value) => value,
    sendToRenderer: () => {},
    searchSkillMarket: async () => ({ entries: [] }),
    fetchSkillMarketDocument: async () => ({}),
    logger: { app: () => {} },
  });
  return { handlers, calls };
}

test("Skills IPC validates project queries and forwards the selected project to Host", async () => {
  const { handlers, calls } = fixture();
  const list = handlers.get(IPC.invoke.skillList);
  await assert.rejects(list({ level: "other", projectPath: "/workspace/current" }), /skill level/);
  await assert.rejects(list({ level: "project", projectPath: "/other/project" }), /known project/);
  await assert.rejects(list({ level: "project", unexpected: true }), /query fields/);
  await assert.rejects(list([]), /skill query/);
  assert.deepEqual(calls, []);

  await list({ level: "global", projectPath: "/workspace/current" });
  await list({ level: "project" });
  await assert.rejects(handlers.get(IPC.invoke.skillRead)({ id: "project-skill", level: "project", projectPath: "/other/project" }), /known project/);
  await handlers.get(IPC.invoke.skillRead)({ id: "project-skill", level: "project" });
  assert.deepEqual(calls, [
    { method: "skills.list", input: { level: "global", projectPath: "/workspace/current" } },
    { method: "skills.list", input: { level: "project", projectPath: "/workspace/current" } },
    { method: "skills.read", input: { level: "project", projectPath: "/workspace/current", id: "project-skill" } },
  ]);
});

test("Skills IPC reveals, removes, enables and transfers skills in the requested scope", async () => {
  const { handlers, calls } = fixture();
  const request = { id: "project-skill", level: "project" };
  const projectPath = "/workspace/current";
  const project = { level: "project", projectPath };
  const global = { level: "global" };
  const transfer = handlers.get(IPC.invoke.skillTransfer);
  await assert.rejects(transfer({ id: request.id, from: { ...project, projectPath: "/other/project" }, to: global }), /known project/);
  assert.deepEqual(calls, []);
  await handlers.get(IPC.invoke.skillReveal)(request);
  assert.deepEqual(revealed, ["/workspace/current/.agents/skills/project-skill/SKILL.md"]);
  await handlers.get(IPC.invoke.skillRemove)(request);
  await handlers.get(IPC.invoke.skillSetEnabled)({ ...request, enabled: false });
  await transfer({ id: request.id, from: project, to: global });
  assert.deepEqual(calls, [
    { method: "skills.read", input: { ...request, projectPath } },
    { method: "skills.remove", input: { ...request, projectPath } },
    { method: "skills.setEnabled", input: { ...request, projectPath, enabled: false } },
    { method: "skills.transfer", input: { id: request.id, from: project, to: global } },
  ]);
});

test("Skills settings accepts a known project selected outside the active workspace", async () => {
  const { handlers, calls } = fixture();
  const projectPath = "/workspace/recent";
  await handlers.get(IPC.invoke.skillList)({ level: "global", projectPath });
  await handlers.get(IPC.invoke.skillList)({ level: "project", projectPath });
  await handlers.get(IPC.invoke.skillRead)({ id: "recent-skill", level: "project", projectPath });
  assert.deepEqual(calls, [
    { method: "skills.list", input: { level: "global", projectPath } },
    { method: "skills.list", input: { level: "project", projectPath } },
    { method: "skills.read", input: { id: "recent-skill", level: "project", projectPath } },
  ]);
});

test("custom agent listing stays global and does not accept renderer project scope", async () => {
  const { handlers, calls } = fixture();
  const list = handlers.get(IPC.invoke.subagentList);
  await assert.rejects(list({ level: "project", projectPath: "/other/project" }), /global only/);
  await assert.rejects(list([]), /invalid custom agent query/);
  assert.deepEqual(calls, []);
  await list({ level: "global" });
  assert.deepEqual(calls, [{ method: "agents.list", input: undefined }]);
});
