import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { app, BrowserWindow, WebContentsView } from "electron";
import { BrowserHost } from "../../apps/desktop/electron/main/browser-host";
import { BrowserPane } from "../../apps/desktop/electron/main/browser-view";

const output = process.env.BROWSER_ELEMENT_PICK_ARTIFACT_DIR;
if (!output) throw new Error("BROWSER_ELEMENT_PICK_ARTIFACT_DIR is required");
mkdirSync(output, { recursive: true });
app.setPath("userData", join(output, "profile"));

/** The plugin view resolves a pick through the workspace chrome, not a bare pane. */
async function run(): Promise<void> {
  const server = createServer((request, response) => {
    const delay = request.url === "/slow" ? 1_200 : 0;
    setTimeout(() => {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(`<!doctype html><meta charset="utf-8"><title>Pick fixture</title>
      <style>body{margin:0;font:16px sans-serif}button{position:fixed;left:80px;top:120px;width:200px;height:60px}</style>
      <a id="repo" href="/repo">Repository</a>
      <button id="save" aria-label="Save the draft">Save</button>`);
    }, delay);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/`;
  const window = new BrowserWindow({ width: 900, height: 700, show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  const panes: BrowserPane[] = [];
  let failRoots = false;
  const picked: string[] = [];
  const states: { picking?: boolean }[] = [];
  const host = new BrowserHost({
    createPane: (onState, onOpenUrl) => { const pane = new BrowserPane(onState, onOpenUrl); panes.push(pane); return pane; },
    isPluginLoaded: () => true,
    getFileRoots: async () => { if (failRoots) throw new Error("workspace unavailable"); return []; },
    getScratchDir: () => output,
    onState: (state) => states.push({ picking: state.picking }),
    onRevealView: () => {},
    onElementPicked: (event) => picked.push(event.text),
  });

  try {
    await window.loadURL("data:text/html,<h1>Workspace chrome</h1>");
    host.setWindow(window);
    host.setChromeSurface({ pluginId: "pi.browser", viewId: "browser", visible: true,
      bounds: { x: 400, y: 40, width: 480, height: 620 } });
    host.setGuestHole("pi.browser", { x: 0, y: 0, width: 480, height: 620 });

    // The renderer mounts the tab first, then the plugin view navigates in it.
    host.setChromeSession("session-1", "main", url);
    const state = await host.navigate({ url }, "session-1", "main");
    assert.equal(state?.url, url, "the plugin view page loads");

    await host.setElementPicker(true, "session-1", "main");
    const wc = panes.at(-1)?.getWebContents();
    assert(wc, "the guest exists");
    const installed = () => wc.executeJavaScript("Boolean(window.__loomElementPicker)");
    for (let waited = 0; !(await installed()) && waited < 2_000; waited += 25) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(await installed(), true, "the picker installs through the host");
    assert.equal(states.at(-1)?.picking, true, "arming is published to the view");

    await wc.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: 180, y: 150, button: "none" });
    const highlight = await wc.executeJavaScript("(() => { const s = window.__loomElementPicker; return { shown: s.box.className, width: s.box.getBoundingClientRect().width }; })()");
    assert.match(highlight.shown, /\bon\b/, "the highlight tracks the hovered element");
    assert.equal(highlight.width, 200);

    await wc.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mousePressed", x: 180, y: 150, button: "left", clickCount: 1 });
    await wc.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseReleased", x: 180, y: 150, button: "left", clickCount: 1 });
    for (let waited = 0; picked.length === 0 && waited < 2_000; waited += 25) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.deepEqual(picked, ["<button#save> Save"], "the pick reaches the composer callback");
    assert.equal(states.at(-1)?.picking, false, "the pick clears the button in the view");

    // A failed navigation leaves the previous document visible, so the plugin
    // view still offers the picker on a page the host no longer calls `started`.
    failRoots = true;
    assert.equal(await host.navigate({ url: `${url}broken` }, "session-1", "main"), null, "the failed navigation is reported");
    await host.setElementPicker(true, "session-1", "main");
    await host.setElementPicker(false, "session-1", "main");
    assert.deepEqual(picked, ["<button#save> Save"], "arming after a failed navigation picks nothing");

    const visible = window.contentView.children.some((view) => view instanceof WebContentsView && view.getVisible());
    console.log(JSON.stringify({ ok: true, guestMounted: visible, picked }));
  } finally {
    for (const pane of panes) pane.dispose();
    if (!window.isDestroyed()) window.destroy();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

app.whenReady().then(run).then(
  () => app.exit(0),
  (error: unknown) => { console.error(error); app.exit(1); },
);
