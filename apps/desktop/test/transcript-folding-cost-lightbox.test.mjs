import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { slotSsr } from "./helpers/slot-ssr.mjs";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const {
  USER_PROMPT_FOLD_CHAR_THRESHOLD,
  USER_PROMPT_FOLD_LINE_THRESHOLD,
  countPromptLines,
  shouldFoldUserPrompt,
} = await import("../src/features/chat/transcript/prompt-folding.ts");

const {
  THINKING_FOLD_CHAR_THRESHOLD,
  THINKING_FOLD_LINE_THRESHOLD,
  isLongThinkingText,
  thinkingPreviewExcerpt,
  thinkingRowStartsOpen,
} = await import("../src/lib/activity-group-folding.ts");

const {
  formatUsageCost,
  summarizeSessionCacheAndCost,
  turnCostBreakdown,
} = await import("../src/lib/context-usage.ts");

const {
  LIGHTBOX_MAX_ZOOM,
  LIGHTBOX_MIN_ZOOM,
  clampLightboxZoom,
  computeFitZoom,
  isSafeLightboxDownloadSrc,
  stepLightboxZoom,
} = await import("../src/features/chat/transcript/transcript-image-lightbox.ts");

test("user prompt folding triggers above character or line thresholds only", () => {
  assert.equal(USER_PROMPT_FOLD_CHAR_THRESHOLD, 600);
  assert.equal(USER_PROMPT_FOLD_LINE_THRESHOLD, 8);
  assert.equal(shouldFoldUserPrompt(""), false);
  assert.equal(shouldFoldUserPrompt("Short prompt"), false);
  assert.equal(shouldFoldUserPrompt("a".repeat(600)), false);
  assert.equal(shouldFoldUserPrompt("a".repeat(601)), true);

  const eightLines = Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n");
  assert.equal(countPromptLines(eightLines), 8);
  assert.equal(countPromptLines(`${eightLines}\n`), 8);
  assert.equal(shouldFoldUserPrompt(eightLines), false);
  assert.equal(shouldFoldUserPrompt(`${eightLines}\nline 9`), true);
});

test("MessageRow folds long user prompts with Show more toggle while preserving copy, edit, skill pills, and attachments", async (t) => {
  const ssr = await slotSsr(t);
  const { MessageRow } = await ssr.load("/src/features/chat/transcript/MessageRow.tsx");

  const shortHtml = ssr.render(
    createElement(MessageRow, {
      message: {
        id: "u-short",
        role: "user",
        content: "Keep this short.",
        status: "complete",
        createdAt: "2026-12-10T00:00:00.000Z",
      },
      isRunning: false,
    }),
  );
  assert.doesNotMatch(shortHtml, /message-prompt-fold-toggle/);
  assert.doesNotMatch(shortHtml, /data-prompt-folded="true"/);

  const longLines = Array.from({ length: 12 }, (_, index) => `Step ${index + 1}: inspect module`).join("\n");
  const longHtml = ssr.render(
    createElement(MessageRow, {
      message: {
        id: "u-long",
        role: "user",
        content: longLines,
        command: `/review ${longLines}`,
        skillMentions: [{ start: 0, end: 7, id: "review" }],
        attachments: [{ kind: "file", name: "spec.md", ref: "docs/spec.md" }],
        status: "complete",
        createdAt: "2026-12-10T00:00:00.000Z",
      },
      isRunning: false,
    }),
  );
  assert.match(longHtml, /class="message-user-text selectable"/);
  assert.match(longHtml, /data-prompt-folded="true"/);
  assert.match(longHtml, /class="[^"]*\bmessage-prompt-fold-toggle\b/);
  assert.match(longHtml, /aria-expanded="false"/);
  assert.match(longHtml, /Show more/);
  assert.match(longHtml, /chat-command-chip/);
  assert.match(longHtml, /spec\.md/);
  assert.match(longHtml, /aria-label="Copy"/);
  assert.match(longHtml, /aria-label="Edit and resend"/);
});

