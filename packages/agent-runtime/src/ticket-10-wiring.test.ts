import { describe, expect, it, vi } from "vitest";
import type { AgentContext, AgentMessage, PrepareNextTurnContext } from "@earendil-works/pi-agent-core";
import {
  buildReadAgedObservationTool,
  disposeSpeculativeCompaction,
  invalidateSpeculativeCompaction,
  prepareNextTurn,
  withContextBudgetReminder,
} from "./runtime-compaction-coordinator.js";
import {
  READ_AGED_OBSERVATION_TOOL_NAME,
  extractAgedObservationHandle,
} from "./observation-aging.js";
import { PROMPT_CACHE_BOUNDARY_MARKER } from "./prompt-prefix-layout.js";
import { systemPromptContent } from "./system-transcript.js";
import type { RuntimeCompactionHost } from "./runtime-compaction-summary.js";
import type { ContextBudget } from "./context-budget.js";

function makeFakeCompactionHost(
  messages: AgentMessage[],
  overrides: {
    contextBudget?: () => ContextBudget;
    buildCheckpoint?: RuntimeCompactionHost["buildCheckpoint"];
  } = {},
): RuntimeCompactionHost {
  const budget: ContextBudget = {
    tokens: 5_000,
    hardLimit: 80_000,
    requestHeadroom: 16_000,
    keepRecentTokens: 10_000,
  };
  const agentState: AgentContext & { systemPrompt: string } = {
    systemPrompt: "BASE_SYSTEM",
    messages,
    tools: [],
  };
  const base: Pick<
    RuntimeCompactionHost,
    | "sessionId"
    | "cacheContextRevision"
    | "activeCompaction"
    | "fullEntries"
    | "compactionEnabled"
    | "pendingModelCompaction"
    | "compactionAborted"
    | "contextReminderClaimed"
    | "contextFallbackReminderClaimed"
    | "rebuiltAgentContext"
    | "contextBudget"
    | "withContextBudgetReminder"
    | "claimContextBudgetReminder"
    | "buildCheckpoint"
    | "runCompaction"
    | "persistCheckpoint"
  > & { agent: { state: AgentContext & { systemPrompt: string } } } = {
    sessionId: "sess-t10",
    cacheContextRevision: 1,
    activeCompaction: undefined,
    fullEntries: [],
    compactionEnabled: true,
    pendingModelCompaction: false,
    compactionAborted: false,
    contextReminderClaimed: false,
    contextFallbackReminderClaimed: false,
    agent: { state: agentState },
    rebuiltAgentContext: () => ({
      messages: [...messages],
      tools: [],
    }),
    contextBudget: () => budget,
    withContextBudgetReminder: (ctx: AgentContext) => ctx,
    claimContextBudgetReminder: () => "budget reminder",
    buildCheckpoint: vi.fn(async () => ({
      ok: false as const,
      recoverable: false,
      tokensBefore: 0,
      message: "noop",
      entries: [],
      budget,
    })),
    runCompaction: vi.fn(async () => false),
    persistCheckpoint: vi.fn(async () => "failed" as const),
  };
  const host: RuntimeCompactionHost = Object.assign(Object.create(null), base, overrides);
  return host;
}

function makeTurnContext(): PrepareNextTurnContext {
  const turn: PrepareNextTurnContext = {
    context: { messages: [], tools: [] },
    newMessages: [],
    message: {
      role: "assistant",
      content: [],
      api: "openai-responses",
      provider: "openai",
      model: "test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 0,
    },
    toolResults: [],
  };
  return turn;
}

