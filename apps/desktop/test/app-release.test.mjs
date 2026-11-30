import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";
import { APP_MENU_COMMANDS, IPC } from "../../../packages/shared/src/protocol.ts";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("desktop application updates have no menu command, IPC, or MCP entry", async () => {
  assert.ok(!APP_MENU_COMMANDS.includes("checkForUpdates"));
  for (const channel of [...Object.values(IPC.invoke), ...Object.values(IPC.event)]) {
    assert.ok(!channel.startsWith("pi-desktop/updates/"), channel);
  }
  assert.equal(IPC.invoke.appGetVersion, "pi-desktop/app/getVersion");
  const mcpSource = await read("../electron/main/mcp-control.ts");
  assert.doesNotMatch(mcpSource, /spec\("updates/);
});

test("release packaging publishes installers without an application update feed", async () => {
  const [desktop, workflow, script] = await Promise.all([
    read("../package.json").then(JSON.parse),
    read("../../../.github/workflows/release.yml"),
    read("../../../scripts/build-desktop-release.mjs"),
  ]);
  assert.equal(desktop.dependencies?.["electron-updater"], undefined);
  assert.equal(desktop.build.publish, null);
  await assert.rejects(access(new URL("../resources/app-update.yml", import.meta.url)), { code: "ENOENT" });
  assert.doesNotMatch(workflow, /latest[^\s]*\.yml|\.blockmap/);
  assert.deepEqual(desktop.build.mac.target.map(({ target }) => target), ["dmg", "zip"]);
  assert.deepEqual(desktop.build.linux.target.map(({ target }) => target), ["AppImage", "deb", "rpm"]);
  assert.match(workflow, /uses: softprops\/action-gh-release@/);
  assert.match(workflow, /files: dist\/\*/);
  assert.match(script, /"--publish",\s*"never"/);
});
