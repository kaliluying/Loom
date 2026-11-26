import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { seedRunningSessionApi } from "./helpers/session-running-fixture.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "pi-running-bootstrap-"));
const entry = join(temp, "store.cjs");
await build({
  stdin: {
    contents: `
      export { useAppStore } from "./src/stores/app-store";
      export { api } from "./src/lib/api";
      export { sidebarSessionStatus } from "./src/lib/sidebar-session-status";
      export { PROTOCOL_VERSION } from "@pi-desktop/shared";
    `,
    resolveDir: join(root, "apps/desktop"),
    loader: "ts",
  },
  outfile: entry,
  bundle: true,
  platform: "node",
  format: "cjs",
  jsx: "automatic",
  define: { "import.meta.env.DEV": "false" },
});
after(() => rm(temp, { recursive: true, force: true }));

const require = createRequire(import.meta.url);
function harness(runningSessionIds = ["running"]) {
  delete require.cache[require.resolve(entry)];
  const { useAppStore, api, sidebarSessionStatus, PROTOCOL_VERSION } = require(entry);
  const snapshot = seedRunningSessionApi(api, PROTOCOL_VERSION, runningSessionIds);
  return { useAppStore, api, snapshot, sidebarSessionStatus };
}

// #1912: a new renderer missed agent_start while the host kept the turn alive.
test("reopening restores running badges and the selected session before another agent event", async () => {
  const h = harness();
  await h.useAppStore.getState().bootstrap();
  const state = h.useAppStore.getState();
  assert.equal(state.healthOk, true, state.error);
  assert.equal(state.runningSessions.running, true);
  assert.notEqual(state.runningSessions.idle, true);
  assert.equal(h.sidebarSessionStatus({
    running: state.runningSessions.running, selected: false, outcome: state.sessionOutcomes.running,
  }), "running");
  await state.selectSession("running");
  assert.equal(h.useAppStore.getState().isRunning, true);
});

const historyUser = { id: "user", role: "user", content: "Question", status: "complete", createdAt: "2026-10-27T00:00:00Z" };
const historyAnswer = { id: "long-answer", role: "assistant", content: "answer ".repeat(10_000), status: "streaming", createdAt: "2026-10-27T00:00:01Z" };

function historyPage(h, id, messages, liveMessages) {
  return {
    session: { ...h.snapshot.sessions.find((row) => row.id === id), messages, messageStart: 0,
      messageEnd: messages.length, messageCount: messages.length },
    ...(liveMessages ? { liveMessages, liveMessagePosition: { turnId: "turn", sequence: 1 } } : {}),
  };
}

test("selecting a running session hydrates the separate live tail and keeps newer streamed deltas", async () => {
  const h = harness();
  await h.useAppStore.getState().bootstrap();
  const live = { ...historyAnswer, content: "before attachment" };
  h.api.getSession = async (id) => historyPage(h, id, [historyUser], [live]);
  await h.useAppStore.getState().selectSession("running");
  assert.deepEqual(h.useAppStore.getState().messages, [historyUser, live]);

  const held = Promise.withResolvers();
  h.api.getSession = () => held.promise;
  const reselect = h.useAppStore.getState().selectSession("running");
  h.useAppStore.getState().handleAgentEvent({
    sessionId: "running", turnId: "turn", ts: 2, liveMessageSequence: 2,
    event: { type: "message_update", stream: "delta", message: { ...live, content: "" }, deltaText: " + new delta" },
  });
  // A following event flushes the batched update deterministically.
  h.useAppStore.getState().handleAgentEvent({
    sessionId: "running", turnId: "turn", ts: 3, liveMessageSequence: 3,
    event: { type: "message_start", message: { ...live, id: "next", content: "" } },
  });
  held.resolve(historyPage(h, "running", [historyUser], [live]));
  await reselect;
  assert.equal(h.useAppStore.getState().messages.find((row) => row.id === live.id).content, "before attachment + new delta");
});

