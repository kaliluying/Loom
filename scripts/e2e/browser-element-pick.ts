import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { app, BrowserWindow } from "electron";
import { BrowserCdp, ELEMENT_PICK_PREFIX } from "../../apps/desktop/electron/main/browser-cdp";
import { BrowserPane } from "../../apps/desktop/electron/main/browser-view";

const artifactDir = process.env.BROWSER_ELEMENT_PICK_ARTIFACT_DIR;
if (!artifactDir) throw new Error("BROWSER_ELEMENT_PICK_ARTIFACT_DIR is required");
app.setPath("userData", join(artifactDir, "profile"));

async function run(): Promise<void> {
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(`<!doctype html><title>Pick fixture</title>
      <style>body{margin:0;font:16px system-ui}button{position:absolute;left:80px;top:120px;width:200px;height:60px}</style>
      <button id="save" aria-label="Save the draft">Save</button>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/`;

  const window = new BrowserWindow({ width: 800, height: 600, show: false });
  const pane = new BrowserPane(() => {});
  const cdp = new BrowserCdp();
  let guest: Electron.WebContents | undefined;

  try {
    pane.setWindow(window);
    pane.setBounds({ x: 0, y: 0, width: 700, height: 500 });
    pane.setVisible(true);
    await pane.navigateAndWait(url, artifactDir, 5_000);
    const wc = pane.getWebContents();
    assert(wc, "guest exists");
    guest = wc;

    const messages: string[] = [];
    wc.debugger.on("message", (_event, method, params) => {
      if (method !== "Runtime.consoleAPICalled") return;
      const first = (params as { args?: Array<{ value?: unknown }> }).args?.[0];
      if (typeof first?.value === "string") messages.push(first.value);
    });

    await cdp.setElementPicker(wc, true);
    assert.equal(await wc.executeJavaScript("Boolean(window.__loomElementPicker)"), true, "picker installs");

    const box = await wc.executeJavaScript(
      "(() => { const r = document.getElementById('save').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()",
    );
    await cdp.send(wc, "Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y, button: "none" });

    const highlight = await wc.executeJavaScript(`(() => {
      const overlay = window.__loomElementPicker?.overlay;
      if (!overlay) return null;
      const rect = overlay.getBoundingClientRect();
      return { display: overlay.style.display, border: overlay.style.borderTopColor, width: Math.round(rect.width), height: Math.round(rect.height), zIndex: overlay.style.zIndex };
    })()`);
    assert(highlight, "overlay is reachable from the page");
    assert.equal(highlight.display, "block", `highlight becomes visible: ${JSON.stringify(highlight)}`);
    assert.equal(highlight.height, 64);

    await cdp.send(wc, "Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
    await cdp.send(wc, "Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });

    const picked = messages.filter((line) => line.startsWith(ELEMENT_PICK_PREFIX));
    for (let waited = 0; picked.length === 0 && waited < 3_000; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      picked.splice(0, picked.length, ...messages.filter((line) => line.startsWith(ELEMENT_PICK_PREFIX)));
    }
    assert.equal(picked.length, 1, `one pick line: ${JSON.stringify(messages)}`);
    assert.match(picked[0], /^loom:element-pick:<button#save> Save$/);
    assert.equal(await wc.executeJavaScript("Boolean(window.__loomElementPicker)"), false, "picker clears after the pick");

    console.log(JSON.stringify({
      ok: true,
      highlightVisible: highlight.display,
      overlaySize: [highlight.width, highlight.height],
      picked: picked[0],
    }));
  } finally {
    if (guest) cdp.detach(guest);
    pane.dispose();
    server.close();
    if (!window.isDestroyed()) window.destroy();
  }
}

app.whenReady().then(async () => {
  try {
    await run();
    app.exit(0);
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: (error as Error).message }));
    app.exit(1);
  }
});