test("completed long thinking folds by default while streaming or short thinking stays open", () => {
  assert.equal(THINKING_FOLD_CHAR_THRESHOLD, 400);
  assert.equal(THINKING_FOLD_LINE_THRESHOLD, 6);

  const shortThinking = "Checking the file first.";
  const longByChars = "x".repeat(401);
  const longByLines = Array.from({ length: 7 }, (_, index) => `Thought ${index + 1}`).join("\n");

  assert.equal(isLongThinkingText(shortThinking), false);
  assert.equal(isLongThinkingText(longByChars), true);
  assert.equal(isLongThinkingText(longByLines), true);

  // Active or streaming reasoning always stays open when autoOpen is enabled.
  assert.equal(
    thinkingRowStartsOpen({ autoOpen: true, streaming: true, active: true, text: longByChars }),
    true,
  );
  assert.equal(
    thinkingRowStartsOpen({ autoOpen: true, streaming: false, active: true, text: longByLines }),
    true,
  );
  // Completed short thinking stays open; completed long thinking folds.
  assert.equal(
    thinkingRowStartsOpen({ autoOpen: true, streaming: false, active: false, text: shortThinking }),
    true,
  );
  assert.equal(
    thinkingRowStartsOpen({ autoOpen: true, streaming: false, active: false, text: longByChars }),
    false,
  );
  assert.equal(
    thinkingRowStartsOpen({ autoOpen: true, streaming: false, active: false, text: longByLines }),
    false,
  );
  assert.equal(
    thinkingRowStartsOpen({ autoOpen: false, streaming: true, active: true, text: shortThinking }),
    false,
  );

  const excerpt = thinkingPreviewExcerpt("First   line\nSecond line   with   extra spaces", 24);
  assert.equal(excerpt, "First line Second line…");
});

test("ThinkingRow folds completed long reasoning with a preview and keeps active reasoning open", async (t) => {
  const ssr = await slotSsr(t);
  const { ThinkingRow } = await ssr.load("/src/features/chat/transcript/shared.tsx");
  const { useAppStore } = await ssr.load("/src/stores/app-store.ts");

  const initial = useAppStore.getInitialState();
  const prevSettings = initial.settings;
  t.after(() => {
    initial.settings = prevSettings;
  });
  initial.settings = {
    defaultMode: "agent",
    theme: "dark",
    enterToSend: true,
    onboardingDismissed: true,
    showThinking: true,
  };

  const longThinking = Array.from({ length: 10 }, (_, index) => `Reasoning line ${index + 1}`).join("\n");
  const baseMessage = {
    id: "think-1",
    role: "assistant",
    content: "",
    thinking: longThinking,
    status: "complete",
    createdAt: "2026-12-10T00:00:00.000Z",
  };

  const settledHtml = ssr.render(
    createElement(ThinkingRow, {
      message: baseMessage,
      streaming: false,
      active: false,
      autoOpen: true,
    }),
  );
  assert.match(settledHtml, /aria-expanded="false"/);
  assert.match(settledHtml, /thinking-row-preview/);
  assert.match(settledHtml, /Reasoning line 1/);
  assert.doesNotMatch(settledHtml, /class="tool-row-body"/);

  const activeHtml = ssr.render(
    createElement(ThinkingRow, {
      message: { ...baseMessage, status: "streaming" },
      streaming: true,
      active: true,
      autoOpen: true,
    }),
  );
  assert.match(activeHtml, /aria-expanded="true"/);
  assert.match(activeHtml, /class="tool-row-body"/);
  assert.doesNotMatch(activeHtml, /thinking-row-preview/);

  // Turning showThinking off keeps existing behavior: hides completed rows.
  initial.settings = { ...initial.settings, showThinking: false };
  const hiddenHtml = ssr.render(
    createElement(ThinkingRow, {
      message: baseMessage,
      streaming: false,
      active: false,
      autoOpen: true,
    }),
  );
  assert.equal(hiddenHtml, "");
});

test("turnCostBreakdown formats reported and estimated costs and omits absent or unknown costs", () => {
  assert.equal(formatUsageCost(0.045, "reported"), "$0.04");
  assert.equal(formatUsageCost(0.045, "estimated"), "~$0.04");

  assert.equal(
    turnCostBreakdown({ inputTokens: 100, outputTokens: 50, totalTokens: 150 }),
    null,
  );
  assert.equal(
    turnCostBreakdown({
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      costStatus: "unknown",
      cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
    }),
    null,
  );

  const estimated = turnCostBreakdown({
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    costStatus: "estimated",
    cost: { input: 0.01, output: 0.02, cacheRead: 0.004, cacheWrite: 0, total: 0.034 },
  });
  assert.deepEqual(estimated, {
    input: 0.01,
    output: 0.02,
    cacheRead: 0.004,
    cacheWrite: 0,
    total: 0.034,
    estimated: true,
    formattedTotal: "~$0.03",
  });

  const reported = turnCostBreakdown({
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    costStatus: "reported",
    cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
  });
  assert.equal(reported?.estimated, false);
  assert.equal(reported?.formattedTotal, "$0.03");
});