for (const nextUpdate of ["delta", "reset", "replacement", "terminal"]) {
  test(`first attachment restores missed text and reconciles a newer ${nextUpdate}`, async () => {
    const h = harness();
    await h.useAppStore.getState().bootstrap();
    const held = Promise.withResolvers();
    h.api.getSession = () => held.promise;
    const select = h.useAppStore.getState().selectSession("running");
    const emit = (liveMessageSequence, event) => h.useAppStore.getState().handleAgentEvent({
      sessionId: "running", turnId: "turn", ts: liveMessageSequence, liveMessageSequence, event,
    });
    const seed = { ...historyAnswer, content: "" };
    emit(2, { type: "message_update", stream: "delta", message: seed, deltaText: "B" });
    if (nextUpdate === "delta" || nextUpdate === "reset") {
      emit(3, { type: "message_update", stream: "delta", message: seed, deltaText: "C",
        ...(nextUpdate === "reset" ? { resetText: true } : {}) });
    } else if (nextUpdate === "replacement") {
      emit(3, { type: "message_update", message: { ...seed, content: "Correction" } });
    } else {
      emit(3, { type: "message_end", message: { ...seed, id: "final", content: "Final", status: "complete" },
        replacesMessageId: seed.id });
      emit(4, { type: "agent_end", messageIds: ["final"] });
    }
    held.resolve({ ...historyPage(h, "running", [historyUser], [{ ...seed, content: "AB" }]),
      liveMessagePosition: { turnId: "turn", sequence: 2 } });
    await select;
    emit(2, { type: "message_update", stream: "delta", message: seed, deltaText: "B" });
    emit(5, { type: "turn_end" });
    const expected = { delta: "ABC", reset: "C", replacement: "Correction", terminal: "Final" }[nextUpdate];
    assert.deepEqual(h.useAppStore.getState().messages.map((row) => row.content), [historyUser.content, expected]);
  });
}

test("reselecting with capped history keeps the complete reply but applies durable corrections", async () => {
  const h = harness();
  await h.useAppStore.getState().bootstrap();
  const completed = { ...historyAnswer, status: "complete" };
  const marker = "… [truncated]";
  let durable = { ...completed, content: completed.content.slice(0, 64 * 1024 - marker.length) + marker, modelId: "confirmed-model" };
  h.api.getSession = async (id) => id === "running" ? historyPage(h, id, [historyUser, durable]) : historyPage(h, id, []);
  const state = h.useAppStore.getState();
  await state.selectSession("running");
  state.handleAgentEvent({ sessionId: "running", ts: 1, event: { type: "message_end", message: completed } });
  state.handleAgentEvent({ sessionId: "running", ts: 2, event: { type: "agent_end" } });
  for (let i = 0; i < 2; i++) {
    await state.selectSession("idle");
    await state.selectSession("running");
    const row = h.useAppStore.getState().messages.find((message) => message.id === completed.id);
    assert.ok(row.content === completed.content, `reply length was ${row.content.length}`);
    assert.equal(row.modelId, "confirmed-model");
  }
  durable = { ...durable, status: "error", content: "Corrected by the Host" };
  await state.selectSession("idle");
  await state.selectSession("running");
  assert.deepEqual(h.useAppStore.getState().messages.find((message) => message.id === completed.id), durable);
});

test("a completion arriving during bootstrap wins over the earlier running snapshot", async () => {
  const h = harness();
  let release;
  h.api.listSessions = () => new Promise((resolve) => { release = resolve; });
  const pending = h.useAppStore.getState().bootstrap();
  const first = release;
  h.api.listSessions = async () => h.snapshot;
  h.useAppStore.getState().handleAgentEvent({
    sessionId: "running", ts: 1, event: { type: "agent_end" },
  });
  first(h.snapshot);
  await pending;
  assert.equal(h.useAppStore.getState().runningSessions.running, false);
});

test("a new live run is retained when the bootstrap snapshot did not contain it", async () => {
  const h = harness([]);
  let release;
  h.api.listSessions = () => new Promise((resolve) => { release = resolve; });
  const pending = h.useAppStore.getState().bootstrap();
  h.useAppStore.getState().handleAgentEvent({
    sessionId: "running", ts: 1, event: { type: "agent_start" },
  });
  release(h.snapshot);
  await pending;
  assert.equal(h.useAppStore.getState().runningSessions.running, true);
});

test("a session list without a running snapshot remains compatible", async () => {
  const h = harness(null);
  h.useAppStore.setState({ runningSessions: {} });
  await h.useAppStore.getState().bootstrap();
  assert.equal(h.useAppStore.getState().healthOk, true);
  assert.deepEqual(h.useAppStore.getState().runningSessions, {});
});
