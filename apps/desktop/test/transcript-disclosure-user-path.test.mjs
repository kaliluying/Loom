import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const fixture = `
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs } from "@loom/i18n";
import { MessageRow } from "../../apps/desktop/src/features/chat/transcript/MessageRow";
import { TranscriptImageLightboxProvider } from "../../apps/desktop/src/features/chat/transcript/TranscriptImageLightbox";
import { Markdown } from "../../apps/desktop/src/components/Markdown";

await i18n.use(initReactI18next).init({ lng: "en", resources: { en: { translation: catalogs.en } } });
const image = "https://fixture.invalid/image.png";
const rootNode = createRoot(document.getElementById("root"));
flushSync(() => rootNode.render(<TranscriptImageLightboxProvider>
  <MessageRow message={{ id: "prompt", content: "Inspect the visible transcript. ".repeat(30), role: "user", status: "complete", createdAt: "2026-12-10T00:00:00Z" }} isRunning={false} />
  <Markdown source={"![Fixture image](" + image + ")"} />
</TranscriptImageLightboxProvider>));

const check = (value, message) => { if (!value) throw new Error(message); };
window.disclosureProbe = () => {
  const toggle = document.querySelector(".message-prompt-fold-toggle");
  check(toggle?.textContent === "Show more" && toggle.getAttribute("aria-expanded") === "false", "long prompt did not start folded");
  flushSync(() => toggle.click());
  check(toggle.textContent === "Show less" && !document.querySelector("[data-prompt-folded]"), "prompt did not expand");
  flushSync(() => toggle.click());
  check(document.querySelector('[data-prompt-folded="true"]'), "prompt did not fold again");

  const imageChip = document.querySelector(".chat-image-chip");
  check(imageChip, "remote image placeholder is missing");
  flushSync(() => imageChip.click());
  const opener = document.querySelector('img[role="button"][aria-label="Fixture image"]');
  check(opener?.tabIndex === 0, "image is not a keyboard target");
  opener.focus();
  flushSync(() => opener.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  const dialog = document.querySelector("dialog[open]");
  check(dialog?.getAttribute("aria-label") === "Fixture image", "keyboard activation did not open the preview");
  flushSync(() => dialog.dispatchEvent(new Event("cancel", { cancelable: true })));
  check(!document.querySelector("dialog[open]") && document.activeElement === opener, "closing the dialog did not return focus to the image");
  return "transcript disclosures passed";
};
`;

test("long prompts toggle and Markdown previews return keyboard focus", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "loom-transcript-ui-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(dir, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@loom/i18n": join(root, "packages/i18n/src"),
        "@loom/shared": join(root, "packages/shared/src"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
      loader: { ".woff2": "dataurl", ".woff": "dataurl", ".ttf": "dataurl" },
    });
    await writeFile(join(dir, "index.html"), '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; img-src https: data:; style-src \'self\' \'unsafe-inline\'; font-src data:"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(dir, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  win.webContents.on("console-message", (event) => { if (event.level === "error") console.error(event.message); });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    console.log(await win.webContents.executeJavaScript("try { window.disclosureProbe() } catch (error) { String(error.stack) }"));
    app.exit(0);
  } catch (error) { console.error(error.stack); app.exit(1); }
});`);
    const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
    const { stdout } = await promisify(execFile)(resolveElectronBinary(root).electronBinary, [join(dir, "main.cjs")], { env, timeout: 30_000 });
    assert.match(stdout, /transcript disclosures passed/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
