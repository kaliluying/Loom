import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { startNodeHostServer } from "../dist/index.js";

const PROTO_PATH = join(import.meta.dirname, "../../../packages/host-protocol/proto/agent_host/v1/host.proto");
const packages = {
  "1.0.0": Buffer.from("UEsDBBQAAAAAAKBAk11Eu0mYeAAAAHgAAAANAAAAbWFuaWZlc3QuanNvbnsiaWQiOiJtYXJrZXQuZGVtbyIsIm5hbWUiOiJNYXJrZXQgRGVtbyIsInZlcnNpb24iOiIxLjAuMCIsIm1haW4iOiJtYWluLmpzIiwicGVybWlzc2lvbnMiOlsidWkudmlldyJdLCJzY2hlbWFWZXJzaW9uIjoxfVBLAwQUAAAAAACgQJNdxRo7rRwAAAAcAAAABwAAAG1haW4uanNleHBvcnQgZnVuY3Rpb24gb25Mb2FkKCkge30KUEsBAhQDFAAAAAAAoECTXUS7SZh4AAAAeAAAAA0AAAAAAAAAAAAAAIABAAAAAG1hbmlmZXN0Lmpzb25QSwECFAMUAAAAAACgQJNdxRo7rRwAAAAcAAAABwAAAAAAAAAAAAAAgAGjAAAAbWFpbi5qc1BLBQYAAAAAAgACAHAAAADkAAAAAAA=", "base64"),
  "2.0.0": Buffer.from("UEsDBBQAAAAAAKBAk10iEw83eAAAAHgAAAANAAAAbWFuaWZlc3QuanNvbnsiaWQiOiJtYXJrZXQuZGVtbyIsIm5hbWUiOiJNYXJrZXQgRGVtbyIsInZlcnNpb24iOiIyLjAuMCIsIm1haW4iOiJtYWluLmpzIiwicGVybWlzc2lvbnMiOlsidWkudmlldyJdLCJzY2hlbWFWZXJzaW9uIjoxfVBLAwQUAAAAAACgQJNdxRo7rRwAAAAcAAAABwAAAG1haW4uanNleHBvcnQgZnVuY3Rpb24gb25Mb2FkKCkge30KUEsBAhQDFAAAAAAAoECTXSITDzd4AAAAeAAAAA0AAAAAAAAAAAAAAIABAAAAAG1hbmlmZXN0Lmpzb25QSwECFAMUAAAAAACgQJNdxRo7rRwAAAAcAAAABwAAAAAAAAAAAAAAgAGjAAAAbWFpbi5qc1BLBQYAAAAAAgACAHAAAADkAAAAAAA=", "base64"),
};
const trustedExtensionPackage = Buffer.from("UEsDBBQAAAAAAKBAk10v23l9vQAAAL0AAAANAAAAbWFuaWZlc3QuanNvbnsiaWQiOiJtYXJrZXQuZXh0ZW5zaW9uIiwibmFtZSI6Ik1hcmtldCBFeHRlbnNpb24iLCJ2ZXJzaW9uIjoiMS4wLjAiLCJtYWluIjoibWFpbi5qcyIsInBlcm1pc3Npb25zIjpbImFnZW50LmV4dGVuc2lvbiJdLCJjb250cmlidXRlcyI6eyJhZ2VudEV4dGVuc2lvbnMiOlsiZXh0ZW5zaW9uLmpzIl19LCJzY2hlbWFWZXJzaW9uIjoxfVBLAwQUAAAAAACgQJNdUUQHQAsAAAALAAAABwAAAG1haW4uanNleHBvcnQge307ClBLAwQUAAAAAACgQJNdUUQHQAsAAAALAAAADAAAAGV4dGVuc2lvbi5qc2V4cG9ydCB7fTsKUEsBAhQDFAAAAAAAoECTXS/beX29AAAAvQAAAA0AAAAAAAAAAAAAAIABAAAAAG1hbmlmZXN0Lmpzb25QSwECFAMUAAAAAACgQJNdUUQHQAsAAAALAAAABwAAAAAAAAAAAAAAgAHoAAAAbWFpbi5qc1BLAQIUAxQAAAAAAKBAk11RRAdACwAAAAsAAAAMAAAAAAAAAAAAAACAARgBAABleHRlbnNpb24uanNQSwUGAAAAAAMAAwCqAAAATQEAAAAA", "base64");
const wrongIdentityPackage = Buffer.from("UEsDBBQAAAAAAKBAk12tJDsmcgAAAHIAAAANAAAAbWFuaWZlc3QuanNvbnsiaWQiOiJ6aXAuZGVtbyIsIm5hbWUiOiJaaXAgRGVtbyIsInZlcnNpb24iOiIxLjAuMCIsIm1haW4iOiJtYWluLmpzIiwicGVybWlzc2lvbnMiOlsidWkudmlldyJdLCJzY2hlbWFWZXJzaW9uIjoxfVBLAwQUAAAAAACgQJNdxRo7rRwAAAAcAAAABwAAAG1haW4uanNleHBvcnQgZnVuY3Rpb24gb25Mb2FkKCkge30KUEsBAhQDFAAAAAAAoECTXa0kOyZyAAAAcgAAAA0AAAAAAAAAAAAAAIABAAAAAG1hbmlmZXN0Lmpzb25QSwECFAMUAAAAAACgQJNdxRo7rRwAAAAcAAAABwAAAAAAAAAAAAAAgAGdAAAAbWFpbi5qc1BLBQYAAAAAAgACAHAAAADeAAAAAAA=", "base64");

