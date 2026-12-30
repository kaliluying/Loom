import {
  readStoreSource,
  readStoreModule,
  readTranscriptSource,
  readMainSource,
  readSharedTypesSource,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";
import { readHostSourceSync } from "./helpers/host-source.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [
  protocol,
  types,
  main,
  api,
  store,
  events,
  runtime,
  runtimeAgentEvents,
  runtimeProviderRecovery,
  runtimeCompactionCoordinator,
  runtimeCompactionCheckpoint,
  runtimeCompactionSummary,
  commands,
  hostRpc,
  hostPermissions,
  hostSessions,
  hostTranscripts,
  transcript,
  inspector,
  turns,
  styles,
  enLocale,
  subagent,
  subagentContext,
  contextBudget,
  delegationHistory,
  compactionTail,
  compactionPolicy,
  delegationTools,
  delegationSupport,
] = await Promise.all([
  read("../../../packages/shared/src/protocol.ts"),
  readSharedTypesSource(),
  readMainSource(),
  read("../src/lib/api.ts"),
  readStoreSource(),
  readStoreModule("slices/events-slice.ts"),
  read("../../../packages/agent-runtime/src/runtime.ts"),
  read("../../../packages/agent-runtime/src/runtime-agent-events.ts"),
  read("../../../packages/agent-runtime/src/runtime-provider-recovery.ts"),
  read("../../../packages/agent-runtime/src/runtime-compaction-coordinator.ts"),
  read("../../../packages/agent-runtime/src/runtime-compaction-checkpoint.ts"),
  read("../../../packages/agent-runtime/src/runtime-compaction-summary.ts"),
  read("../electron/main/builtin-commands.ts"),
  read("../electron/main/local-host-client.ts"),
  readHostSourceSync(),
  read("../electron/main/local-host-agent.ts"),
  readHostSourceSync(),
  readTranscriptSource(),
  read("../src/components/ContextUsageInspector.tsx"),
  read("../src/lib/assistant-turns.ts"),
  loadStyles(),
  read("../../../packages/i18n/src/locales/en/index.ts"),
  read("../../../packages/agent-runtime/src/subagent.ts"),
  read("../../../packages/agent-runtime/src/subagent-context.ts"),
  read("../../../packages/agent-runtime/src/context-budget.ts"),
  read("../../../packages/agent-runtime/src/delegation-history.ts"),
  read("../../../packages/agent-runtime/src/compaction-tail.ts"),
  read("../../../packages/agent-runtime/src/compaction-policy.ts"),
  read("../../../packages/agent-runtime/src/delegation-tools.ts"),
  read("../../../packages/agent-runtime/src/delegation-support.ts"),
]);
const runtimeCompaction = [
  runtime,
  runtimeAgentEvents,
  runtimeProviderRecovery,
  runtimeCompactionCoordinator,
  runtimeCompactionCheckpoint,
  runtimeCompactionSummary,
].join("\n");

