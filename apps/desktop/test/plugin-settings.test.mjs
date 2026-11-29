import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(
  new URL("../electron/main/plugin-settings.ts", import.meta.url),
  "utf8",
);
const runtime = await readFile(
  new URL("../electron/main/plugin-runtime.ts", import.meta.url),
  "utf8",
);

test("plugin setting checks live in one module the runtime calls", () => {
  assert.match(source, /export function validatePluginSettingValue/);
  assert.match(source, /must be a finite number/);
  assert.match(source, /has an invalid shortcut/);
  assert.match(runtime, /validatePluginSettingValue\(definition, value\)/);
  assert.doesNotMatch(runtime, /function validateSettingValue[\s\S]{0,200}must be a string/);
});
