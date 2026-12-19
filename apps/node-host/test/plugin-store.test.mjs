import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createRequire } from "node:module";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { PluginStore } from "../dist/plugin-store.js";
import { startNodeHostServer } from "../dist/index.js";
import { resolve } from "node:path";

const PROTO_PATH = resolve(import.meta.dirname, "../../../packages/host-protocol/proto/agent_host/v1/host.proto");
const unzipper = createRequire(import.meta.url)("unzipper");
function clientFor(socketPath) {
  const definition = protoLoader.loadSync(PROTO_PATH, { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true });
  return new (grpc.loadPackageDefinition(definition).agent_host.v1.HostControl)(`unix://${socketPath}`, grpc.credentials.createInsecure());
}
function rpc(client, method, params, token) {
  const metadata = new grpc.Metadata(); metadata.add("x-pi-host-token", token);
  return new Promise((resolveCall, reject) => client.ExecuteDesktopRpc({ method, paramsJson: JSON.stringify(params) }, metadata, { deadline: new Date(Date.now() + 5000) }, (error, result) => error ? reject(error) : resolveCall(JSON.parse(result.resultJson))));
}

async function fixture(root, id = "demo.plugin", version = "1.0.0", extra = {}) {
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "main.js"), "export function onLoad() {}\n");
  await writeFile(join(root, "manifest.json"), JSON.stringify({
    schemaVersion: 1, id, name: "Demo", version, main: "main.js", permissions: ["ui.view"],
    contributes: { commands: [{ id: "hello", title: "Hello" }] }, ...extra,
  }));
  return root;
}

test("plugin store installs, persists, summarizes, scopes, disables, and uninstalls local fixtures", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "node-plugin-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = await fixture(join(root, "source"));
  const data = join(root, "data");
  const store = new PluginStore(data);
  const installed = await store.installFromPath(source, { grantedPermissions: ["ui.view"] });
  assert.equal(installed.result.plugin.id, "demo.plugin");
  assert.equal(installed.result.plugin.enabled, true);
  assert.deepEqual(installed.result.permissionDiff, { added: ["ui.view"], removed: [] });
  const replacement = await fixture(join(root, "replacement"), "demo.plugin", "2.0.0");
  await writeFile(join(replacement, "main.js"), "export function onLoad() { return 2; }\n");
  const upgraded = await store.installFromPath(replacement, { grantedPermissions: ["ui.view"] });
  assert.equal(upgraded.result.upgraded, true);
  assert.equal(upgraded.result.plugin.version, "2.0.0");
  store.setScope("demo.plugin", { mode: "project", projects: ["/workspace"] });
  store.setAutoUpdate("demo.plugin", true);
  assert.equal(store.disable("demo.plugin").plugin.enabled, false);
  assert.equal(store.enable("demo.plugin").plugin.enabled, true);

  const restarted = new PluginStore(data);
  const restored = restarted.list()[0];
  assert.equal(restored.id, "demo.plugin");
  assert.equal(restored.autoUpdate, true);
  assert.deepEqual(restored.scope, { mode: "project", projects: ["/workspace"] });
  assert.equal(restarted.uninstall("demo.plugin").ok, true);
  assert.deepEqual(restarted.list(), []);
});

test("plugin store localizes summaries and synchronizes bundled plugins without permitting uninstall", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "node-plugin-builtins-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const builtins = join(root, "builtins");
  await fixture(join(builtins, "hello"), "builtin.hello", "1.0.0", { i18n: { "zh-CN": { name: "你好插件" } } });
  const store = new PluginStore(join(root, "data"), builtins);
  store.setLocale("zh-CN");
  assert.equal(store.list()[0].name, "你好插件");
  assert.throws(() => store.uninstall("builtin.hello"), /bundled plugin cannot be uninstalled/u);
  await rm(join(builtins, "hello"), { recursive: true });
  store.syncBuiltins();
  assert.deepEqual(store.list(), []);
});

