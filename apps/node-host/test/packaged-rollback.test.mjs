import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PROTO_PATH = process.env.LOOM_HOST_PROTO?.trim() || resolve(REPO_ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");
const NODE_CLI_PATH = process.env.LOOM_NODE_HOST_ENTRY?.trim() || resolve(REPO_ROOT, "apps/node-host/dist/cli.js");

function metadata(token) {
  const value = new grpc.Metadata();
  value.add("x-pi-host-token", token);
  return value;
}

function clientFor(socketPath) {
  const definition = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const HostControl = grpc.loadPackageDefinition(definition).agent_host.v1.HostControl;
  return new HostControl(`unix://${socketPath}`, grpc.credentials.createInsecure());
}

function rpc(client, method, request, token) {
  return new Promise((resolveCall, rejectCall) => {
    client[method](request, metadata(token), { deadline: new Date(Date.now() + 8_000) }, (error, response) => {
      if (error) rejectCall(error);
      else resolveCall(response);
    });
  });
}

function desktopRpc(client, method, params, token) {
  return rpc(client, "ExecuteDesktopRpc", { method, paramsJson: JSON.stringify(params) }, token)
    .then((response) => JSON.parse(response.resultJson));
}

function waitForExit(child) {
  return new Promise((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("close", (code, signal) => resolveExit({ code, signal }));
  });
}

async function startPackagedCli(profile) {
  assert.ok(existsSync(NODE_CLI_PATH), `Build Node Host first: ${NODE_CLI_PATH}`);
  const token = randomBytes(32).toString("hex");
  const socketPath = join(profile, "python-host", "host.sock");
  const dbPath = join(profile, "python-host", "host.sqlite");
  mkdirSync(join(profile, "python-host"), { recursive: true, mode: 0o700 });
  chmodSync(profile, 0o700);
  chmodSync(join(profile, "python-host"), 0o700);

  const child = spawn(process.execPath, [NODE_CLI_PATH, "--socket", socketPath, "--db", dbPath, "--proto", PROTO_PATH], {
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LANG: "en_US.UTF-8",
      LOOM_DATA_DIR: profile,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8_000); });
  child.stdin.end(`${token}\n`);
  const exitPromise = waitForExit(child);

  const ready = new Promise((resolveReady, rejectReady) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectReady(new Error(`Node Host did not become ready: ${stderr}`));
    }, 10_000);
    const onReady = () => {
      if (settled || !stdout.includes("READY\n")) return;
      settled = true;
      clearTimeout(timer);
      resolveReady();
    };
    child.stdout.on("data", onReady);
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectReady(new Error(`Node Host exited before READY (code=${code}, signal=${signal}): ${stderr}`));
    });
  });

  try {
    await ready;
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exitPromise.catch(() => {});
    throw error;
  }

  const client = clientFor(socketPath);
  await rpc(client, "Health", {}, token);
  return {
    client,
    token,
    async stop() {
      client.close();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      const result = await exitPromise;
      assert.deepEqual(result, { code: 0, signal: null }, stderr);
    },
  };
}

