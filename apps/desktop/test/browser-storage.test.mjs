import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const [storage, ...callers] = await Promise.all([
  read("../src/lib/browser-storage.ts"),
  read("../src/lib/sidebar-preferences.ts"),
  read("../src/lib/plan-approval-preferences.ts"),
  read("../src/lib/composer-input-history.ts"),
  read("../src/lib/plugin-launcher-history.ts"),
]);

test("renderer localStorage access has one guarded reader", () => {
  assert.match(storage, /export function browserStorage\(\): Storage \| null/);
  assert.match(storage, /catch \{\s*return null/);
  for (const source of callers) {
    assert.match(source, /browserStorage\(\)/);
    assert.doesNotMatch(source, /"localStorage" in globalThis/);
  }
});