test("plugin install rejects missing grants, bad checksums, and sanitized id collisions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "node-plugin-rejections-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new PluginStore(join(root, "data"));
  const first = await fixture(join(root, "first"), "a.plugin");
  await assert.rejects(store.installFromPath(first, { grantedPermissions: [] }), /PLUGIN_PERMISSION_DENIED/u);
  await store.installFromPath(first, { grantedPermissions: ["ui.view"] });
  const second = await fixture(join(root, "second"), "a.plugin");
  await store.installFromPath(second, { grantedPermissions: ["ui.view"] });
  const packagePath = join(root, "synthetic.piplug");
  await writeFile(packagePath, Buffer.from("not a zip archive"));
  await assert.rejects(store.installFromPackage(packagePath, { expectedShasum: createHash("sha256").update("different").digest("hex") }), /PLUGIN_INTEGRITY/u);
  assert.deepEqual(store.list().map((row) => row.id), ["a.plugin"]);
});

test("plugin manifest contributions require their declared grants", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "node-plugin-required-grants-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new PluginStore(join(root, "data"));
  const agent = await fixture(join(root, "agent"), "agent.plugin", "1.0.0", {
    permissions: [], contributes: { agentExtensions: ["extension.js"] },
  });
  await writeFile(join(agent, "extension.js"), "export {};\n");
  await assert.rejects(store.installFromPath(agent), /requires.*agent\.extension/u);
  const provider = await fixture(join(root, "provider"), "provider.plugin", "1.0.0", {
    permissions: [], contributes: { providers: [{ id: "demo", name: "Demo", baseUrl: "https://example.com", models: [{ id: "demo-model" }], authKind: "oauth" }] },
  });
  await assert.rejects(store.installFromPath(provider), /requires.*provider\.register/u);
  const oauth = await fixture(join(root, "oauth"), "oauth.plugin", "1.0.0", {
    permissions: ["provider.register"], contributes: { providers: [{ id: "demo", name: "Demo", baseUrl: "https://example.com", models: [{ id: "demo-model" }], authKind: "oauth" }] },
  });
  await assert.rejects(store.installFromPath(oauth), /require.*provider\.oauth/u);
  await assert.deepEqual(store.list(), []);
});

test("marketplace source cannot install trusted agent extension code", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "node-plugin-marketplace-trusted-extension-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = await fixture(join(root, "source"), "trusted.plugin", "1.0.0", {
    permissions: ["agent.extension"], contributes: { agentExtensions: ["extension.js"] },
  });
  await writeFile(join(source, "extension.js"), "export {};\n");
  const store = new PluginStore(join(root, "data"));
  await assert.rejects(store.installFromPath(source, { source: "marketplace", grantedPermissions: ["agent.extension"] }), /PLUGIN_MARKET_UNTRUSTED_PERMISSION/u);
  assert.deepEqual(store.list(), []);
});

test("plugin store installs a synthetic store-only ZIP through the installed unzipper library", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "node-plugin-zip-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = Buffer.from("UEsDBBQAAAAAAKBAk12tJDsmcgAAAHIAAAANAAAAbWFuaWZlc3QuanNvbnsiaWQiOiJ6aXAuZGVtbyIsIm5hbWUiOiJaaXAgRGVtbyIsInZlcnNpb24iOiIxLjAuMCIsIm1haW4iOiJtYWluLmpzIiwicGVybWlzc2lvbnMiOlsidWkudmlldyJdLCJzY2hlbWFWZXJzaW9uIjoxfVBLAwQUAAAAAACgQJNdxRo7rRwAAAAcAAAABwAAAG1haW4uanNleHBvcnQgZnVuY3Rpb24gb25Mb2FkKCkge30KUEsBAhQDFAAAAAAAoECTXa0kOyZyAAAAcgAAAA0AAAAAAAAAAAAAAIABAAAAAG1hbmlmZXN0Lmpzb25QSwECFAMUAAAAAACgQJNdxRo7rRwAAAAcAAAABwAAAAAAAAAAAAAAgAGdAAAAbWFpbi5qc1BLBQYAAAAAAgACAHAAAADeAAAAAAA=", "base64");
  const packagePath = join(root, "demo.piplug");
  await writeFile(packagePath, archive);
  const store = new PluginStore(join(root, "data"));
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(store.installFromPackage(packagePath, { signal: cancelled.signal }), /PLUGIN_MARKET_CANCELLED/u);
  assert.deepEqual(store.list(), []);
  const installed = await store.installFromPackage(packagePath, {
    expectedShasum: createHash("sha256").update(archive).digest("hex"),
    grantedPermissions: ["ui.view"],
  });
  assert.equal(installed.result.plugin.id, "zip.demo");
  assert.equal(installed.result.plugin.source, "installed");
});

