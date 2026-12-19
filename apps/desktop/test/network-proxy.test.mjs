import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const electronProxy = await readFile(
  new URL("../electron/main/network-proxy.ts", import.meta.url),
  "utf8",
);
const sidecarSource = await readFile(
  new URL("../../../packages/agent-runtime/src/sidecar.ts", import.meta.url),
  "utf8",
);
const nodeProxy = await readFile(
  new URL("../../../packages/agent-runtime/src/node-proxy.ts", import.meta.url),
  "utf8",
);
const nodePluginMarket = await readFile(
  new URL("../../node-host/src/plugin-market.ts", import.meta.url),
  "utf8",
);
test("Electron main applies Chromium proxy and net.fetch", () => {
  assert.match(electronProxy, /ses\.setProxy\(config\)/);
  assert.match(electronProxy, /net\.fetch\.bind\(net\)/);
  assert.match(electronProxy, /session-created/);
  assert.match(electronProxy, /loom\/network\/testProxy|PROXY_TEST_URL/);
  assert.match(electronProxy, /LOOM_PROXY_JSON/);
  assert.match(electronProxy, /startAuthenticatedProxyRelay/);
  assert.match(electronProxy, /proxyHasCredentials/);
});

test("sidecar reconfigures undici without a restart", () => {
  assert.match(sidecarSource, /applyNodeNetworkProxy/);
  assert.match(sidecarSource, /sidecar\.configure/);
  assert.match(nodeProxy, /ProxyAgent/);
  assert.match(nodeProxy, /socks5Connect/);
  assert.match(nodeProxy, /setGlobalDispatcher/);
});

test("Node marketplace downloads use the standard proxy-aware fetch boundary", () => {
  assert.match(nodePluginMarket, /fetch\(url, \{ redirect: "manual"/);
  assert.match(nodePluginMarket, /response\.headers\.get\("location"\)/);
});