describe("Ticket 10 production wiring", () => {
  it("folds stale large tool outputs in prepareNextTurn and exposes lossless ReadAgedObservation tool", async () => {
    const bigText = `HEADER LINE\n${"x".repeat(2_500)}\nFOOTER LINE`;
    const messages: AgentMessage[] = [
      { role: "user", content: "turn 1", timestamp: 1 },
      {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "Read",
        content: [{ type: "text", text: bigText }],
        details: { path: "src/large.ts" },
        isError: false,
        timestamp: 2,
      },
      { role: "user", content: "turn 2", timestamp: 3 },
      { role: "user", content: "turn 3", timestamp: 4 },
      { role: "user", content: "turn 4", timestamp: 5 },
      { role: "user", content: "turn 5", timestamp: 6 },
    ];
    const host = makeFakeCompactionHost(messages);
    const update = await prepareNextTurn(host, makeTurnContext());
    const context = update.context!;

    const handle = extractAgedObservationHandle(context.messages[1]!);
    expect(handle).toBeDefined();
    expect(handle?.path).toBe("src/large.ts");
    expect(handle?.artifactRef).toMatch(/^cas:sha256:[a-f0-9]{64}$/);

    const rereadTool = (context.tools ?? []).find(
      (t) => t.name === READ_AGED_OBSERVATION_TOOL_NAME,
    );
    expect(rereadTool).toBeDefined();

    const rereadResult = await rereadTool!.execute("call-reread", {
      artifactRef: handle!.artifactRef,
    });
    expect(rereadResult.content[0]).toEqual({ type: "text", text: bigText });

    const directTool = buildReadAgedObservationTool(host);
    const badResult = await directTool.execute("call-bad", {
      artifactRef: "../../etc/passwd",
    });
    expect(badResult.details).toMatchObject({ error: "invalid_ref" });
  });

  it("places volatile context budget reminder strictly after the cache boundary marker", () => {
    const host = makeFakeCompactionHost([]);
    const context: AgentContext & { systemPrompt: string } = {
      systemPrompt: "STABLE_PREFIX",
      messages: [],
      tools: [],
    };
    const updated = withContextBudgetReminder(host, context, host.contextBudget([]));
    const nextPrompt =
      "systemPrompt" in updated && typeof updated.systemPrompt === "string"
        ? updated.systemPrompt
        : "";
    expect(nextPrompt).toContain(`STABLE_PREFIX${PROMPT_CACHE_BOUNDARY_MARKER}budget reminder`);
  });

  it("orders desktop system sections stably via orderSystemSectionNames", () => {
    const messages: AgentMessage[] = [
      {
        role: "system",
        content: "",
        sections: {
          context: "CTX",
          "skill:z": "SZ",
          "skill:a": "SA",
          runtime: "RT",
          skills: "SK",
        },
        timestamp: 1,
      },
    ];
    expect(systemPromptContent(messages)).toBe("RT\n\nSK\n\nSA\n\nSZ\n\nCTX");
  });

  it("aborts in-flight speculative pre-compaction on invalidate and dispose", async () => {
    let observedSignal: AbortSignal | undefined;
    const highBudget: ContextBudget = {
      tokens: 60_000,
      hardLimit: 80_000,
      requestHeadroom: 16_000,
      keepRecentTokens: 10_000,
    };
    const buildCheckpoint: RuntimeCompactionHost["buildCheckpoint"] = vi.fn(
      (signal: AbortSignal) => {
        observedSignal = signal;
        return new Promise<Awaited<ReturnType<RuntimeCompactionHost["buildCheckpoint"]>>>(
          (resolve) => {
            signal.addEventListener("abort", () =>
              resolve({
                ok: false as const,
                recoverable: false,
                tokensBefore: 0,
                message: "aborted",
                entries: [],
                budget: highBudget,
              }),
            );
          },
        );
      },
    );
    const host = makeFakeCompactionHost([], {
      contextBudget: () => highBudget,
      buildCheckpoint,
    });

    await prepareNextTurn(host, makeTurnContext());
    expect(buildCheckpoint).toHaveBeenCalledTimes(1);
    expect(observedSignal?.aborted).toBe(false);

    invalidateSpeculativeCompaction(host, "aborted");
    expect(observedSignal?.aborted).toBe(true);

    // Schedule again and confirm dispose aborts as well.
    await prepareNextTurn(host, makeTurnContext());
    expect(buildCheckpoint).toHaveBeenCalledTimes(2);
    expect(observedSignal?.aborted).toBe(false);

    disposeSpeculativeCompaction(host);
    expect(observedSignal?.aborted).toBe(true);
  });
});