test("plugin store rejects compressed ZIP entries", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "node-plugin-compressed-zip-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packagePath = join(root, "compressed.piplug");
  await writeFile(packagePath, Buffer.from("synthetic zip"));
  const store = new PluginStore(join(root, "data"));
  const originalOpen = unzipper.Open.buffer;
  let entryRead = false;
  unzipper.Open.buffer = async () => ({ files: [{
    path: "manifest.json", type: "File", compressionMethod: 8, uncompressedSize: 1, compressedSize: 1, externalFileAttributes: 0,
    stream() { entryRead = true; const stream = new PassThrough(); setImmediate(() => stream.end("x")); return stream; },
  }] });
  try {
    await assert.rejects(store.installFromPackage(packagePath), /store-only ZIP/u);
    assert.equal(entryRead, false);
    assert.deepEqual(store.list(), []);
  } finally {
    unzipper.Open.buffer = originalOpen;
  }
});

test("plugin store refuses to overwrite a corrupt registry", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "node-plugin-corrupt-registry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, "data");
  await mkdir(join(data, "plugins"), { recursive: true });
  const registryPath = join(data, "plugins", "registry.json");
  const contents = Buffer.from("{broken registry");
  await writeFile(registryPath, contents);
  assert.throws(() => new PluginStore(data), /plugin registry is corrupt/u);
  assert.deepEqual(await readFile(registryPath), contents);
});

test("marketplace cancellation during archive extraction prevents installation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "node-plugin-extract-cancel-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packagePath = join(root, "pending.piplug");
  await writeFile(packagePath, Buffer.from("archive fixture"));
  const store = new PluginStore(join(root, "data"));
  const controller = new AbortController();
  const originalOpen = unzipper.Open.buffer;
  unzipper.Open.buffer = async () => ({ files: [{
    path: "manifest.json", type: "File", compressionMethod: 0, uncompressedSize: 20, compressedSize: 10, externalFileAttributes: 0,
    stream() { const stream = new PassThrough(); setImmediate(() => controller.abort()); return stream; },
  }] });
  try {
    await assert.rejects(store.installFromPackage(packagePath, { signal: controller.signal }), /PLUGIN_MARKET_CANCELLED/u);
    assert.deepEqual(store.list(), []);
  } finally {
    unzipper.Open.buffer = originalOpen;
  }
});

test("plugin directory copy rejects symlinks and path references escaping the manifest root", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "node-plugin-paths-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outside = join(root, "outside");
  await mkdir(outside);
  const source = await fixture(join(root, "source"));
  await symlink(outside, join(source, "linked"), "dir");
  const store = new PluginStore(join(root, "data"));
  await assert.rejects(store.installFromPath(source), /symlinks are not allowed/u);
  const bad = await fixture(join(root, "bad"), "bad.plugin", "1.0.0", { main: "../outside.js" });
  assert.throws(() => store.loadDev(bad), /must not contain|path escapes plugin root/u);
  assert.deepEqual(store.list(), []);
});

test("failed plugin uninstall restores installed files and plugin data", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "node-plugin-uninstall-rollback-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new PluginStore(join(root, "data"));
  const source = await fixture(join(root, "source"));
  await store.installFromPath(source, { grantedPermissions: ["ui.view"] });
  const installedFile = join(root, "data", "plugins", "installed", "demo.plugin", "main.js");
  const pluginData = join(root, "data", "plugins", "data", "demo.plugin");
  await mkdir(pluginData, { recursive: true });
  await writeFile(join(pluginData, "state.json"), "{\"kept\":true}");
  const save = store.save.bind(store);
  store.save = () => { throw new Error("simulated registry write failure"); };
  assert.throws(() => store.uninstall("demo.plugin"), /simulated registry write failure/u);
  store.save = save;
  assert.equal(store.list()[0].id, "demo.plugin");
  await assert.doesNotReject(() => access(installedFile));
  await assert.doesNotReject(() => access(join(pluginData, "state.json")));
});

