import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { LocalHostClient } = await import("../electron/main/local-host-client.ts");
const { BrowserHost } = await import("../electron/main/browser-host.ts");
const { LocalHostAgent } = await import("../electron/main/local-host-agent.ts");

test("LocalHostAgent relays admitted local Browser targets and preserves HTTP queries", async () => {
  const sessionId = "browser-relay-session";
  const admission = { turnId: "browser-relay-turn", runtimeGeneration: 1, owner: "electron-main", leaseToken: "fixture" };
  const canonicalTarget = "file:///workspace/canonical/page%20%231.html";
  const navigations = [];
  let deny = false;
  let returnedTarget = canonicalTarget;
  const agent = new LocalHostAgent({
    client: {
      admitBrowserAction: async () => {
        if (deny) throw Object.assign(new Error("denied"), { code: 7 });
        return { admitted: true, action: "navigate", target: returnedTarget, requiredCapability: "browser.open" };
      },
    },
    browserHost: {
      navigate: async (target, id) => {
        navigations.push({ target, sessionId: id });
        return { url: target.url };
      },
    },
  });
  agent.activeTurns.set(sessionId, {
    admission, tasks: new Map(), toolAborts: new Map(), abort: new AbortController(),
    withLease: async (operation) => operation(), fail() {},
  });
  const bridge = agent.createHostLink(
    { sessionId, projectPath: "/workspace" }, { projectRoot: "/workspace" }, admission,
  );
  const execute = (args) => bridge.call("tools.execute", {
    sessionId, turnId: admission.turnId, toolCallId: `relay-${navigations.length}`,
    toolName: "Browser", args: { action: "navigate", ...args },
  });
  try {
    for (const args of [{ path: "page #1.html" }, { url: "file:///workspace/alias.html" }, { url: "FiLe:///workspace/alias.html" }]) {
      assert.equal((await execute(args)).ok, true);
      assert.deepEqual(navigations.at(-1), { target: { url: canonicalTarget }, sessionId });
    }
    const remoteUrl = "https://example.test/page?q=keep#part";
    returnedTarget = "https://example.test/page";
    assert.equal((await execute({ url: remoteUrl })).ok, true);
    assert.equal(navigations.at(-1).target.url, remoteUrl);
    const count = navigations.length;
    deny = true;
    const denied = await execute({ path: "denied.html" });
    assert.equal(denied.ok, false);
    assert.equal(denied.denied, true);
    assert.equal(navigations.length, count);
    deny = false;
    returnedTarget = "relative.html";
    assert.equal((await execute({ path: "page.html" })).ok, false);
    assert.equal(navigations.length, count);
  } finally {
    await agent.dispose();
  }
});

test("LocalHostAgent uses rotated leaseToken for Browser admission after beforeTool wait", async () => {
  const sessionId = "browser-lease-rotate-session";
  const admission = {
    turnId: "browser-lease-rotate-turn",
    runtimeGeneration: 1,
    owner: "electron-main",
    leaseToken: "lease-initial",
  };
  const admittedRequests = [];
  const agent = new LocalHostAgent({
    client: {
      admitBrowserAction: async (req) => {
        admittedRequests.push(req);
        return { admitted: true, action: req.action, target: req.url ?? "", requiredCapability: "browser.read" };
      },
    },
    browserHost: {
      snapshot: async () => ({ tree: "root", url: "https://example.test", title: "Example" }),
    },
    beforeTool: async () => {
      // Simulate scheduleRenewal rotating admission.leaseToken while waiting for approval.
      Object.assign(admission, { leaseToken: "lease-rotated-browser" });
      return undefined;
    },
  });
  agent.activeTurns.set(sessionId, {
    admission,
    tasks: new Map(),
    toolAborts: new Map(),
    abort: new AbortController(),
    withLease: async (operation) => operation(),
    fail() {},
  });
  const bridge = agent.createHostLink(
    { sessionId, projectPath: "/workspace" },
    { projectRoot: "/workspace" },
    admission,
  );
  try {
    const res = await bridge.call("tools.execute", {
      sessionId,
      turnId: admission.turnId,
      toolCallId: "browser-lease-rotate-call",
      toolName: "Browser",
      args: { action: "snapshot" },
    });
    assert.equal(res.ok, true);
    assert.equal(admittedRequests.length, 1);
    assert.equal(admittedRequests[0].leaseToken, "lease-rotated-browser");
  } finally {
    await agent.dispose();
  }
});

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const nodeBin = process.execPath;
const protoPath = join(repoRoot, "packages/host-protocol/proto/agent_host/v1/host.proto");

