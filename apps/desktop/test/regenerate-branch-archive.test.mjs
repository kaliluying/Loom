import { readMainModuleSync } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { readHostSourceSync } from "./helpers/host-source.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

const agentEndBlock = () => {
  const main = readMainModuleSync("runtime/event-persistence.ts");
  const start = main.indexOf('if (event.type === "agent_end")');
  assert.ok(start > 0, "agent_end branch exists");
  const end = main.indexOf('if (event.type === "message_end"', start);
  assert.ok(end > start, "agent_end branch is bounded by the next event branch");
  return main.slice(start, end);
};

test("turn completion archives the regenerate branch in one host call", () => {
  const block = agentEndBlock();

  // The archive must not read the transcript, decide, and write it back: the
  // final assistant message can land in between (ADR 0060).
  assert.doesNotMatch(block, /"session\.replaceMessages"/);
  assert.doesNotMatch(block, /"session\.get"/);
  assert.doesNotMatch(block, /"session\.saveRevision"/);
  assert.doesNotMatch(block, /"session\.listRevisions"/);
  assert.match(block, /"session\.saveActiveRevision"/);
});

test("the outbox is drained before a branch is archived", () => {
  const block = agentEndBlock();

  assert.match(block, /persistenceOutbox\.size\(\) > 0/);
  assert.match(block, /await persistenceOutbox\.flush\(\(\) => runtimeState\.host\)/);
  // An archive that misses the final message is wrong forever once the pager
  // restores it, so a still-pending outbox skips the archive instead.
  assert.match(block, /skipped regenerate branch archive/);
});

test("the Host records the active root branch revision", () => {
  const host = readHostSourceSync();

  assert.match(host, /"session\.saveActiveRevision"/);
  assert.match(host, /root = next\(\(m\.get\("id"\) for m in current if m\.get\("role"\) == "user"\)/);
  assert.match(host, /messages_json, message_count, created_at/);
});

test("a transcript rewrite keeps each message's owning turn", () => {
  const host = readHostSourceSync();

  assert.match(host, /def _rewrite_session_messages\(/);
  assert.match(host, /previous_turns = \{/);
  assert.match(host, /previous_turns\.get\(message\["id"\], turn_id\)/);
});