function clientFor(socketPath) {
  const definition = protoLoader.loadSync(PROTO_PATH, { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true });
  return new (grpc.loadPackageDefinition(definition).agent_host.v1.HostControl)(`unix://${socketPath}`, grpc.credentials.createInsecure());
}

function rpc(client, method, params, token) {
  const metadata = new grpc.Metadata(); metadata.add("x-pi-host-token", token);
  return new Promise((resolve, reject) => client.ExecuteDesktopRpc({ method, paramsJson: JSON.stringify(params) }, metadata, { deadline: new Date(Date.now() + 15_000) }, (error, result) => error ? reject(error) : resolve(JSON.parse(result.resultJson))));
}

function notificationMetadata(token) {
  const metadata = new grpc.Metadata();
  metadata.add("x-pi-host-token", token);
  return metadata;
}

function collectNotifications(stream, count) {
  return new Promise((resolve, reject) => {
    const items = [];
    const timer = setTimeout(() => reject(new Error("timed out waiting for notifications")), 5_000);
    stream.on("data", (item) => {
      items.push(item);
      if (items.length >= count) {
        clearTimeout(timer);
        resolve(items);
      }
    });
    stream.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function withHost(t, handler, run, marketUrl) {
  const root = await mkdtemp(join(tmpdir(), "node-plugin-market-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const originalDataDir = process.env.LOOM_DATA_DIR;
  const originalMarketUrl = process.env.LOOM_PLUGIN_MARKET_URL;
  const server = createServer(handler);
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", (error) => error ? reject(error) : resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  process.env.LOOM_DATA_DIR = join(root, "profile");
  process.env.LOOM_PLUGIN_MARKET_URL = marketUrl ?? `http://127.0.0.1:${address.port}/catalog.json`;
  const token = "d".repeat(64);
  let host; let client;
  try {
    host = await startNodeHostServer({ socketPath: join(root, "host.sock"), dbPath: join(root, "profile", "python-host", "host.sqlite"), authToken: token, protoPath: PROTO_PATH });
    client = clientFor(join(root, "host.sock"));
    return await run({ root, client, token, host, server, address });
  } finally {
    client?.close();
    await host?.stop();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (originalDataDir === undefined) delete process.env.LOOM_DATA_DIR; else process.env.LOOM_DATA_DIR = originalDataDir;
    if (originalMarketUrl === undefined) delete process.env.LOOM_PLUGIN_MARKET_URL; else process.env.LOOM_PLUGIN_MARKET_URL = originalMarketUrl;
  }
}

test("marketplace RPC refreshes, searches, installs by checksum, detects and applies a newer version", async (t) => {
  let activeCatalog;
  const server = (request, response) => {
    if (request.url === "/catalog.json") {
      response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(activeCatalog)); return;
    }
    if (request.url.startsWith("/api/v1/review-summaries?")) {
      response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ summaries: { "market.demo": { total: 1 }, "outside.id": { total: 9 } } })); return;
    }
    if (request.url.startsWith("/api/v1/review-tickers?")) {
      response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ tickers: { "market.demo": { positive: 1 }, "outside.id": { positive: 9 } } })); return;
    }
    if (request.url.startsWith("/api/v1/plugins/market.demo/reviews?")) {
      response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ reviews: [], hasMore: false })); return;
    }
    if (request.url === "/wrong-id.piplug") { response.writeHead(200, { "content-type": "application/octet-stream" }); response.end(wrongIdentityPackage); return; }
    const version = request.url === "/v1.piplug" ? "1.0.0" : request.url === "/v2.piplug" ? "2.0.0" : null;
    if (!version) { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { "content-type": "application/octet-stream" }); response.end(packages[version]);
  };
  await withHost(t, server, async ({ client, token, address }) => {
    const base = `http://127.0.0.1:${address.port}`;
    activeCatalog = {
      providerId: "synthetic", name: "Local Fixture", plugins: [{
        id: "market.demo", name: "Market Demo", i18n: { "zh-CN": { name: "市场演示" } }, categories: ["test"],
        versions: [
          ...Object.entries(packages).map(([version, bytes]) => ({ version, url: `${base}/v${version[0]}.piplug`, shasum: createHash("sha256").update(bytes).digest("hex"), permissions: ["ui.view"] })),
          { version: "1.5.0", url: `${base}/v2.piplug`, shasum: createHash("sha256").update(packages["2.0.0"]).digest("hex"), permissions: ["ui.view"] },
        ],
      }, { id: "untrusted.demo", name: "Untrusted Demo", versions: [{ version: "1.0.0", url: "https://attacker.invalid/plugin.piplug", shasum: createHash("sha256").update(packages["1.0.0"]).digest("hex"), permissions: [] }] }, { id: "catalog-id", name: "Catalog ID", versions: [{ version: "1.0.0", url: `${base}/wrong-id.piplug`, shasum: createHash("sha256").update(wrongIdentityPackage).digest("hex"), permissions: ["ui.view"] }] }],
    };
    const refreshed = await rpc(client, "market.refresh", { force: true }, token);
    assert.equal(refreshed.pluginCount, 3);
    assert.deepEqual(await rpc(client, "plugins.setLocale", { locale: "zh-CN" }, token), { ok: true, locale: "zh-CN" });
    const search = await rpc(client, "market.search", { query: "market demo", category: "test" }, token);
    assert.equal(search.plugins[0].latestVersion, "2.0.0");
    assert.equal(search.plugins[0].installable, true);
    assert.equal(search.plugins[0].name, "市场演示");
    const untrusted = (await rpc(client, "market.search", {}, token)).plugins.find((plugin) => plugin.id === "untrusted.demo");
    assert.equal(untrusted.installable, false);
    await assert.rejects(rpc(client, "market.install", { id: "untrusted.demo", grantedPermissions: [] }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT && /PLUGIN_MARKET_UNTRUSTED_HOST/u.test(error.details));
    const detail = await rpc(client, "market.getDetail", { id: "market.demo" }, token);
    assert.equal(detail.plugin.versions.length, 3);
    assert.deepEqual(await rpc(client, "market.reviewSummaries", { pluginIds: ["market.demo"] }, token), { summaries: { "market.demo": { total: 1 } } });
    assert.deepEqual(await rpc(client, "market.reviewTickers", { pluginIds: ["market.demo"] }, token), { tickers: { "market.demo": { positive: 1 } } });
    assert.equal((await rpc(client, "market.reviews", { pluginId: "market.demo" }, token)).reviewUrl, `${base}/plugins/market.demo#reviews`);
    await assert.rejects(rpc(client, "market.install", { id: "market.demo", version: "1.0.0" }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT && /explicit permission grants are required/u.test(error.details));
    const installed = await rpc(client, "market.install", { id: "market.demo", version: "1.0.0", grantedPermissions: ["ui.view"] }, token);
    assert.equal(installed.result.plugin.version, "1.0.0");
    await assert.rejects(rpc(client, "market.install", { id: "catalog-id", grantedPermissions: ["ui.view"] }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT && /identity does not match/u.test(error.details));
    await assert.rejects(rpc(client, "market.install", { id: "market.demo", version: "1.5.0", grantedPermissions: ["ui.view"] }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT && /identity does not match/u.test(error.details));
    assert.equal((await rpc(client, "plugins.list", {}, token)).plugins[0].version, "1.0.0");
    const updates = await rpc(client, "market.checkUpdates", { refreshRemote: true }, token);
    assert.equal(updates.plugins[0].updateAvailable.version, "2.0.0");
    const applied = await rpc(client, "market.applyUpdates", { onlyAuto: false }, token);
    assert.equal(applied.results[0].upgraded, true);
    assert.equal(applied.plugins[0].version, "2.0.0");
  });
});

test("official marketplace download allowlist works with mocked network responses only", async (t) => {
  const originalFetch = globalThis.fetch;
  const catalog = { plugins: [{ id: "market.demo", name: "Market Demo", trust: "verified", versions: [{ version: "1.0.0", url: "https://github.com/loom/market-demo/releases/download/v1/demo.piplug", shasum: createHash("sha256").update(packages["1.0.0"]).digest("hex"), permissions: ["ui.view"] }] }] };
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === "https://plugins.aiuo.net/catalog.json") return new Response(JSON.stringify(catalog), { status: 200 });
    if (url === "https://github.com/loom/market-demo/releases/download/v1/demo.piplug") return new Response(packages["1.0.0"], { status: 200 });
    throw new Error(`unexpected network target: ${url}`);
  };
  try {
    await withHost(t, (_request, response) => { response.writeHead(404); response.end(); }, async ({ client, token }) => {
      const search = await rpc(client, "market.search", {}, token);
      assert.equal(search.plugins[0].verified, true);
      const installed = await rpc(client, "market.install", { id: "market.demo", grantedPermissions: ["ui.view"] }, token);
      assert.equal(installed.result.plugin.version, "1.0.0");
    }, "https://plugins.aiuo.net/catalog.json");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("marketplace resolves ordered mirrors and sends a stable device id", async (t) => {
  let base = "";
  let resolveBody;
  const bytes = packages["1.0.0"];
  const digest = createHash("sha256").update(bytes).digest("hex");
  const server = (request, response) => {
    if (request.url === "/catalog.json") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ providerId: "official", plugins: [{ id: "market.demo", name: "Market Demo", versions: [{ version: "1.0.0", url: `${base}/fallback.piplug`, shasum: digest, sizeBytes: bytes.length, permissions: ["ui.view"] }] }] }));
      return;
    }
    if (request.url === "/api/v1/download/resolve") {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        resolveBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify({ downloads: [{ url: `${base}/missing.piplug`, sha256: digest, sizeBytes: bytes.length }, { url: `${base}/mirror.piplug`, sha256: digest, sizeBytes: bytes.length }] }));
      });
      return;
    }
    if (request.url === "/missing.piplug") { response.writeHead(503); response.end(); return; }
    if (request.url === "/mirror.piplug") { response.writeHead(200); response.end(bytes); return; }
    response.writeHead(404); response.end();
  };
  await withHost(t, server, async ({ client, token, address }) => {
    base = `http://127.0.0.1:${address.port}`;
    const installed = await rpc(client, "market.install", { id: "market.demo", grantedPermissions: ["ui.view"] }, token);
    assert.equal(installed.result.plugin.version, "1.0.0");
    assert.match(resolveBody.deviceId, /^[a-f0-9]{64}$/u);
    assert.equal(resolveBody.pluginId, "market.demo");
    assert.equal(resolveBody.version, undefined);
    assert.equal((await rpc(client, "market.install", { id: "market.demo", grantedPermissions: ["ui.view"] }, token)).result.plugin.version, "1.0.0");
    assert.equal(resolveBody.deviceId.length, 64);
  });
});

