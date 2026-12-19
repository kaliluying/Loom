import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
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

test("registered Host skill list/read and global custom agent list match Node Host scope", async () => {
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
    const renamedSkill = await desktop(client, "skills.update", { id: "project-notes", skill: {
      level: "project", projectPath: projectA, name: "Renamed Notes", body: "Renamed body.", enabled: false,
    } }, token);
    assert.equal(renamedSkill.skill.id, "project-notes");
    assert.equal(renamedSkill.skill.path, created.skill.path);
    assert.equal(renamedSkill.skill.name, "Renamed Notes");
    assert.equal(renamedSkill.skill.enabled, false);
    assert.equal(existsSync(join(projectA, ".agents", "skills", "project-notes")), true);
    assert.equal(readFileSync(renamedSkill.skill.path, "utf8").includes("Renamed body."), true);
    const renamedBack = await desktop(client, "skills.update", { id: "project-notes", skill: {
      level: "project", projectPath: projectA, name: "Project Notes", body: "Restored body.",
    } }, token);
    assert.equal(renamedBack.skill.id, "project-notes");
    assert.equal(renamedBack.skill.enabled, false);
    assert.deepEqual(await desktop(client, "skills.update", { id: "project-notes", skill: { level: "project", projectPath: projectB, body: "No access" } }, token), { skill: null });
    await assert.rejects(desktop(client, "skills.create", { skill: { id: "../escape", name: "Escape", level: "project", projectPath: projectA } }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    await assert.rejects(desktop(client, "skills.create", { skill: { name: "bad", level: "project", projectPath: "" } }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    await assert.rejects(desktop(client, "skills.create", { skill: { name: "Symlink escape", level: "project", projectPath: projectC } }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    assert.equal(existsSync(join(outside, "skills")), false);
    await assert.rejects(desktop(client, "skills.create", { skill: { name: "Escape Dir", shape: "dir", level: "project", projectPath: projectD, body: "Must not write outside" } }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    assert.equal(existsSync(join(outside, "outside-skill-dir", "SKILL.md")), false);

    const agent = await desktop(client, "agents.create", { subagent: {
      name: "Release Reviewer", description: "Review release changes", tools: ["Read", "Grep"],
      fallbackModels: ["backup/model"], thinkingLevel: "medium", maxTokens: 300000, body: "Check the release notes.",
    } }, token);
    assert.equal(agent.subagent.id, "release-reviewer");
    assert.equal(agent.subagent.maxTokens, 200000);
    assert.match(readFileSync(agent.subagent.path, "utf8"), /maxTokens: 200000/);
    assert.deepEqual(agent.subagent.fallbackModels, ["backup/model"]);
    const agentUpdate = await desktop(client, "agents.update", { id: "release-reviewer", subagent: {
      description: "Updated reviewer", fallbackModels: "[backup/two, backup/three]", enabled: false,
    } }, token);
    assert.equal(agentUpdate.subagent.description, "Updated reviewer");
    assert.deepEqual(agentUpdate.subagent.fallbackModels, ["backup/two", "backup/three"]);
    assert.equal(agentUpdate.subagent.enabled, false);
    assert.equal(agentUpdate.subagent.maxTokens, 200000);
    assert.match(readFileSync(agentUpdate.subagent.path, "utf8"), /Check the release notes\./);
    await assert.rejects(desktop(client, "agents.create", { subagent: { name: "Bad Agent", description: "No tools", tools: ["unknown"] } }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    await assert.rejects(desktop(client, "agents.create", { subagent: { name: "Bad Agent", description: "Bad level", thinkingLevel: "ultra" } }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);

    assert.equal((await desktop(client, "agents.active", {}, token)).subagents.length, 0);
    assert.equal((await desktop(client, "agents.setEnabled", { id: "Release Reviewer", enabled: true }, token)).subagent.enabled, true);
    assert.equal((await desktop(client, "agents.active", {}, token)).subagents[0].id, "release-reviewer");
    assert.match((await desktop(client, "agents.read", { id: "release-reviewer" }, token)).body, /Check the release notes/);
    assert.equal((await desktop(client, "agents.setScope", { id: "release-reviewer", scope: { mode: "global", projects: [] } }, token)).subagent.id, "release-reviewer");
    for (const prefix of ["skills", "agents"]) {
      await desktop(client, `${prefix}.setBuiltinEnabled`, { id: "builtin-review", enabled: false }, token);
      assert.deepEqual(await desktop(client, `${prefix}.disabledBuiltins`, {}, token), { disabled: ["builtin-review"] });
    }
    client.close();
    client = undefined;
    await host.stop();
    host = undefined;
    host = await startNodeHostServer({ socketPath, dbPath: join(root, "host.sqlite"), authToken: token, protoPath: PROTO_PATH });
    client = clientFor(socketPath);
    for (const prefix of ["skills", "agents"]) {
      assert.deepEqual(await desktop(client, `${prefix}.disabledBuiltins`, {}, token), { disabled: ["builtin-review"] });
      await desktop(client, `${prefix}.setBuiltinEnabled`, { id: "builtin-review", enabled: true }, token);
      assert.deepEqual(await desktop(client, `${prefix}.disabledBuiltins`, {}, token), { disabled: [] });
      await assert.rejects(desktop(client, `${prefix}.setBuiltinEnabled`, { id: "builtin-review", enabled: "false" }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    }
    assert.deepEqual(await desktop(client, "agents.remove", { id: "release-reviewer" }, token), { ok: true });
    assert.deepEqual(await desktop(client, "agents.read", { id: "release-reviewer" }, token), { subagent: null, body: null });
    assert.deepEqual(await desktop(client, "agents.remove", { id: "release-reviewer" }, token), { ok: false });

    await desktop(client, "skills.create", { skill: { name: "Project Notes", body: "Global notes" } }, token);
    await desktop(client, "skills.setEnabled", { id: "project-notes", level: "project", projectPath: projectA, enabled: false }, token);
    assert.deepEqual(await desktop(client, "skills.active", { projectPath: projectA }, token), { skills: [] });
    assert.equal((await desktop(client, "skills.active", { projectPath: projectB }, token)).skills[0].level, "global");
    assert.equal((await desktop(client, "skills.setScope", { id: "project-notes", scope: { mode: "global", projects: [] } }, token)).skill.level, "global");
    writeFileSync(join(updated.skill.path, "..", "resource.txt"), "Resource retained during move");
    const moved = await desktop(client, "skills.transfer", { id: "project-notes", from: { level: "project", projectPath: projectA }, to: { level: "project", projectPath: projectB } }, token);
    assert.equal(moved.skill.projectPath, projectB);
    assert.equal(existsSync(updated.skill.path), false);
    const resource = join(moved.skill.path, "..", "resource.txt");
    assert.equal(readFileSync(resource, "utf8"), "Resource retained during move");
    assert.deepEqual((await desktop(client, "skills.list", {}, token)).skills.map((item) => item.name), ["Project Notes"]);
    const renamed = await desktop(client, "skills.transfer", { id: "project-notes", from: { level: "project", projectPath: projectB }, to: { level: "global" } }, token);
    assert.equal(renamed.skill.id, "project-notes-2");
    assert.equal(renamed.skill.name, "Project Notes (2)");
    const movedResource = join(renamed.skill.path, "..", "resource.txt");
    assert.equal(existsSync(resource), false);
    assert.equal(readFileSync(movedResource, "utf8"), "Resource retained during move");
    assert.deepEqual(await desktop(client, "skills.remove", { id: "project-notes-2" }, token), { ok: true });
    assert.equal(existsSync(movedResource), false);
    assert.deepEqual(await desktop(client, "skills.remove", { id: "project-notes-2" }, token), { ok: false });

    const source = join(root, "import-guide");
    mkdirSync(source);
    writeFileSync(join(source, "SKILL.md"), "---\nname: Import Guide\n---\n\nImport steps.\n");
    writeFileSync(join(source, "resource.txt"), "Import resource");
    const imported = await desktop(client, "skills.import", { path: source, level: "project", projectPath: projectA, enabled: false }, token);
    assert.equal(imported.skill.enabled, false);
    assert.equal(readFileSync(join(imported.skill.path, "..", "resource.txt"), "utf8"), "Import resource");
    await assert.rejects(desktop(client, "skills.import", { path: source, level: "project", projectPath: projectA }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    await assert.rejects(desktop(client, "skills.import", { path: source, mode: "link", level: "project", projectPath: projectB }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    assert.equal(existsSync(join(projectB, ".agents", "skills", "import-guide")), false);
    symlinkSync(join(source, "resource.txt"), join(source, "unsafe-link"));
    await assert.rejects(desktop(client, "skills.import", { path: source, level: "project", projectPath: projectB }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    assert.equal(existsSync(join(projectB, ".agents", "skills", "import-guide")), false);
    assert.equal(readFileSync(join(source, "resource.txt"), "utf8"), "Import resource");
    await assert.rejects(desktop(client, "skills.import", { path: source, enabled: "false" }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    assert.equal(existsSync(join(agentsRoot, "skills", "import-guide")), false);
  } finally {
    client?.close();
    await host?.stop();
    if (originalAgentsDir === undefined) delete process.env.LOOM_AGENTS_DIR;
    else process.env.LOOM_AGENTS_DIR = originalAgentsDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("capability scopes filter project descendants and persist across restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "node-host-capability-scope-"));
  chmodSync(root, 0o700);
  const agentsRoot = join(root, "agents");
  const project = join(root, "project");
  const child = join(project, "package");
  const sibling = join(root, "sibling");
  mkdirSync(child, { recursive: true, mode: 0o700 });
  mkdirSync(sibling, { mode: 0o700 });
  const originalAgentsDir = process.env.LOOM_AGENTS_DIR;
  process.env.LOOM_AGENTS_DIR = agentsRoot;
  const socketPath = join(root, "host.sock");
  const token = "d".repeat(64);
  let host;
  let client;
  try {
    host = await startNodeHostServer({ socketPath, dbPath: join(root, "host.sqlite"), authToken: token, protoPath: PROTO_PATH });
    client = clientFor(socketPath);
    const created = await desktop(client, "skills.create", { skill: { name: "Scoped Notes", body: "Only in the project." } }, token);
    await desktop(client, "skills.setScope", { id: created.skill.id, scope: { mode: "projects", projects: [project + "/"] } }, token);
    const active = async (projectPath) => (await desktop(client, "skills.active", { projectPath }, token)).skills.map((item) => item.id);
    assert.deepEqual(await active(project), ["scoped-notes"]);
    assert.deepEqual(await active(child), ["scoped-notes"]);
    assert.deepEqual(await active(sibling), []);
    assert.deepEqual(await active(""), []);
    await assert.rejects(desktop(client, "skills.setScope", { id: created.skill.id, scope: { mode: "bad", projects: [] } }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    client.close();
    client = undefined;
    await host.stop();
    host = await startNodeHostServer({ socketPath, dbPath: join(root, "host.sqlite"), authToken: token, protoPath: PROTO_PATH });
    client = clientFor(socketPath);
    assert.deepEqual(await active(child), ["scoped-notes"]);
    assert.deepEqual(await active(sibling), []);
  } finally {
    client?.close();
    await host?.stop();
    if (originalAgentsDir === undefined) delete process.env.LOOM_AGENTS_DIR;
    else process.env.LOOM_AGENTS_DIR = originalAgentsDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("failed skill disable-state persistence rolls back imported documents", async () => {
  const root = mkdtempSync(join(tmpdir(), "node-host-capability-import-rollback-"));
  chmodSync(root, 0o700);
  const agentsRoot = join(root, "agents");
  const source = join(root, "source");
  mkdirSync(source, { mode: 0o700 });
  writeFileSync(join(source, "SKILL.md"), "---\nname: Imported Guide\n---\n\nGuide body.\n");
  writeFileSync(join(root, "agent-capabilities"), "not a directory");
  const originalAgentsDir = process.env.LOOM_AGENTS_DIR;
  process.env.LOOM_AGENTS_DIR = agentsRoot;
  const socketPath = join(root, "host.sock");
  const token = "e".repeat(64);
  let host;
  let client;
  try {
    host = await startNodeHostServer({ socketPath, dbPath: join(root, "host.sqlite"), authToken: token, protoPath: PROTO_PATH });
    client = clientFor(socketPath);
    await assert.rejects(desktop(client, "skills.import", { path: source, enabled: false }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    assert.equal(existsSync(join(agentsRoot, "skills", "imported-guide")), false);
  } finally {
    client?.close();
    await host?.stop();
    if (originalAgentsDir === undefined) delete process.env.LOOM_AGENTS_DIR;
    else process.env.LOOM_AGENTS_DIR = originalAgentsDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("cross-device skill transfer keeps its source when destination rename fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "node-host-capability-transfer-rollback-"));
  chmodSync(root, 0o700);
  const agentsRoot = join(root, "agents");
  const project = join(root, "project");
  mkdirSync(project, { mode: 0o700 });
  const originalAgentsDir = process.env.LOOM_AGENTS_DIR;
  process.env.LOOM_AGENTS_DIR = agentsRoot;
  const socketPath = join(root, "host.sock");
  const token = "f".repeat(64);
  let host;
  let client;
  try {
    host = await startNodeHostServer({ socketPath, dbPath: join(root, "host.sqlite"), authToken: token, protoPath: PROTO_PATH });
    client = clientFor(socketPath);
    const scope = { level: "project", projectPath: project };
    const source = await desktop(client, "skills.create", { skill: { name: "Rollback Notes", level: scope.level, projectPath: project, shape: "dir", body: "Source copy." } }, token);
    await desktop(client, "skills.create", { skill: { name: "Rollback Notes", body: "Existing global copy." } }, token);
    const sourceDirectory = join(project, ".agents", "skills", "rollback-notes");
    const targetDirectory = join(agentsRoot, "skills", "rollback-notes-2");
    writeFileSync(join(sourceDirectory, "resource.txt"), "retained");
    const originalRenameSync = fs.renameSync;
    const originalWriteFileSync = fs.writeFileSync;
    fs.renameSync = (from, to, ...args) => {
      if (from === sourceDirectory && to === targetDirectory) throw Object.assign(new Error("simulated cross-device move"), { code: "EXDEV" });
      return originalRenameSync(from, to, ...args);
    };
    fs.writeFileSync = (path, data, ...args) => {
      if (typeof data === "string" && data.includes("name: Rollback Notes (2)")) throw Object.assign(new Error("simulated destination write failure"), { code: "EIO" });
      return originalWriteFileSync(path, data, ...args);
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(desktop(client, "skills.transfer", { id: source.skill.id, from: scope, to: { level: "global" } }, token), /simulated destination write failure/u);
    } finally {
      fs.renameSync = originalRenameSync;
      fs.writeFileSync = originalWriteFileSync;
      syncBuiltinESMExports();
    }
    assert.equal(existsSync(sourceDirectory), true);
    assert.equal(readFileSync(join(sourceDirectory, "resource.txt"), "utf8"), "retained");
    assert.equal(existsSync(targetDirectory), false);
  } finally {
    client?.close();
    await host?.stop();
    if (originalAgentsDir === undefined) delete process.env.LOOM_AGENTS_DIR;
    else process.env.LOOM_AGENTS_DIR = originalAgentsDir;
    rmSync(root, { recursive: true, force: true });
  }
});
