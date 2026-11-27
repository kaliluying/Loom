import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { isRecord } from "./agent-messages.js";
import type { DelegationChainRegistry } from "./delegation-chain.js";
import { listedReadFiles } from "./delegation-history.js";
import type {
  DelegationRecord,
  DelegationRegistry,
} from "./delegation-registry.js";
import { SUBAGENT_LIST_TOOL_NAME, SUBAGENT_STOP_TOOL_NAME } from "./subagent.js";

/** What the delegation tools read from the session runtime. */
export type DelegationToolContext = {
  delegations: DelegationRegistry;
  runningDelegationIds: Set<string>;
  chains: DelegationChainRegistry;
};

export function delegationSummary(record: DelegationRecord): Record<string, unknown> {
  return {
    delegationId: record.delegationId,
    agent: record.agentName,
    modelId: record.modelId,
    thinkingLevel: record.thinkingLevel,
    status: record.status,
    startedAt: record.startedAt,
    turns: record.result?.turns ?? record.turns,
    toolCalls: record.result?.toolCalls ?? record.toolCalls,
    ...(record.lastToolName ? { lastToolName: record.lastToolName } : {}),
    ...(record.completedAt ? { completedAt: record.completedAt } : {}),
    ...(record.result?.modelFailures ? { modelFailures: record.result.modelFailures } : {}),
    ...(record.result?.error ? { error: record.result.error } : {}),
    // A delegate that compacted or lost history says so in its lifecycle
    // details, not only in the report text (ADR 0299, decision 4).
    ...(record.result?.contextCompactions
      ? { contextCompactions: record.result.contextCompactions }
      : {}),
    ...(record.result?.contextDegraded
      ? { contextDegraded: record.result.contextDegraded }
      : {}),
    ...(record.result?.scratchReportPath
      ? { scratchReportPath: record.result.scratchReportPath }
      : {}),
    ...(record.resumedFrom ? { resumedFrom: record.resumedFrom } : {}),
    ...(record.modelChangedFrom
      ? { modelChangedFrom: record.modelChangedFrom }
      : {}),
  };
}

function elapsedSeconds(record: DelegationRecord, now = Date.now()): number {
  const end = record.completedAt ?? now;
  return Math.max(1, Math.round((end - record.startedAt) / 1000));
}

export function formatDelegationHeartbeat(record: DelegationRecord): string {
  const parts = [
    `${record.agentName} (${record.delegationId})`,
    record.status,
    `${elapsedSeconds(record)}s`,
  ];
  const turns = record.result?.turns ?? record.turns;
  const toolCalls = record.result?.toolCalls ?? record.toolCalls;
  if (turns > 0) parts.push(`${turns} turns`);
  if (toolCalls > 0) parts.push(`${toolCalls} tool calls`);
  if (record.lastToolName) parts.push(`last tool ${record.lastToolName}`);
  return parts.join(", ");
}

export function buildDelegationListTool(
  context: DelegationToolContext,
): AgentTool {
    return {
      name: SUBAGENT_LIST_TOOL_NAME,
      label: "Task List",
      description:
        "List the subagents started by Task in this session with their status, plus the subagent sessions that `Task(resume: ...)` can continue. Use it to check progress without waiting, to find a resumable delegation id, or before TaskStop to choose what to stop.",
      parameters: Type.Object({}),
      executionMode: "sequential",
      execute: async () => {
        const delegations = context.delegations.all().sort(
          (left, right) => left.startedAt - right.startedAt,
        );
        // Resumability is reported here rather than in the system prompt
        // (ADR 0337): the list changes on every settlement, and rewriting the
        // instructions mid-session invalidates the provider's cached request
        // prefix. A result the model reads on demand costs nothing otherwise.
        const runningDelegationIds = context.runningDelegationIds;
        const resumable = context.chains.resumableList({
          runningDelegationIds,
        });
        const text = [
          delegations.length === 0
            ? "No subagents have been started in this session."
            : delegations
                .map((record) => `- ${formatDelegationHeartbeat(record)}`)
                .join("\n"),
          context.chains.resumableBlock({ runningDelegationIds }),
        ]
          .filter((part) => part.trim())
          .join("\n\n");
        return {
          content: [{ type: "text", text }],
          details: {
            delegations: delegations.map(delegationSummary),
            resumable: resumable.map((chain) => ({
              agent: chain.agentName,
              delegationId: chain.latestDelegationId,
              objective: chain.latestObjective,
              ...listedReadFiles(chain.readFiles),
            })),
          },
        };
      },
    };
  }

export function buildDelegationStopTool(
  stop: (ids: string[]) => Promise<AgentToolResult<Record<string, unknown>>>,
): AgentTool {
    return {
      name: SUBAGENT_STOP_TOOL_NAME,
      label: "Task Stop",
      description:
        "Request cancellation for one or more running subagents. `delegationIds` defaults to every running subagent. A subagent is reported as stopped only after it confirms termination; an unresponsive subagent remains running.",
      parameters: Type.Object({
        delegationIds: Type.Optional(
          Type.Array(
            Type.String({ description: "Delegation ids returned by Task." }),
            { description: "Defaults to all running subagents." },
          ),
        ),
      }),
      executionMode: "sequential",
      execute: async (_toolCallId, params) => {
        const ids =
          isRecord(params) && Array.isArray(params.delegationIds)
            ? params.delegationIds.map(String)
            : [];
        return stop(ids);
      },
    };
  }