test("marketplace rejects packages that request trusted agent extension execution", async (t) => {
  let base = "";
  const digest = createHash("sha256").update(trustedExtensionPackage).digest("hex");
  const server = (request, response) => {
    if (request.url === "/catalog.json") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ plugins: [{ id: "market.extension", name: "Market Extension", versions: [{ version: "1.0.0", url: `${base}/extension.piplug`, shasum: digest, permissions: ["agent.extension"] }] }] }));
      return;
    }
    if (request.url === "/extension.piplug") {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(trustedExtensionPackage);
      return;
    }
    response.writeHead(404);
    response.end();
  };
  await withHost(t, server, async ({ client, token, address }) => {
    base = `http://127.0.0.1:${address.port}`;
    await assert.rejects(rpc(client, "market.install", { id: "market.extension", grantedPermissions: ["agent.extension"] }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT && /PLUGIN_MARKET_UNTRUSTED_PERMISSION/u.test(error.details));
    assert.deepEqual((await rpc(client, "plugins.list", {}, token)).plugins, []);
  });
});

test("local marketplace catalogs enforce the byte limit before reading the whole file", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "node-plugin-market-local-limit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const oversizedCatalog = join(root, "catalog.json");
  await writeFile(oversizedCatalog, Buffer.alloc(8 * 1024 * 1024 + 1, 0x20));
  await withHost(t, (_request, response) => { response.writeHead(404); response.end(); }, async ({ client, token }) => {
    await assert.rejects(rpc(client, "market.refresh", { force: true }, token), (error) => error.code === grpc.status.INVALID_ARGUMENT && /response exceeds size limit/u.test(error.details));
  }, new URL(`file://${oversizedCatalog}`).href);
});

