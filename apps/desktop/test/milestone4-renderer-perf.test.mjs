import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  normalizeLatexMathDelimiters,
  remarkLatexBracketDisplay,
} = await import("../src/lib/latex-math.ts");
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { createEventsSlice } = await import("../src/stores/slices/events-slice.ts");
const { getSessionMessageSnapshot } = await import("../src/lib/session-transcript-updates.ts");
const { SCROLLING_ATTRIBUTE, installScrollbarReveal } = await import("../src/lib/scrollbar-reveal.ts");

const message = (id, overrides = {}) => ({
  id,
  role: "assistant",
  content: id,
  createdAt: "2026-09-30T00:00:00Z",
  ...overrides,
});

function createEventsHarness(messages, background = []) {
  let runtime;
  let writes = 0;
  let state = {
    activeSessionId: "active",
    messages,
    retainedSessionIds: ["active", "background"],
    retainedTranscripts: { active: messages, background },
    runningSessions: { active: true, background: true },
    sessionHistory: {},
    pendingPermissions: {},
    pendingAsks: {},
    askDrafts: {},
  };
  const access = {
    get: () => state,
    set: (patch) => {
      const previous = state;
      const next = typeof patch === "function" ? patch(state) : patch;
      if (next === state) return;
      writes++;
      state = { ...state, ...next };
      runtime?.syncTranscriptProjection(state, previous);
    },
  };
  runtime = createSessionRuntime(access);
  runtime.cacheSessionTranscript("active", messages);
  runtime.cacheSessionTranscript("background", background);
  Object.assign(state, createEventsSlice({ ...access, runtime }));
  return { ...access, runtime, writes: () => writes };
}

function withFrames(run) {
  const originalRequest = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  const pending = new Map();
  let id = 0;
  globalThis.requestAnimationFrame = (callback) => {
    pending.set(++id, callback);
    return id;
  };
  globalThis.cancelAnimationFrame = (handle) => pending.delete(handle);
  try {
    run(() => {
      const callbacks = [...pending.values()];
      pending.clear();
      callbacks.forEach((callback) => callback(0));
    });
    assert.equal(pending.size, 0, "each synthetic frame is drained");
  } finally {
    if (originalRequest) globalThis.requestAnimationFrame = originalRequest;
    else delete globalThis.requestAnimationFrame;
    if (originalCancel) globalThis.cancelAnimationFrame = originalCancel;
    else delete globalThis.cancelAnimationFrame;
  }
}

test("normalizeLatexMathDelimiters fast-path and bounded LRU preserve exact output", () => {
  const plain = "Plain paragraph with $inline$ and $$display$$ dollars.";
  assert.strictEqual(normalizeLatexMathDelimiters(plain), plain);

  const inlineSample = "Inline \\(x^2 + y^2\\) math.";
  const normalizedInline = normalizeLatexMathDelimiters(inlineSample);
  assert.equal(normalizedInline.length, inlineSample.length);
  assert.equal(normalizedInline, "Inline $$x^2 + y^2$$ math.");
  assert.strictEqual(normalizeLatexMathDelimiters(inlineSample), normalizedInline);

  for (let i = 0; i < 300; i++) {
    const tex = `Formula \\(v_{${i}}\\) end.`;
    assert.equal(normalizeLatexMathDelimiters(tex), `Formula $$v_{${i}}$$ end.`);
  }
  assert.equal(normalizeLatexMathDelimiters(inlineSample), normalizedInline);
});

test("remarkLatexBracketDisplay shares no-op transform when brackets are absent", () => {
  const pluginA = remarkLatexBracketDisplay("no bracket math here");
  const pluginB = remarkLatexBracketDisplay("$inline$ only");
  assert.strictEqual(pluginA, pluginB);
  assert.strictEqual(pluginA(), pluginB());

  const pluginDisplay = remarkLatexBracketDisplay("See \\[E = mc^2\\].");
  assert.notEqual(pluginDisplay, pluginA);
});

