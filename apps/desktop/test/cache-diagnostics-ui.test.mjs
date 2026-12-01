import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { slotSsr } from "./helpers/slot-ssr.mjs";

test("TurnDiagnosticsNotice renders cache miss and reasoning drop variants", async (t) => {
  const ssr = await slotSsr(t);
  const { TurnDiagnosticsNotice } = await ssr.load(
    "/src/features/chat/transcript/TurnDiagnosticsNotice.tsx",
  );

  assert.equal(ssr.render(createElement(TurnDiagnosticsNotice, { diagnostics: [] })), "");
  assert.equal(ssr.render(createElement(TurnDiagnosticsNotice, {})), "");

  const html = ssr.render(
    createElement(TurnDiagnosticsNotice, {
      diagnostics: [
        {
          kind: "cache_miss",
          missedTokens: 25_000,
          missedCost: 0.005,
          idleMs: 120_000,
          modelChanged: false,
        },
        {
          kind: "cache_miss",
          missedTokens: 48_000,
          missedCost: 0.24,
          idleMs: 7 * 60_000,
          modelChanged: false,
        },
        {
          kind: "cache_miss",
          missedTokens: 32_000,
          missedCost: 0.16,
          idleMs: 1_000,
          modelChanged: true,
        },
        {
          kind: "reasoning_drop",
          source: "provider",
          provider: "Anthropic",
          count: 2,
          reasons: ["invalid_signature"],
        },
        {
          kind: "reasoning_drop",
          source: "transform",
          count: 1,
          reasons: ["model_changed", "missing_signature"],
        },
      ],
    }),
  );

  assert.match(html, /Prompt cache miss: 25K tokens re-billed/);
  assert.doesNotMatch(html, /~\$0\.01/);
  assert.match(html, /Prompt cache miss after 7m idle: 48K tokens re-billed \(~\$0\.24\)/);
  assert.match(html, /Prompt cache miss after model switch: 32K tokens re-billed \(~\$0\.16\)/);
  assert.match(html, /Anthropic dropped 2 reasoning item\(s\): invalid_signature/);
  assert.match(html, /Transform layer dropped 1 reasoning item\(s\): model switched, missing reasoning signature/);
});

test("AssistantTurn shows diagnostics when enabled, hides when disabled or streaming", async (t) => {
  const ssr = await slotSsr(t);
  const { AssistantTurn } = await ssr.load("/src/features/chat/transcript/AssistantTurn.tsx");
  const { buildTranscriptEntries } = await ssr.load("/src/lib/assistant-turns.ts");
  const { useAppStore } = await ssr.load("/src/stores/app-store.ts");

  const initial = useAppStore.getInitialState();
  const prevSettings = initial.settings;
  t.after(() => {
    initial.settings = prevSettings;
  });

  const messages = [
    {
      id: "u1",
      role: "user",
      content: "hello",
      status: "complete",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
    {
      id: "a1",
      role: "assistant",
      content: "world",
      status: "complete",
      modelId: "claude-opus-4-6",
      createdAt: "2026-12-01T00:00:10.000Z",
      diagnostics: [
        {
          kind: "cache_miss",
          missedTokens: 30_000,
          missedCost: 0.15,
          idleMs: 360_000,
          modelChanged: false,
        },
      ],
    },
  ];
  const entry = buildTranscriptEntries(messages).entries.find(
    (item) => item.kind === "assistant-turn",
  );
  assert.ok(entry);

  // Default (absent showCacheDiagnostics) -> visible.
  initial.settings = { defaultMode: "agent", theme: "light", enterToSend: true, onboardingDismissed: true };
  const visibleHtml = ssr.render(createElement(AssistantTurn, { entry, isActive: false }));
  assert.match(visibleHtml, /turn-diagnostics-list/);
  assert.match(visibleHtml, /Prompt cache miss after 6m idle: 30K tokens re-billed/);

  // Streaming -> hidden until turn finishes.
  const streamingHtml = ssr.render(createElement(AssistantTurn, { entry, isActive: true }));
  assert.doesNotMatch(streamingHtml, /turn-diagnostics-list/);

  // Explicitly disabled in settings -> hidden.
  initial.settings = {
    defaultMode: "agent",
    theme: "light",
    enterToSend: true,
    onboardingDismissed: true,
    showCacheDiagnostics: false,
  };
  const disabledHtml = ssr.render(createElement(AssistantTurn, { entry, isActive: false }));
  assert.doesNotMatch(disabledHtml, /turn-diagnostics-list/);
});

test("ContextUsageInspector reads active cache warming status cleanly", async (t) => {
  const ssr = await slotSsr(t);
  const { ContextUsageInspector } = await ssr.load(
    "/src/components/ContextUsageInspector.tsx",
  );
  const { useAppStore } = await ssr.load("/src/stores/app-store.ts");

  const initial = useAppStore.getInitialState();
  const prevActive = initial.activeSessionId;
  const prevStatuses = initial.agentStatuses;
  t.after(() => {
    initial.activeSessionId = prevActive;
    initial.agentStatuses = prevStatuses;
  });

  initial.activeSessionId = "s1";
  initial.agentStatuses = {
    s1: {
      sessionId: "s1",
      isRunning: false,
      pendingToolConfirmations: 0,
      cacheWarming: {
        mode: "idle",
        state: "scheduled",
        nextWarmAt: Date.now() + 60_000,
        warmCount: 2,
      },
    },
  };

  const html = ssr.render(
    createElement(ContextUsageInspector, {
      usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 40_000, totalTokens: 41_200 },
      turnUsage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 40_000, totalTokens: 41_200 },
      contextWindow: 200_000,
      tools: [],
    }),
  );
  assert.match(html, /context-inspector/);
});