test("plugin lifecycle operations are registered on authenticated HostControl Desktop RPC", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "node-plugin-rpc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = await fixture(join(root, "source"));
  const originalDataDir = process.env.LOOM_DATA_DIR;
  process.env.LOOM_DATA_DIR = join(root, "profile");
  const token = "d".repeat(64);
  const socketPath = join(root, "host.sock");
  let host; let client;
  try {
    host = await startNodeHostServer({ socketPath, dbPath: join(root, "profile", "python-host", "host.sqlite"), authToken: token, protoPath: PROTO_PATH });
    client = clientFor(socketPath);
    assert.deepEqual((await rpc(client, "plugins.list", {}, token)).plugins, []);
    const installed = await rpc(client, "plugins.installFromPath", { path: source }, token);
    assert.equal(installed.result.plugin.id, "demo.plugin");
    assert.deepEqual(await rpc(client, "plugins.setLocale", { locale: "zh-CN" }, token), { ok: true, locale: "zh-CN" });
    assert.equal((await rpc(client, "plugins.setScope", { id: "demo.plugin", scope: { mode: "project", projects: ["/workspace"] } }, token)).plugin.scope.mode, "project");
    assert.equal((await rpc(client, "plugins.setAutoUpdate", { id: "demo.plugin", enabled: true }, token)).plugin.autoUpdate, true);
    assert.equal((await rpc(client, "plugins.disable", { id: "demo.plugin" }, token)).plugin.enabled, false);
    assert.equal((await rpc(client, "plugins.enable", { id: "demo.plugin" }, token)).plugin.enabled, true);
    assert.equal((await rpc(client, "plugins.loadDev", { path: source }, token)).plugin.source, "dev");
    assert.deepEqual(await rpc(client, "plugins.uninstall", { id: "demo.plugin" }, token), { ok: true });
    const packagePath = join(root, "host-control.piplug");
    await writeFile(packagePath, Buffer.from("UEsDBBQAAAAAAKBAk12tJDsmcgAAAHIAAAANAAAAbWFuaWZlc3QuanNvbnsiaWQiOiJ6aXAuZGVtbyIsIm5hbWUiOiJaaXAgRGVtbyIsInZlcnNpb24iOiIxLjAuMCIsIm1haW4iOiJtYWluLmpzIiwicGVybWlzc2lvbnMiOlsidWkudmlldyJdLCJzY2hlbWFWZXJzaW9uIjoxfVBLAwQUAAAAAACgQJNdxRo7rRwAAAAcAAAABwAAAG1haW4uanNleHBvcnQgZnVuY3Rpb24gb25Mb2FkKCkge30KUEsBAhQDFAAAAAAAoECTXa0kOyZyAAAAcgAAAA0AAAAAAAAAAAAAAIABAAAAAG1hbmlmZXN0Lmpzb25QSwECFAMUAAAAAACgQJNdxRo7rRwAAAAcAAAABwAAAAAAAAAAAAAAgAGdAAAAbWFpbi5qc1BLBQYAAAAAAgACAHAAAADeAAAAAAA=", "base64"));
    const checksum = createHash("sha256").update(await readFile(packagePath)).digest("hex");
    assert.equal((await rpc(client, "plugins.installFromPackage", { path: packagePath, expectedShasum: checksum, grantedPermissions: ["ui.view"] }, token)).result.plugin.id, "zip.demo");
    await assert.rejects(rpc(client, "plugins.unknown", {}, token), (error) => error.code === grpc.status.UNIMPLEMENTED);
  } finally {
    client?.close();
    await host?.stop();
    if (originalDataDir === undefined) delete process.env.LOOM_DATA_DIR; else process.env.LOOM_DATA_DIR = originalDataDir;
  }
});
