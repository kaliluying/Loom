import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { startNodeHostServer } from "../dist/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PROTO_PATH = resolve(REPO_ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");

function clientFor(socketPath) {
  const definition = protoLoader.loadSync(PROTO_PATH, { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true });
  const HostControl = grpc.loadPackageDefinition(definition).agent_host.v1.HostControl;
  return new HostControl(`unix://${socketPath}`, grpc.credentials.createInsecure());
}

function rpc(client, method, request, token) {
  const metadata = new grpc.Metadata();
  metadata.add("x-pi-host-token", token);
  return new Promise((resolveCall, rejectCall) => {
    client[method](request, metadata, { deadline: new Date(Date.now() + 5000) }, (error, response) => {
      if (error) rejectCall(error);
      else resolveCall(response);
    });
  });
}

function desktop(client, method, params, token) {
  return rpc(client, "ExecuteDesktopRpc", { method, paramsJson: JSON.stringify(params) }, token).then((response) => JSON.parse(response.resultJson));
}

test("registered Host skill list/read and global custom agent list match Python Host scope", async () => {
  const root = mkdtempSync(join(tmpdir(), "node-host-capability-documents-"));
  chmodSync(root, 0o700);
  const agentsRoot = join(root, "agents");
  const projectA = join(root, "project-a");
  const projectB = join(root, "project-b");
  const projectC = join(root, "project-c");
  const outside = join(root, "outside");
  const skillRoot = join(projectA, ".agents", "skills");
  const agentRoot = join(agentsRoot, "subagents");
  mkdirSync(skillRoot, { recursive: true, mode: 0o700 });
  mkdirSync(join(projectB, ".agents", "skills"), { recursive: true, mode: 0o700 });
  mkdirSync(projectC, { mode: 0o700 });
  mkdirSync(join(outside, "skills"), { recursive: true, mode: 0o700 });
  symlinkSync(outside, join(projectC, ".agents"), "dir");
  writeFileSync(join(outside, "skills", "escaped-guide.md"), "---\nname: Escaped Guide\n---\n\nOutside project.\n");
  mkdirSync(agentRoot, { recursive: true, mode: 0o700 });
  const skillPath = join(skillRoot, "project-guide.md");
  writeFileSync(skillPath, "---\nname: Project Guide\ndescription: Use this project guide\n---\n\nKeep changes scoped.\n");
  writeFileSync(join(agentRoot, "reviewer.md"), "---\nname: reviewer\ndescription: Review changes\ntools: [Read, Grep]\n---\n\nReview the requested changes.\n");
  const stateRoot = join(root, "agent-capabilities");
  mkdirSync(stateRoot, { mode: 0o700 });
  writeFileSync(join(stateRoot, "skills.json"), JSON.stringify({ values: { [JSON.stringify({ id: "project-guide", kind: "skills", level: "project", project_path: projectA })]: false } }));
  writeFileSync(join(stateRoot, "subagents.json"), JSON.stringify({ values: { [JSON.stringify({ id: "reviewer", kind: "subagents", level: "global", project_path: null })]: false } }));
  const originalAgentsDir = process.env.LOOM_AGENTS_DIR;
  process.env.LOOM_AGENTS_DIR = agentsRoot;
  const socketPath = join(root, "host.sock");
  const token = "b".repeat(64);
  let host;
  let client;
  try {
    host = await startNodeHostServer({ socketPath, dbPath: join(root, "host.sqlite"), authToken: token, protoPath: PROTO_PATH });
    client = clientFor(socketPath);
    const listed = await desktop(client, "skills.list", { level: "project", projectPath: projectA }, token);
    assert.deepEqual(listed.skills.map(({ id, name, level, projectPath: owner }) => ({ id, name, level, owner })), [
      { id: "project-guide", name: "Project Guide", level: "project", owner: projectA },
    ]);
    assert.equal(listed.skills[0].enabled, false);
    assert.equal(listed.skills[0].path, skillPath);
    const read = await desktop(client, "skills.read", { id: "project-guide", projectPath: projectA }, token);
    assert.equal(read.skill.id, "project-guide");
    assert.equal(read.body, "\nKeep changes scoped.\n");
    assert.deepEqual(await desktop(client, "skills.read", { id: "project-guide", level: "project", projectPath: projectB }, token), { skill: null, body: null });
    assert.deepEqual(await desktop(client, "skills.read", { id: "missing" }, token), { skill: null, body: null });
    assert.deepEqual((await desktop(client, "agents.list", { projectPath: projectA }, token)).subagents.map(({ id, level, scope, tools, enabled }) => ({ id, level, scope, tools, enabled })), [
      { id: "reviewer", level: "global", scope: { mode: "global", projects: [] }, tools: ["Read", "Grep"], enabled: false },
    ]);
    await assert.rejects(desktop(client, "skills.list", { level: "invalid" }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    await assert.rejects(desktop(client, "skills.list", { level: "project" }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    await assert.rejects(desktop(client, "skills.list", { level: "project", projectPath: projectC }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    await assert.rejects(desktop(client, "skills.read", { id: "escaped-guide", level: "project", projectPath: projectC }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
  } finally {
    client?.close();
    await host?.stop();
    if (originalAgentsDir === undefined) delete process.env.LOOM_AGENTS_DIR;
    else process.env.LOOM_AGENTS_DIR = originalAgentsDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("skill and custom agent create/update RPCs validate input and preserve scope", async () => {
  const root = mkdtempSync(join(tmpdir(), "node-host-capability-mutations-"));
  chmodSync(root, 0o700);
  const agentsRoot = join(root, "agents");
  const projectA = join(root, "project-a");
  const projectB = join(root, "project-b");
  const projectC = join(root, "project-c");
  const projectD = join(root, "project-d");
  const outside = join(root, "outside");
  mkdirSync(projectA, { mode: 0o700 });
  mkdirSync(projectB, { mode: 0o700 });
  mkdirSync(projectC, { mode: 0o700 });
  mkdirSync(projectD, { mode: 0o700 });
  mkdirSync(outside, { mode: 0o700 });
  mkdirSync(join(outside, "outside-skill-dir"), { mode: 0o700 });
  symlinkSync(outside, join(projectC, ".agents"), "dir");
  mkdirSync(join(projectD, ".agents", "skills"), { recursive: true, mode: 0o700 });
  symlinkSync(join(outside, "outside-skill-dir"), join(projectD, ".agents", "skills", "escape-dir"), "dir");
  const originalAgentsDir = process.env.LOOM_AGENTS_DIR;
  process.env.LOOM_AGENTS_DIR = agentsRoot;
  const socketPath = join(root, "host.sock");
  const token = "c".repeat(64);
  let host;
  let client;
  try {
    host = await startNodeHostServer({ socketPath, dbPath: join(root, "host.sqlite"), authToken: token, protoPath: PROTO_PATH });
    client = clientFor(socketPath);
    const created = await desktop(client, "skills.create", { skill: {
      name: "Project Notes", level: "project", projectPath: projectA, shape: "dir",
      description: "Initial guide", body: "Start with the project checklist.", enabled: false,
    } }, token);
    assert.equal(created.skill.id, "project-notes");
    assert.equal(created.skill.enabled, false);
    assert.equal(created.skill.projectPath, projectA);
    assert.match(created.skill.path, /project-a\/.agents\/skills\/project-notes\/SKILL\.md$/);
    assert.equal((await desktop(client, "skills.list", { level: "project", projectPath: projectB }, token)).skills.length, 0);
    const updated = await desktop(client, "skills.update", { id: "project-notes", skill: {
      level: "project", projectPath: projectA, description: "Updated guide", body: "Run the checks.", enabled: true,
    } }, token);
    assert.equal(updated.skill.description, "Updated guide");
    assert.equal(updated.skill.enabled, true);
    assert.equal((await desktop(client, "skills.read", { id: "project-notes", projectPath: projectA }, token)).body, "\nRun the checks.\n");
    assert.deepEqual(await desktop(client, "skills.update", { id: "project-notes", skill: { level: "project", projectPath: projectB, body: "No access" } }, token), { skill: null });
    await assert.rejects(desktop(client, "skills.create", { skill: { id: "../escape", name: "Escape", level: "project", projectPath: projectA } }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    await assert.rejects(desktop(client, "skills.create", { skill: { name: "bad", level: "project", projectPath: "" } }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    await assert.rejects(desktop(client, "skills.create", { skill: { name: "Symlink escape", level: "project", projectPath: projectC } }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    assert.equal(existsSync(join(outside, "skills")), false);
    await assert.rejects(desktop(client, "skills.create", { skill: { name: "Escape Dir", shape: "dir", level: "project", projectPath: projectD, body: "Must not write outside" } }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    assert.equal(existsSync(join(outside, "outside-skill-dir", "SKILL.md")), false);

    const agent = await desktop(client, "agents.create", { subagent: {
      name: "Release Reviewer", description: "Review release changes", tools: ["Read", "Grep"],
      fallbackModels: ["backup/model"], thinkingLevel: "medium", body: "Check the release notes.",
    } }, token);
    assert.equal(agent.subagent.id, "release-reviewer");
    assert.deepEqual(agent.subagent.fallbackModels, ["backup/model"]);
    const agentUpdate = await desktop(client, "agents.update", { id: "release-reviewer", subagent: {
      description: "Updated reviewer", fallbackModels: "[backup/two, backup/three]", enabled: false,
    } }, token);
    assert.equal(agentUpdate.subagent.description, "Updated reviewer");
    assert.deepEqual(agentUpdate.subagent.fallbackModels, ["backup/two", "backup/three"]);
    assert.equal(agentUpdate.subagent.enabled, false);
    assert.match(readFileSync(agentUpdate.subagent.path, "utf8"), /Check the release notes\./);
    await assert.rejects(desktop(client, "agents.create", { subagent: { name: "Bad Agent", description: "No tools", tools: ["unknown"] } }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    await assert.rejects(desktop(client, "agents.create", { subagent: { name: "Bad Agent", description: "Bad level", thinkingLevel: "ultra" } }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
  } finally {
    client?.close();
    await host?.stop();
    if (originalAgentsDir === undefined) delete process.env.LOOM_AGENTS_DIR;
    else process.env.LOOM_AGENTS_DIR = originalAgentsDir;
    rmSync(root, { recursive: true, force: true });
  }
});