test("packaged Node Host starts in a disposable profile and restores SQLite, plugin, capability, and storage state", async (t) => {
  const root = mkdtempSync(join("/tmp", "nh-rb-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, "profile");
  const snapshot = join(root, "baseline-profile");
  const projectRoot = join(root, "project");
  const pluginSource = join(root, "plugin-source");
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  mkdirSync(projectRoot, { mode: 0o700 });
  mkdirSync(pluginSource, { mode: 0o700 });
  writeFileSync(join(pluginSource, "main.js"), "export function onLoad() { return 'fixture'; }\n");
  writeFileSync(join(pluginSource, "manifest.json"), JSON.stringify({
    schemaVersion: 1,
    id: "rollback.fixture",
    name: "Rollback Fixture",
    version: "1.0.0",
    main: "main.js",
    permissions: ["ui.view"],
  }));

  let host = await startPackagedCli(profile);
  let baselineSession;
  let baselineGrant;
  try {
    const { client, token } = host;
    baselineSession = await rpc(client, "CreateSession", {
      projectRoot,
      title: "Rollback baseline",
      idempotencyKey: "rollback-session",
    }, token);
    baselineGrant = await rpc(client, "GrantCapability", {
      sessionId: baselineSession.id,
      projectRoot,
      capability: "plugin.call",
      capabilityClass: "plugin.call",
      idempotencyKey: "rollback-grant",
    }, token);
    await rpc(client, "SetSettings", {
      settingsJson: JSON.stringify({ language: "en", theme: "dark", rollbackFixture: "baseline" }),
      mergeObject: false,
    }, token);
    const installed = await desktopRpc(client, "plugins.installFromPath", { path: pluginSource }, token);
    assert.equal(installed.result.plugin.id, "rollback.fixture");
    assert.equal(installed.result.plugin.enabled, true);

    const pluginData = join(profile, "plugins", "data", "rollback.fixture");
    mkdirSync(pluginData, { recursive: true, mode: 0o700 });
    writeFileSync(join(pluginData, "state.json"), JSON.stringify({ version: 1, state: "baseline" }));
    const baselineSettings = await rpc(client, "GetSettings", {}, token);
    const baselinePlugins = await desktopRpc(client, "plugins.list", {}, token);
    assert.equal(baselinePlugins.plugins[0].version, "1.0.0");
    assert.equal(statSync(profile).mode & 0o777, 0o700);
    assert.equal(statSync(join(profile, "python-host")).mode & 0o777, 0o700);
    await host.stop();
    host = null;

    cpSync(profile, snapshot, { recursive: true, force: false, errorOnExist: true });

    host = await startPackagedCli(profile);
    const mutationClient = host.client;
    const mutationToken = host.token;
    await rpc(mutationClient, "SetSettings", {
      settingsJson: JSON.stringify({ language: "zh-CN", theme: "light", rollbackFixture: "mutated" }),
      mergeObject: false,
    }, mutationToken);
    await rpc(mutationClient, "RevokeCapability", {
      sessionId: baselineSession.id,
      projectRoot,
      grantId: baselineGrant.id,
    }, mutationToken);
    await desktopRpc(mutationClient, "plugins.disable", { id: "rollback.fixture" }, mutationToken);
    writeFileSync(join(profile, "plugins", "data", "rollback.fixture", "state.json"), JSON.stringify({ version: 2, state: "mutated" }));
    await host.stop();
    host = null;

    rmSync(profile, { recursive: true, force: true });
    cpSync(snapshot, profile, { recursive: true, force: false, errorOnExist: true });

    host = await startPackagedCli(profile);
    const restoredSettings = await rpc(host.client, "GetSettings", {}, host.token);
    assert.deepEqual(JSON.parse(restoredSettings.settingsJson), JSON.parse(baselineSettings.settingsJson));
    const restoredSession = await rpc(host.client, "GetSession", { sessionId: baselineSession.id }, host.token);
    assert.equal(restoredSession.id, baselineSession.id);
    assert.equal(restoredSession.title, "Rollback baseline");
    const restoredPlugins = await desktopRpc(host.client, "plugins.list", {}, host.token);
    assert.equal(restoredPlugins.plugins.length, 1);
    assert.equal(restoredPlugins.plugins[0].id, "rollback.fixture");
    assert.equal(restoredPlugins.plugins[0].version, "1.0.0");
    assert.equal(restoredPlugins.plugins[0].enabled, true);
    assert.deepEqual(JSON.parse(readFileSync(join(profile, "plugins", "data", "rollback.fixture", "state.json"), "utf8")), { version: 1, state: "baseline" });
    const admission = await rpc(host.client, "AdmitPluginTool", {
      sessionId: baselineSession.id,
      pluginId: "rollback.fixture",
      toolName: "fixture",
      argumentsJson: "{}",
      idempotencyKey: "rollback-admission",
      toolCallId: "rollback-admission",
      principal: "electron-main",
    }, host.token);
    assert.equal(admission.admitted, true);
  } finally {
    await host?.stop().catch(() => {});
  }
});
