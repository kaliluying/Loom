import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { isTrustedRendererUrl, liveOwnerFromInvoke, liveOwnerFrame } from "@pi-desktop/voice/live";

test("built Live Voice trusts only the main window's actual packaged renderer entry", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-live-owner-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = { htmlPath: join(root, "out/renderer/index.html"), devUrl: "http://127.0.0.1:5173/" };
  const url = pathToFileURL(target.htmlPath).href;
  assert.equal(isTrustedRendererUrl(url, target), true);
  assert.equal(isTrustedRendererUrl(target.devUrl, target), true);
  assert.equal(isTrustedRendererUrl(`${target.devUrl}other`, target), false);
  assert.equal(isTrustedRendererUrl(`${target.devUrl}?other=1`, target), false);
  assert.equal(isTrustedRendererUrl(`${target.devUrl}#other`, target), false);
  const configuredTarget = { ...target, devUrl: `${target.devUrl}?surface=voice#ready` };
  assert.equal(isTrustedRendererUrl(configuredTarget.devUrl, configuredTarget), true);
  assert.equal(isTrustedRendererUrl(target.devUrl, configuredTarget), false);
  assert.equal(isTrustedRendererUrl(target.devUrl, { htmlPath: target.htmlPath }), false);
  for (const other of [
    pathToFileURL(join(root, "renderer/index.html")).href,
    pathToFileURL(join(root, "out/renderer/other.html")).href,
    `${url}?debug=1`, `${url}#untrusted`, "https://example.test/index.html",
  ]) assert.equal(isTrustedRendererUrl(other, target), false, other);

  const frame = { url, processId: 5, routingId: 6 };
  const contents = { id: 4, mainFrame: frame, getURL: () => url, isDestroyed: () => false };
  const window = { webContents: contents, isDestroyed: () => false };
  const event = { sender: contents, senderFrame: frame };
  const owner = liveOwnerFromInvoke(event, window, target);
  assert.equal(liveOwnerFrame(window, owner, target), frame);
  assert.throws(() => liveOwnerFromInvoke({ ...event, senderFrame: { ...frame } }, window, target), { errorCode: "LIVE_INVALID_OWNER" });
  assert.throws(() => liveOwnerFromInvoke({ ...event, sender: { ...contents } }, window, target), { errorCode: "LIVE_INVALID_OWNER" });
  assert.throws(() => liveOwnerFromInvoke(event, null, target), { errorCode: "LIVE_INVALID_OWNER" });
  assert.equal(liveOwnerFrame(window, { ...owner, frameRoutingId: 99 }, target), null);
  contents.mainFrame = { ...frame, url: pathToFileURL(join(root, "out/renderer/other.html")).href };
  assert.equal(liveOwnerFrame(window, owner, target), null);
});