test("summarizeSessionCacheAndCost uses turnUsage ?? usage, deduplicates operations, and ignores unknown costs", () => {
  const op1 = {
    operationId: "op-1",
    modelId: "claude-opus-4-6",
    inputTokens: 1_000,
    outputTokens: 100,
    cacheReadTokens: 4_000,
    totalTokens: 5_100,
    costStatus: "reported",
    cost: { input: 0.01, output: 0.01, cacheRead: 0.005, cacheWrite: 0, total: 0.025 },
  };
  const op2 = {
    operationId: "op-2",
    modelId: "claude-opus-4-6",
    inputTokens: 2_000,
    outputTokens: 200,
    cacheReadTokens: 6_000,
    totalTokens: 8_200,
    costStatus: "estimated",
    cost: { input: 0.02, output: 0.02, cacheRead: 0.005, cacheWrite: 0, total: 0.045 },
  };

  const summary = summarizeSessionCacheAndCost([
    {
      id: "a1",
      role: "assistant",
      content: "step 1",
      modelId: "claude-opus-4-6",
      createdAt: "2026-12-10T00:00:01.000Z",
      usage: op1,
    },
    {
      id: "a2",
      role: "assistant",
      content: "final",
      modelId: "claude-opus-4-6",
      createdAt: "2026-12-10T00:00:02.000Z",
      usage: op2,
      // Terminal rollup contains both op-1 and op-2; op-1 must not be counted twice.
      turnUsage: {
        inputTokens: 3_000,
        outputTokens: 300,
        cacheReadTokens: 10_000,
        totalTokens: 13_300,
        aggregation: "aggregate",
        operations: [op1, op2],
        costStatus: "estimated",
        cost: { input: 0.03, output: 0.03, cacheRead: 0.01, cacheWrite: 0, total: 0.07 },
      },
    },
    {
      id: "a3",
      role: "assistant",
      content: "unknown pricing",
      modelId: "local-llm",
      createdAt: "2026-12-10T00:00:03.000Z",
      usage: {
        operationId: "op-3",
        inputTokens: 500,
        outputTokens: 50,
        totalTokens: 550,
        costStatus: "unknown",
        // Stale or untrusted cost attached while costStatus is unknown must be ignored.
        cost: { input: 9.99, output: 9.99, cacheRead: 0, cacheWrite: 0, total: 19.98 },
      },
    },
  ]);

  assert.equal(summary.inputTokens, 3_500);
  assert.equal(summary.outputTokens, 350);
  assert.equal(summary.cacheReadTokens, 10_000);
  assert.ok(Math.abs(summary.messageCost - 0.07) < 1e-9);
  assert.ok(Math.abs(summary.totalCost - 0.07) < 1e-9);
  assert.equal(summary.costStatus, "estimated");

  // A session with only unknown-cost rows reports zero totalCost and unknown costStatus.
  const unknownOnly = summarizeSessionCacheAndCost([
    {
      id: "u-only",
      role: "assistant",
      content: "hi",
      createdAt: "2026-12-10T00:00:04.000Z",
      turnUsage: {
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        costStatus: "unknown",
        cost: { input: 0.5, output: 0.5, cacheRead: 0, cacheWrite: 0, total: 1.0 },
      },
    },
  ]);
  assert.equal(unknownOnly.totalCost, 0);
  assert.equal(unknownOnly.costStatus, "unknown");
});

test("TurnUsageCapsule renders formatted cost in the capsule and omits unknown cost", async (t) => {
  const ssr = await slotSsr(t);
  const { TurnUsageCapsule } = await ssr.load(
    "/src/features/chat/transcript/TurnUsageCapsule.tsx",
  );

  const estimatedHtml = ssr.render(
    createElement(TurnUsageCapsule, {
      usage: {
        inputTokens: 1_000,
        outputTokens: 500,
        totalTokens: 1_500,
        costStatus: "estimated",
        cost: { input: 0.01, output: 0.03, cacheRead: 0, cacheWrite: 0, total: 0.04 },
      },
      throughput: 80,
    }),
  );
  assert.match(estimatedHtml, /class="turn-usage-cost">~\$0\.04<\/span>/);

  const unknownHtml = ssr.render(
    createElement(TurnUsageCapsule, {
      usage: {
        inputTokens: 1_000,
        outputTokens: 500,
        totalTokens: 1_500,
        costStatus: "unknown",
        cost: { input: 0.01, output: 0.03, cacheRead: 0, cacheWrite: 0, total: 0.04 },
      },
      throughput: 80,
    }),
  );
  assert.doesNotMatch(unknownHtml, /turn-usage-cost/);
});