test("marketplace cancellation aborts the matching install and leaves no plugin", async (t) => {
  let marketBase = "";
  let requestStarted;
  const started = new Promise((resolve) => { requestStarted = resolve; });
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  let packageBytes;
  const server = async (request, response) => {
    if (request.url === "/catalog.json") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ plugins: [{ id: "market.demo", name: "Market Demo", versions: [{ version: "1.0.0", url: `${marketBase}/slow.piplug`, shasum: createHash("sha256").update(packageBytes).digest("hex"), permissions: ["ui.view"] }] }] })); return;
    }
    if (request.url === "/slow.piplug") { requestStarted(); await blocked; if (!response.destroyed) { response.writeHead(200); response.end(packageBytes); } return; }
    response.writeHead(404); response.end();
  };
  packageBytes = packages["1.0.0"];
  await withHost(t, server, async ({ client, token, address }) => {
    marketBase = `http://127.0.0.1:${address.port}`;
    const installing = rpc(client, "market.install", { id: "market.demo", grantedPermissions: ["ui.view"] }, token).then((value) => ({ value }), (error) => ({ error }));
    await started;
    assert.deepEqual(await rpc(client, "market.cancelInstall", { id: "market.demo" }, token), { cancelled: true, id: "market.demo" });
    const outcome = await installing;
    assert.equal(outcome.error?.code, grpc.status.INVALID_ARGUMENT);
    assert.match(outcome.error?.details ?? "", /PLUGIN_MARKET_CANCELLED/u);
    assert.deepEqual((await rpc(client, "plugins.list", {}, token)).plugins, []);
  });
  release();
});