test("streamUpdates coalesces active frame deltas and tool_start/tool_end avoid historical scans", () =>
  withFrames((flush) => {
    const reads = { id: 0, toolCallId: 0 };
    const history = Array.from({ length: 500 }, (_, index) => ({
      ...message(`old-${index}`),
      get id() {
        reads.id++;
        return `old-${index}`;
      },
      get toolCallId() {
        reads.toolCallId++;
        return undefined;
      },
    }));
    const runningTool = message("call-1", {
      role: "tool",
      toolCallId: "call-1",
      toolName: "Bash",
      toolStatus: "running",
      content: "",
    });
    const streamingAssistant = message("assistant-1", {
      content: "",
      status: "streaming",
    });
    const initial = [...history, runningTool, streamingAssistant];
    const background = [message("bg-1", { content: "", status: "streaming" })];
    const h = createEventsHarness(initial, background);
    const sourceSnapshot = getSessionMessageSnapshot(initial);
    reads.id = 0;
    reads.toolCallId = 0;

    h.get().handleAgentEvent({
      sessionId: "active",
      ts: 10,
      event: {
        type: "message_update",
        stream: "delta",
        message: message("assistant-1", { content: "", status: "streaming" }),
        deltaText: "hello ",
      },
    });
    h.get().handleAgentEvent({
      sessionId: "active",
      ts: 11,
      event: {
        type: "tool_update",
        toolCallId: "call-1",
        partialResult: "step 1",
      },
    });
    h.get().handleAgentEvent({
      sessionId: "active",
      ts: 12,
      event: {
        type: "message_update",
        stream: "delta",
        message: message("assistant-1", { content: "", status: "streaming" }),
        deltaText: "world",
      },
    });
    h.get().handleAgentEvent({
      sessionId: "background",
      ts: 13,
      event: {
        type: "message_update",
        stream: "delta",
        message: message("bg-1", { content: "", status: "streaming" }),
        deltaText: "bg-delta",
      },
    });

    assert.equal(h.writes(), 0);
    flush();

    assert.equal(h.writes(), 1, "active frame deltas and retained pane mirror commit in one store write");
    assert.equal(h.get().messages.at(-1).content, "hello world");
    assert.equal(h.get().messages.at(-2).content, "step 1");
    assert.equal(h.get().retainedTranscripts.active, h.get().messages);
    assert.equal(h.runtime.sessionTranscriptCache.get("active"), h.get().messages);
    assert.equal(h.runtime.sessionTranscriptCache.get("background")[0].content, "bg-delta");
    assert.deepEqual(reads, { id: 0, toolCallId: 0 });

    const beforeToolStart = h.writes();
    h.get().handleAgentEvent({
      sessionId: "active",
      ts: 20,
      event: {
        type: "tool_start",
        toolCallId: "call-2",
        toolName: "Read",
        args: { path: "README.md" },
      },
    });
    assert.equal(h.writes(), beforeToolStart + 1);

    h.get().handleAgentEvent({
      sessionId: "active",
      ts: 25,
      event: {
        type: "tool_end",
        toolCallId: "call-2",
        result: "ok",
        isError: false,
      },
    });
    assert.equal(h.writes(), beforeToolStart + 2);
    assert.equal(h.get().messages.at(-1).toolStatus, "success");
    assert.equal(h.get().messages.at(-1).content, "ok");

    const latestSnapshot = getSessionMessageSnapshot(h.get().messages);
    assert.equal(latestSnapshot.owner, sourceSnapshot.owner);
    assert.equal(latestSnapshot.blocks[0], sourceSnapshot.blocks[0]);
    assert.deepEqual(reads, { id: 0, toolCallId: 0 });
  }));

test("installScrollbarReveal avoids redundant setAttribute calls during burst scrolling", async () => {
  const attrs = new Map();
  let setCalls = 0;
  let removeCalls = 0;
  const pane = {
    setAttribute(name, value) {
      setCalls++;
      attrs.set(name, value);
    },
    removeAttribute(name) {
      removeCalls++;
      attrs.delete(name);
    },
  };
  const listeners = [];
  const root = {
    documentElement: pane,
    addEventListener(type, listener) {
      listeners.push({ type, listener });
    },
    removeEventListener(type, listener) {
      const idx = listeners.findIndex((entry) => entry.type === type && entry.listener === listener);
      if (idx >= 0) listeners.splice(idx, 1);
    },
  };

  const dispose = installScrollbarReveal(root, { holdMs: 15 });
  try {
    for (let i = 0; i < 10; i++) {
      for (const entry of listeners) entry.listener({ target: pane });
    }
    assert.equal(setCalls, 1);
    assert.equal(attrs.get(SCROLLING_ATTRIBUTE), "");
    await sleep(50);
    assert.equal(removeCalls, 1);
    assert.equal(attrs.has(SCROLLING_ATTRIBUTE), false);
  } finally {
    dispose();
  }
});