test("ConversationTopbar surfaces compact session cost when totalCost > 0", async (t) => {
  const ssr = await slotSsr(t);
  const { ConversationTopbar } = await ssr.load("/src/components/ConversationTopbar.tsx");
  const { useAppStore } = await ssr.load("/src/stores/app-store.ts");

  const initial = useAppStore.getInitialState();
  const prevActive = initial.activeSessionId;
  const prevSessions = initial.sessions;
  const prevMessages = initial.messages;
  t.after(() => {
    initial.activeSessionId = prevActive;
    initial.sessions = prevSessions;
    initial.messages = prevMessages;
  });

  initial.activeSessionId = "s-cost";
  initial.sessions = [{ id: "s-cost", title: "Cost check" }];
  initial.messages = [
    {
      id: "a1",
      role: "assistant",
      content: "Done",
      createdAt: "2026-12-10T00:00:01.000Z",
      turnUsage: {
        inputTokens: 2_000,
        outputTokens: 500,
        totalTokens: 2_500,
        costStatus: "estimated",
        cost: { input: 0.04, output: 0.08, cacheRead: 0, cacheWrite: 0, total: 0.12 },
      },
    },
  ];

  const html = ssr.render(
    createElement(ConversationTopbar, {
      sidebarCollapsed: false,
      workPanelOpen: false,
      onToggleSidebar() {},
      onNewTask() {},
      onOpenSearch() {},
    }),
  );
  assert.match(html, /class="ct-session-cost"/);
  assert.match(html, /Loaded history and cache warming spend: ~\$0\.12/);
  assert.match(html, /~\$0\.12/);

  initial.messages = [];
  const emptyHtml = ssr.render(
    createElement(ConversationTopbar, {
      sidebarCollapsed: false,
      workPanelOpen: false,
      onToggleSidebar() {},
      onNewTask() {},
      onOpenSearch() {},
    }),
  );
  assert.doesNotMatch(emptyHtml, /ct-session-cost/);
});

test("transcript image lightbox zoom bounds, fit calculation, and integration contracts hold", async () => {
  assert.equal(LIGHTBOX_MIN_ZOOM, 0.5);
  assert.equal(LIGHTBOX_MAX_ZOOM, 4);
  assert.equal(clampLightboxZoom(0.1), 0.5);
  assert.equal(clampLightboxZoom(10), 4);
  assert.equal(clampLightboxZoom(Number.NaN), 1);
  assert.equal(stepLightboxZoom(1, "in"), 1.25);
  assert.equal(stepLightboxZoom(1, "out"), 0.8);
  assert.equal(stepLightboxZoom(0.5, "out"), 0.5);
  assert.equal(stepLightboxZoom(4, "in"), 4);

  // Never upscales smaller images past 100%, scales down larger images to fit.
  assert.equal(computeFitZoom({ width: 400, height: 300 }, { width: 1000, height: 800 }), 1);
  assert.equal(computeFitZoom({ width: 2000, height: 1000 }, { width: 1000, height: 800 }), 0.5);
  assert.equal(computeFitZoom(null, { width: 1000, height: 800 }), 1);

  assert.equal(isSafeLightboxDownloadSrc("data:image/png;base64,abc"), true);
  assert.equal(isSafeLightboxDownloadSrc("blob:https://app.local/123"), true);
  assert.equal(isSafeLightboxDownloadSrc("https://example.com/a.png"), false);

  const [lightboxSrc, chatTranscriptSrc, markdownSrc, sharedSrc] = await Promise.all([
    readFile(new URL("../src/features/chat/transcript/TranscriptImageLightbox.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/features/chat/transcript/ChatTranscript.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/components/Markdown.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/features/chat/transcript/shared.tsx", import.meta.url), "utf8"),
  ]);
  assert.match(lightboxSrc, /<dialog/);
  assert.match(lightboxSrc, /portalToBody\(/);
  assert.match(lightboxSrc, /useBlockingOverlay\(\)/);
  assert.match(lightboxSrc, /onCancel=/);
  assert.match(lightboxSrc, /dismissBackdrop/);
  assert.match(chatTranscriptSrc, /<TranscriptImageLightboxProvider>/);
  assert.match(markdownSrc, /useTranscriptImageLightbox\(\)/);
  assert.match(sharedSrc, /useTranscriptImageLightbox\(\)/);
});