async function startHost(root) {
  const authToken = randomBytes(32).toString("hex");
  const socketPath = join(root, "host.sock");
  const dbPath = join(root, "host.sqlite");
  const child = spawn(
    nodeBin,
    [join(repoRoot, "apps/node-host/dist/cli.js"), "--socket", socketPath, "--db", dbPath, "--proto", protoPath],
    {
      cwd: repoRoot,
      stdio: ["pipe", "ignore", "pipe"],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "en_US.UTF-8" },
    },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8_000); });
  child.stdin.on("error", (error) => {
    if (error.code !== "EPIPE") stderr += error.message;
  });
  const closed = new Promise((resolveExit) => {
    child.once("error", (error) => resolveExit({ code: null, error }));
    child.once("close", (code) => resolveExit({ code }));
  });
  child.stdin.end(`${authToken}\n`);
  const client = new LocalHostClient({ socketPath, authToken, protoPath });
  const stop = async () => {
    client.close();
    const force = setTimeout(() => child.kill("SIGKILL"), 3_000);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await closed;
    clearTimeout(force);
  };
  for (let i = 0; i < 40; i += 1) {
    try {
      await client.health();
      return { client, stop, root, child, authToken };
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  await stop();
  throw new Error(`Local Host did not start cleanly: ${stderr}`);
}

function createTestBrowserHost(projectRoot, scratchDir) {
  const panes = [];
  const published = [];
  const host = new BrowserHost({
    createPane(onState) {
      let state = null;
      let attached = false;
      const commands = [];
      const wc = {
        id: panes.length + 1,
        isDestroyed: () => pane.disposed,
        getURL: () => state?.url ?? "",
        getTitle: () => state?.title ?? "",
        debugger: Object.assign(new EventEmitter(), {
          isAttached: () => attached,
          attach() { attached = true; },
          detach() { attached = false; },
          async sendCommand(method, input = {}) {
            commands.push({ method, input });
            if (method === "Accessibility.getFullAXTree") {
              return {
                nodes: [
                  { nodeId: "1", role: { value: "document" }, name: { value: state?.title || "Page" }, backendDOMNodeId: 1 },
                  { nodeId: "2", role: { value: "heading" }, name: { value: "Fixture Content" }, backendDOMNodeId: 2 },
                ],
              };
            }
            if (method === "Page.captureScreenshot") {
              return { data: Buffer.from("fake-png-screenshot-data").toString("base64") };
            }
            if (method === "Runtime.evaluate") {
              return { result: { value: "evaluated-result" } };
            }
            return {};
          },
        }),
      };
      const pane = {
        disposed: false,
        visible: false,
        wc,
        commands,
        setWindow() {},
        setBounds() {},
        setVisible(visible) { this.visible = visible; },
        getState: () => state,
        getWebContents: () => pane.disposed ? null : wc,
        captureScreenshot: (run) => run(wc),
        withStableViewport: (run) => run(wc),
        async navigateAndWait(url) {
          if (url.includes("fail-load")) {
            state = { url, title: "Error", isLoading: false, canGoBack: false, canGoForward: false, error: "ERR_CONNECTION_REFUSED" };
            onState(state);
            return null;
          }
          state = { url, title: "Fixture Page", isLoading: false, canGoBack: false, canGoForward: false };
          onState(state);
          return state;
        },
        dispose() { this.disposed = true; this.visible = false; },
      };
      panes.push(pane);
      return pane;
    },
    isPluginLoaded: () => true,
    getFileRoots: async () => [projectRoot, scratchDir],
    getScratchDir: () => scratchDir,
    onState: (state) => published.push(state),
  });
  return { host, panes, published };
}

test("Local Host browser capability, admission, boundary checks, and lifecycle relay", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-browser-test-"));
  const projectRoot = join(root, "project");
  const scratchDir = join(root, "scratch");
  await mkdir(projectRoot, { recursive: true });
  await mkdir(scratchDir, { recursive: true });

  await writeFile(join(projectRoot, "index.html"), "<h1>Local Fixture</h1>", "utf8");
  const outsideFile = join(root, "secret.txt");
  await writeFile(outsideFile, "super-secret-outside", "utf8");

  // Local HTTP fixture server
  const fixtureServer = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<html><head><title>Fixture Page</title></head><body><h1>Fixture Content</h1></body></html>");
  });
  await new Promise((r) => fixtureServer.listen(0, "127.0.0.1", r));
  const fixturePort = fixtureServer.address().port;
  const fixtureUrl = `http://127.0.0.1:${fixturePort}/page`;

  let hostEnv = await startHost(root);
  const { host: browserHost, panes } = createTestBrowserHost(projectRoot, scratchDir);

  t.after(async () => {
    browserHost.dispose();
    fixtureServer.close();
    await hostEnv.stop();
    await rm(root, { recursive: true, force: true });
  });

  const { client } = hostEnv;
  const session = await client.createSession(projectRoot, "Browser Test Session");
  const sessionId = session.id;

  // 1. Deny: Session without capability cannot navigate
  await assert.rejects(
    client.admitBrowserAction({
      sessionId,
      action: "navigate",
      url: fixtureUrl,
    }),
    (err) => err.code === 7 && err.details.includes("capability browser.open not granted"),
    "Should reject navigate without browser.open capability",
  );

  // 2. Deny: Granting network.outbound or workspace.read does NOT confer browser access
  await client.grantCapability(sessionId, projectRoot, "grant-read", "read");
  await client.grantCapability(sessionId, projectRoot, "grant-net", "network.outbound");

  await assert.rejects(
    client.admitBrowserAction({
      sessionId,
      action: "navigate",
      url: fixtureUrl,
    }),
    (err) => err.code === 7 && err.details.includes("capability browser.open not granted"),
    "Network or read grants must not authorize browser actions",
  );

  // 3. Deny: Cloud metadata host rejection
  await client.grantCapability(sessionId, projectRoot, "grant-browser-open", "browser.open");
  await assert.rejects(
    client.admitBrowserAction({
      sessionId,
      action: "navigate",
      url: "http://169.254.169.254/latest/meta-data",
    }),
    (err) => err.code === 7 && err.details.includes("cloud metadata"),
    "Must reject egress to cloud metadata IP",
  );

  // 4. Deny: File outside workspace rejection
  await assert.rejects(
    client.admitBrowserAction({
      sessionId,
      action: "navigate",
      path: outsideFile,
    }),
    (err) => err.code === 7 && err.details.includes("outside project workspace"),
    "Must reject navigation to path outside project workspace",
  );

  await assert.rejects(
    client.admitBrowserAction({
      sessionId,
      action: "navigate",
      url: `file://${outsideFile}`,
    }),
    (err) => err.code === 7 && err.details.includes("outside project workspace"),
    "Must reject navigation to file:// URL outside project workspace",
  );

  // 5. Allow: Admitting navigation to local HTTP fixture and workspace file
  const navAdmission = await client.admitBrowserAction({
    sessionId,
    action: "navigate",
    url: fixtureUrl,
  });
  assert.equal(navAdmission.admitted, true);
  assert.equal(navAdmission.action, "navigate");
  assert.equal(navAdmission.requiredCapability, "browser.open");

  // Relay admitted navigate operation to BrowserHost
  const navState = await browserHost.navigate({ url: fixtureUrl }, sessionId);
  assert.equal(navState.url, fixtureUrl);
  assert.equal(navState.title, "Fixture Page");

  // Also navigate to workspace-local HTML file
  const localAdmission = await client.admitBrowserAction({
    sessionId,
    action: "navigate",
    path: "index.html",
  });
  assert.equal(localAdmission.admitted, true);
  assert.equal(localAdmission.target, pathToFileURL(await realpath(join(projectRoot, "index.html"))).href);

  // 6. Deny: Inspect without browser.inspect capability
  await assert.rejects(
    client.admitBrowserAction({
      sessionId,
      action: "snapshot",
    }),
    (err) => err.code === 7 && err.details.includes("capability browser.inspect not granted"),
    "Snapshot requires browser.inspect capability",
  );

  // 7. Allow: Grant browser.inspect and inspect the page
  await client.grantCapability(sessionId, projectRoot, "grant-browser-inspect", "browser.inspect");

  const snapAdmission = await client.admitBrowserAction({
    sessionId,
    action: "snapshot",
  });
  assert.equal(snapAdmission.admitted, true);
  assert.equal(snapAdmission.action, "snapshot");

  // Relay admitted snapshot to BrowserHost
  const snapshotResult = await browserHost.snapshot(sessionId);
  assert.ok(snapshotResult.tree.includes("Fixture Page") || snapshotResult.tree.includes("Fixture Content"));
  assert.ok(typeof snapshotResult.tree === "string");

  // Relay admitted screenshot to BrowserHost
  const shotAdmission = await client.admitBrowserAction({
    sessionId,
    action: "screenshot",
  });
  assert.equal(shotAdmission.admitted, true);
  const shotResult = await browserHost.screenshot({ fullPage: true }, sessionId);
  assert.equal(shotResult.mimeType, "image/jpeg");
  assert.ok(shotResult.data.length > 0);

  // Store screenshot artifact in Local Host
  const artifact = await client.recordArtifact(sessionId, "call-shot", Buffer.from(shotResult.data, "base64"), "image/jpeg");
  assert.ok(artifact.id.startsWith("artifact_"));
  assert.equal(artifact.sessionId, sessionId);

  // 8. Navigation failure handling
  const failAdmission = await client.admitBrowserAction({
    sessionId,
    action: "navigate",
    url: `http://127.0.0.1:${fixturePort}/fail-load`,
  });
  assert.equal(failAdmission.admitted, true);
  const failState = await browserHost.navigate({ url: `http://127.0.0.1:${fixturePort}/fail-load` }, sessionId);
  assert.equal(failState, null, "Failed navigation resolves to null without crashing host");

  // 9. Cancellation
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    client.admitBrowserAction({
      sessionId,
      action: "navigate",
      url: fixtureUrl,
    }, controller.signal),
    (err) => err.code === 1 || err.message.includes("cancelled"),
    "Aborted signal triggers cancellation",
  );

  // 10. Audit verification via snapshot
  const snapshot = await client.getSnapshot(sessionId, 0);
  const browserEvents = snapshot.events.filter((e) => e.type.startsWith("audit.browser."));
  assert.ok(browserEvents.some((e) => e.type === "audit.browser.denied"), "Audit contains denied events");
  assert.ok(browserEvents.some((e) => e.type === "audit.browser.action"), "Audit contains allowed action events");

  // 11. Project switch & window-close cleanup
  const session2 = await client.createSession(projectRoot, "Second Session");
  await client.grantCapability(session2.id, projectRoot, "grant-b2", "browser.open");
  await browserHost.navigate({ url: fixtureUrl }, session2.id);

  assert.equal(panes.length >= 2, true);
  browserHost.closeSession(sessionId);
  assert.equal(panes[0].disposed, true, "First session pane disposed on session switch/close");
  assert.equal(panes[1].disposed, false, "Second session pane preserved");

  browserHost.setWindow(null);
  assert.equal(panes[1].disposed, true, "All panes disposed on window close");
});
