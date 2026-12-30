import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const desktopPackageJson = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);
const nodeHostPackageJson = JSON.parse(
  await readFile(new URL("../../node-host/package.json", import.meta.url), "utf8"),
);
const viteConfigSource = await readFile(
  new URL("../electron.vite.config.ts", import.meta.url),
  "utf8",
);
const nodeHostProcessSource = await readFile(
  new URL("../electron/main/node-host-process.ts", import.meta.url),
  "utf8",
);

test("desktop and node-host declare @vscode/ripgrep as a production dependency", () => {
  assert.ok(
    desktopPackageJson.dependencies?.["@vscode/ripgrep"],
    "apps/desktop must declare @vscode/ripgrep in dependencies so electron-builder ships it",
  );
  assert.ok(
    nodeHostPackageJson.dependencies?.["@vscode/ripgrep"],
    "apps/node-host must declare @vscode/ripgrep in dependencies",
  );
});

test("electron-builder unpacks @vscode/ripgrep binaries outside app.asar", () => {
  const asarUnpack = desktopPackageJson.build?.asarUnpack;
  assert.ok(Array.isArray(asarUnpack), "build.asarUnpack must be an array");
  assert.ok(
    asarUnpack.includes("**/node_modules/@vscode/ripgrep/bin/**"),
    "build.asarUnpack must include legacy @vscode/ripgrep/bin/** layout",
  );
  assert.ok(
    asarUnpack.includes("**/node_modules/@vscode/ripgrep-*/bin/**"),
    "build.asarUnpack must include platform optionalDependency @vscode/ripgrep-*/bin/** layout",
  );
});

test("electron-vite externalizes @vscode/ripgrep from the main bundle", () => {
  assert.match(viteConfigSource, /"@vscode\/ripgrep"/);
});

test("NodeHostProcess forwards LOOM_RG_PATH in its minimal child env", () => {
  assert.match(nodeHostProcessSource, /"LOOM_RG_PATH"/);
  assert.match(nodeHostProcessSource, /resolveRipgrepBinary/);
});