test("context compaction is wired through protocol v11 and the manual IPC path", () => {
  assert.match(protocol, /PROTOCOL_VERSION = 11/);
  assert.match(protocol, /agentCompact:\s*"loom\/agent\/compact"/);
  assert.match(types, /type ContextCompactionRecord/);
  assert.match(types, /type: "compaction_start"/);
  assert.match(types, /type: "compaction_end"/);
  assert.match(types, /fallback\?: ContextCompactionFallback/);
  assert.match(main, /handle\(IPC\.invoke\.agentCompact/);
  assert.match(
    main,
    /handle\(IPC\.invoke\.agentCompact[\s\S]*activeTurns\.has\(req\.sessionId\)/,
  );
  assert.match(main, /sidecar\.call\("agent\.compact"/);
  assert.match(api, /compact:\s*\(req: AgentCompactRequest\)/);
  assert.match(commands, /slash:\s*"compact"/);
  assert.match(hostRpc, /async appendCompaction\(/);
});

test("turn_end remains a per-tool-turn boundary rather than a terminal run state", () => {
  assert.match(
    store,
    /event\.type === "agent_end" \|\|\s*event\.type === "error"/,
  );
  assert.doesNotMatch(
    store,
    /event\.type === "agent_end" \|\|\s*event\.type === "turn_end"/,
  );
  assert.match(store, /case "agent_end":[\s\S]*?set\(\{ isRunning: false \}\)/);
  assert.match(store, /case "turn_end":\s*break/);
});

test("the hard boundary is enforced by the host, with a model-side escape hatch", () => {
  assert.match(runtimeCompaction, /prepareNextTurnWithContext/);
  assert.match(runtimeCompaction, /budget\.tokens >= budget\.hardLimit/);
  assert.match(runtimeCompaction, /CONTEXT_COMPACTION_FAILED: unable to create a checkpoint/);
  assert.match(runtimeCompaction, /CHECKPOINT_TRUNCATION_MARKER/);
  assert.match(
    compactionTail,
    /checkpoint truncated: this message crossed the retained context budget/,
  );
  assert.match(runtimeCompaction, /pendingOverflow/);
  assert.match(runtimeCompaction, /overflowRecoveryInProgress/);
  assert.match(
    runtimeCompaction,
    /const canRecoverOverflow =[\s\S]*?status: "streaming"[\s\S]*?message_update[\s\S]*?pendingOverflow = true;/,
  );
  assert.match(
    runtimeCompaction,
    /CONTEXT_COMPACTION_FAILED[\s\S]*?finalizeCurrentAssistant\("error", error\)/,
  );
  assert.match(runtimeCompaction, /runCompaction\(\s*"overflow",\s*true,\s*"active_turn",?\s*\)/);
  assert.match(runtimeCompaction, /fallback: "retained_tail"/);
  // Codex's tool, verbatim and parameterless, plus its two-tier reminder.
  assert.match(compactionPolicy, /CONTEXT_COMPACTION_TOOL_NAME = "new_context"/);
  assert.match(
    compactionPolicy,
    /"Start a new context window\. Does not clear, reset, or otherwise affect environment state\."/,
  );
  assert.match(runtimeCompaction, /pendingModelCompaction = true/);
  assert.match(compactionPolicy, /function contextBudgetReminder\(/);
  assert.match(compactionPolicy, /function contextFallbackReminder\(/);
  assert.match(runtimeCompaction, /contextReminderClaimed/);
  assert.match(runtimeCompaction, /contextFallbackReminderClaimed/);
  // The reminder is appended as a replaceable system section so compaction
  // can expire it without rewriting earlier instructions.
  assert.match(
    runtimeCompaction,
    /messages: \[\s*\.\.\.context\.messages,\s*\{\s*role: "system",\s*content: "",\s*sections: \{ \[CONTEXT_BUDGET_SECTION\]: reminder \}/,
  );
  assert.match(hostPermissions, /appendHistoryCompaction\(/);
});

test("a delegate gets the session's turn-boundary budget protection (ADR 0299)", () => {
  // The delegate Agent wires the same hook the session does, and the budget
  // comes from the shared module evaluated against the run's resolved model.
  assert.match(subagent, /prepareNextTurnWithContext:\s*\(context, signal\)\s*=>/);
  assert.match(subagent, /from "\.\/context-budget\.js"/);
  assert.match(subagent, /contextBudgetFor\(/);
  // Terminal failure is the actionable delegate code, never the provider's
  // raw overflow text; the remap happens only after fallback had its chance.
  assert.match(subagent, /"SUBAGENT_CONTEXT_OVERFLOW"/);
  assert.match(subagent, /subagentContextOverflowError\(this\.provider\.modelId\)/);
  assert.match(subagent, /error\.code === "CONTEXT_TOO_LARGE"/);
  // Fallback alternatives are re-evaluated against their own window before
  // switching; one that cannot fit is skipped with the reason recorded.
  assert.match(subagent, /contextBudgetFor\(binding\.model, carried\)/);
  assert.match(
    subagent,
    /budget\.tokens >= budget\.hardLimit[\s\S]*?recordModelFailure\(identity/,
  );
  // The run result reports compaction and degradation additively, and the
  // lifecycle details the parent sees carry both flags (ADR 0299 decision 4).
  assert.match(subagent, /contextCompactions\?: number/);
  assert.match(subagent, /contextDegraded\?: boolean/);
  assert.match(
    delegationTools,
    /contextCompactions: record\.result\.contextCompactions/,
  );
  assert.match(delegationTools, /contextDegraded: record\.result\.contextDegraded/);
  // A resumed chain is seeded within the delegate's own budget (decision 7):
  // the oldest tool call/result pairs leave first, and a stripped carrier
  // stops claiming "toolUse".
  assert.match(delegationSupport, /budget: contextBudgetLimitsFor\(model\)/);
  assert.match(delegationHistory, /truncateSeededMessages/);
  assert.match(delegationHistory, /\.\.\.message, content, stopReason: "stop"/);
  // The compaction itself uses the runtime-owned preparation, the session's
  // retention rule, and the degradation ladder of decision 4.
  assert.match(subagentContext, /prepareCompaction\(/);
  assert.match(subagentContext, /generateSummaryWithUsage\(/);
  assert.match(subagentContext, /contextBudgetFor\(model,/);
  assert.match(subagentContext, /delegateRetentionMode/);
  assert.match(subagentContext, /\? "active_turn"\s*: "completed_turn"/);
  assert.match(subagentContext, /degradedDelegateMessages/);
  // Delegate compaction is in-memory only: no host persistence, no transcript.
  assert.doesNotMatch(subagentContext, /appendCompaction|host\.call/);
});

test("every checkpoint is durable, not just the newest one", () => {
  // One transcript row per compaction needs the whole chain to survive a
  // restart, a rewrite, and a fork.
  assert.match(types, /compactions\?: ContextCompactionRecord\[\]/);
  assert.match(hostTranscripts, /registerHistoryCompactionModule/);
  assert.match(hostTranscripts, /session_compactions/);
  assert.match(hostTranscripts, /CREATE TABLE IF NOT EXISTS session_compactions/);
  assert.match(hostSessions, /compactions\?: ContextCompactionRecord\[\]/);
  assert.match(hostSessions, /compaction: compactions\.at\(-1\)/);
});

test("a checkpoint carries only the active user message past the boundary", () => {
  // The summary covers the whole boundary range. An in-progress turn carries
  // only its latest user message, while a completed turn carries no naked
  // historical user messages into the next task.
  assert.match(contextBudget, /COMPACTION_RETAINED_USER_MESSAGE_MAX_TOKENS = 20_000/);
  assert.match(compactionTail, /type CompactionRetentionMode = "active_turn" \| "completed_turn"/);
  assert.match(runtimeCompaction, /retainedTailMode: retentionMode/);
  assert.match(runtimeCompaction, /codexShapedPreparation\(/);
  assert.match(
    runtimeCompaction,
    /const messagesToSummarize = \[\s*\.\.\.preparation\.messagesToSummarize,\s*\.\.\.preparation\.turnPrefixMessages,\s*\.\.\.preparation\.retainedTail,\s*\]/,
  );
  assert.match(runtimeCompaction, /turnPrefixMessages: \[\],\s*isSplitTurn: false/);
  assert.match(runtimeCompaction, /const latestUser = messagesToSummarize[\s\S]*?\.at\(-1\)/);
  assert.match(
    runtimeCompaction,
    /retentionMode === "active_turn" && latestUser \? \[latestUser\] : \[\]/,
  );
  // Newest-first selection with the boundary message truncated, not dropped.
  assert.match(compactionTail, /function selectRetainedUserMessages\(/);
  assert.match(compactionTail, /truncateUserMessageForCheckpoint\(message, remaining\)/);
  assert.match(compactionTail, /return selected\.reverse\(\)/);
  // Full tool-result batches are no longer retained, so nothing bounds them.
  assert.doesNotMatch(runtime, /fairToolResultTokenBudgets/);
  assert.doesNotMatch(runtime, /CHECKPOINT_TAIL_SAFETY_TOKENS/);
});

test("the no-summary rollover family stays an internal switch", () => {
  // Codex's second path: a fresh context window with no summary request. It is
  // selectable for development only, so it reaches neither settings nor i18n.
  assert.match(compactionPolicy, /type CompactionStrategy = "summary" \| "fresh_window"/);
  assert.match(compactionPolicy, /LOOM_COMPACTION_STRATEGY === "fresh_window"/);
  assert.match(runtimeCompaction, /buildRolloverCheckpoint\(/);
  assert.match(compactionPolicy, /CONTEXT_ROLLOVER_SUMMARY/);
  assert.match(runtimeCompaction, /strategy: "fresh_window" satisfies CompactionStrategy/);
  assert.match(runtimeCompaction, /strategy: "summary" satisfies CompactionStrategy/);
  assert.doesNotMatch(types, /compactionStrategy/);
  assert.doesNotMatch(enLocale, /compactionStrategy/);
});

test("speculative compaction runs at 70% and swaps atomically at the 90% boundary (ADR 0352)", () => {
  // ADR 0352 supersedes ADR 0064's inline-only clause: pre-compute a
  // candidate checkpoint off the critical path at 70% of hardLimit and swap
  // atomically at the automatic threshold while keeping hardLimit non-negotiable.
  assert.match(runtimeCompaction, /backgroundCompactionThresholdFor\(budget\)/);
  assert.match(runtimeCompaction, /speculative\.schedule\(/);
  assert.match(runtimeCompaction, /speculative\.tryConsumeCandidate\(/);
  assert.match(
    runtimeCompaction,
    /const budget = host\.contextBudget\(context\.messages\);\s*const hardLimitReached = budget\.tokens >= budget\.hardLimit;/,
  );
  // Generation stays separate from installation so a failed build can still
  // fall through to the retained-tail recovery path.
  assert.match(
    runtimeCompaction,
    /export async function buildCheckpoint\(/,
  );
  assert.match(runtimeCompaction, /export async function installCheckpoint\(/);
});

test("compaction lifecycle keeps the renderer busy until its actual terminal event", () => {
  assert.doesNotMatch(types, /ContextCompactionPhase/);
  assert.match(
    store,
    /event\.type === "compaction_start"\s*\)/,
  );
  assert.match(
    store,
    /event\.type === "compaction_end" && event\.reason === "manual"/,
  );
  assert.match(
    store,
    /case "compaction_start":\s*set\(\{ isRunning: true \}\)/,
  );
  assert.match(
    store,
    /case "compaction_end":[\s\S]*event\.reason === "manual"\) set\(\{ isRunning: false \}\)/,
  );
  assert.match(store, /contextCompaction\.recovered/);
});

test("every compaction announces itself once, on top of the specific toasts", () => {
  const compactionEnd =
    events.match(/case "compaction_end":[\s\S]*?\n        case "agent_end":/)?.[0] ??
    "";
  assert.ok(compactionEnd.length > 0, "compaction_end handler not found");
  // Codex warns after every compaction; ours is unconditional and lands before
  // the three that describe something more specific.
  assert.match(
    compactionEnd,
    /if \(event\.ok\) \{[\s\S]*?get\(\)\.showToast\(i18n\.t\("contextCompaction\.longThreadWarning"\), \{\s*variant: "warning",\s*\}\);/,
  );
  assert.match(
    compactionEnd,
    /if \(event\.fallback\) \{\s*get\(\)\.showToast\(i18n\.t\("contextCompaction\.recovered"\)/,
  );
  assert.match(
    compactionEnd,
    /else if \(event\.reason === "overflow"\) \{\s*get\(\)\.showToast\(\s*i18n\.t\("contextCompaction\.retrying"\)/,
  );
  assert.match(
    compactionEnd,
    /else if \(event\.reason === "manual"\) \{\s*get\(\)\.showToast\(i18n\.t\("contextCompaction\.completed"\)/,
  );
  assert.equal(
    compactionEnd.match(/showToast/g)?.length,
    5,
    "unexpected number of compaction toasts",
  );
  assert.match(enLocale, /longThreadWarning:/);
});

test("a failed compaction checkpoint still restores a non-empty context", () => {
  // A retained-tail fallback must not persist an empty tail: with no real
  // summary to carry the boundary, an empty tail restores as an empty context
  // after a runtime rebuild (model switch / restart) — the session reads as if
  // it had just started (#224). It must not persist one user line either: a
  // failed summary is the only record of the range behind it, so the tail is the
  // recent window itself (#827).
  assert.match(runtimeCompaction, /const retainedTail = host\.fallbackRetainedTail\(/);
  assert.match(
    runtimeCompaction,
    /return selectRecentTail\(\s*preparation\.messagesToSummarize,/,
  );
  assert.match(compactionTail, /export function selectRecentTail\(/);
  assert.match(compactionTail, /export function replayRetainedTail\(/);
  assert.match(
    compactionTail,
    /COMPACTION_RETAINED_TAIL_SHAPE = "recent_window"/,
  );
  // The shape marker is what keeps a rebuild from narrowing the window back to
  // one user message, so the read gate has to test it.
  assert.match(
    compactionTail,
    /details\.retainedTailShape === COMPACTION_RETAINED_TAIL_SHAPE/,
  );
  // Only a range the planner cannot split falls back at all; a prompt that is
  // merely too large is summarized in chunks (#827).
  assert.match(runtimeCompaction, /planSummaryRequests\(/);
  assert.match(runtimeCompaction, /generateChunkedCompaction\(/);
  assert.match(
    runtimeCompaction,
    /fallback: "retained_tail" satisfies ContextCompactionFallback,/,
  );
});

test("a fallback notice is stripped without discarding its carried summary", () => {
  // pi copies `previousSummary` from the previous compaction entry. A fallback
  // entry stores its carried-forward summary ahead of the recovery notice, so
  // the notice must be stripped without taking the real summary with it —
  // otherwise older task context is silently lost (#224). Both the normal and
  // the rebuild path share one extraction helper.
  assert.match(compactionPolicy, /function stripCompactionFallbackNotice\(/);
  assert.match(
    runtimeCompaction,
    /const previousSummary = stripCompactionFallbackNotice\(\s*prepared\.value\.previousSummary,\s*\)/,
  );
  assert.match(
    runtimeCompaction,
    /previousSummary:\s*stripCompactionFallbackNotice\(terminal\.summary\)/,
  );
});

test("the transcript shows one row per compaction, the inspector the newest", () => {
  assert.match(types, /type ContextCompactionMark = ContextCompactionStatus & \{/);
  assert.match(types, /mark\?: ContextCompactionMark/);
  // The generation counter and the family both ride inside the opaque details
  // value, so the host persists them without a record schema change.
  assert.match(runtimeCompaction, /checkpointDetailsWithGeneration/);
  assert.match(runtimeCompaction, /mark: contextCompactionMark\(checkpoint\)/);
  // Both the durable records and the live event feed the same per-session list.
  assert.match(store, /sessionCompactions: Record<string, \(ContextCompactionMark & \{ summary\?: string \}\)\[\]>/);
  assert.match(store, /rememberSessionCompactions\(id, detail\.session\)/);
  assert.match(store, /event\.type === "compaction_end" && event\.ok && event\.mark/);
  assert.match(store, /withCompactionMark\(/);
  assert.match(store, /withoutRecordKey\(state\.sessionCompactions, id\)/);
  // One transcript row each, anchored on the message the checkpoint covers.
  assert.match(turns, /\{ kind: "compaction"; mark: ContextCompactionMark \}/);
  assert.match(turns, /anchored\.get\(message\.id\)/);
  assert.match(transcript, /function CompactionRow\(\{ mark \}/);
  assert.match(transcript, /chat\.compactionRow/);
  assert.match(transcript, /mark\.summarized/);
  assert.match(transcript, /chat\.compactionRowNoSummary/);
  // A retained-tail recovery is labelled as a failed summary, never as a
  // summary of N tokens (#543).
  assert.match(transcript, /mark\.fallback/);
  assert.match(transcript, /chat\.compactionRowSummaryFailed/);
  assert.match(styles, /\.transcript-compaction-row \{/);
  // The inspector keeps its own line, now fed by the newest row.
  assert.match(
    inspector,
    /state\.sessionCompactions\[state\.activeSessionId\]\?\.at\(-1\)/,
  );
  assert.match(inspector, /chat\.usageCompaction/);
  assert.match(enLocale, /usageCompaction:/);
  assert.match(enLocale, /compactionRow:/);
});
