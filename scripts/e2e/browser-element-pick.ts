import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { app, BrowserWindow } from "electron";
import { BrowserCdp } from "../../apps/desktop/electron/main/browser-cdp";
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

    const picking = cdp.pickElement(wc);
    const installed = () => wc.executeJavaScript("Boolean(window.__loomElementPicker)");
    for (let waited = 0; !(await installed()) && waited < 2_000; waited += 25) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(await installed(), true, "picker installs");

    const box = await wc.executeJavaScript(
      "(() => { const r = document.getElementById('save').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()",
    );
    await cdp.send(wc, "Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y, button: "none" });

    const highlight = await wc.executeJavaScript(`(() => {
      const overlay = window.__loomElementPicker?.box;
      if (!overlay) return null;
      const rect = overlay.getBoundingClientRect();
      return { display: overlay.className, border: overlay.style.borderTopColor, width: Math.round(rect.width), height: Math.round(rect.height), zIndex: overlay.parentNode?.host?.style.zIndex };
    })()`);
    assert(highlight, "overlay is reachable from the page");
    assert.match(highlight.display, /\bon\b/, `highlight becomes visible: ${JSON.stringify(highlight)}`);
    assert.equal(highlight.width, 200, "the box covers the hovered element");
    assert.equal(highlight.height, 60);

    await cdp.send(wc, "Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
    await cdp.send(wc, "Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });

    const picked = await picking;
    assert.deepEqual(picked, { selector: "#save", tag: "button", text: "<button#save> Save" });
    assert.equal(await wc.executeJavaScript("Boolean(window.__loomElementPicker)"), false, "picker clears after the pick");

    const cancelling = cdp.pickElement(wc);
    await cdp.send(wc, "Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    assert.equal(await cancelling, null, "Escape cancels instead of picking");
    assert.equal(await wc.executeJavaScript("Boolean(window.__loomElementPicker)"), false, "cancel removes the picker");

    console.log(JSON.stringify({
      ok: true,
      highlightVisible: highlight.display,
      overlaySize: [highlight.width, highlight.height],
      picked: picked.text,
      escapeCancels: true,
    }));
  } finally {
    if (guest) {
      try { cdp.detach(guest); } catch { /* guest already closing */ }
    }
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
