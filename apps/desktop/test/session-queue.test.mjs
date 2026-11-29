import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const [queue, asks, permissions, prompts] = await Promise.all([
  read("../src/lib/session-queue.ts"),
  read("../src/lib/pending-asks.ts"),
  read("../src/lib/pending-permissions.ts"),
  read("../src/lib/queued-prompts.ts"),
]);

test("session queues share one empty-key removal", () => {
  assert.match(queue, /export function replaceSessionQueue/);
  for (const source of [asks, permissions, prompts]) {
    assert.match(source, /replaceSessionQueue\(/);
    assert.doesNotMatch(source, /if \(queue\.length === 0\) delete next/);
  }
});