test("marketplace installation publishes ordered progress notifications", async (t) => {
  let base = "";
  const bytes = packages["1.0.0"];
  const digest = createHash("sha256").update(bytes).digest("hex");
  const server = (request, response) => {
    if (request.url === "/catalog.json") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ plugins: [{ id: "market.demo", name: "Market Demo", versions: [{ version: "1.0.0", url: base + "/demo.piplug", shasum: digest, permissions: ["ui.view"] }] }] }));
      return;
    }
    if (request.url === "/demo.piplug") {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(bytes);
      return;
    }
    response.writeHead(404);
    response.end();
  };
  await withHost(t, server, async ({ client, token, address }) => {
    base = "http://127.0.0.1:" + address.port;
    const stream = client.SubscribeNotifications({}, notificationMetadata(token));
    stream.on("error", () => {});
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for notification stream")), 5_000);
      stream.once("metadata", () => { clearTimeout(timer); resolve(); });
      stream.once("error", (error) => { clearTimeout(timer); reject(error); });
    });
    const notifications = collectNotifications(stream, 5);
    await rpc(client, "market.install", { id: "market.demo", grantedPermissions: ["ui.view"] }, token);
    const rows = await notifications;
    assert.deepEqual(rows.map((row) => JSON.parse(row.paramsJson).phase), ["resolve", "download", "verify", "install", "enable"]);
    assert.ok(rows.every((row) => row.method === "plugin.installProgress"));
    stream.cancel();
  });
});
