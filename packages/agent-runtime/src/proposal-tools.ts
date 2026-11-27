import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Mode, PlanProposal, PlanningState, ProposalKind } from "@pi-desktop/shared";
import { isRecord } from "./agent-messages.js";
import type { RuntimeHost } from "./host-client.js";
import { planWorkspaceRequiredResult } from "./plan-workspace-error.js";

/** Enter tools that switch this same agent into a mode after the host commits it. */
export const enterToolNames: Record<ProposalKind, string> = {
  plan: "EnterPlanMode",
  goal: "EnterGoalMode",
};
/** Tools that submit a contract of one kind for approval (D198). */
export const submitToolNames: Record<ProposalKind, string> = {
  plan: "SubmitPlan",
  goal: "SubmitGoal",
};
/**
 * Every mode transition must be the only call in its assistant message, so the
 * host commits one durable mode change per tool-call batch.
 */
export const modeTransitionToolNames = new Set([
  ...Object.values(enterToolNames),
  ...Object.values(submitToolNames),
]);

export function enterToolKind(name: string): ProposalKind | undefined {
  return name === enterToolNames.plan
    ? "plan"
    : name === enterToolNames.goal
      ? "goal"
      : undefined;
}

export function submitToolKind(name: string): ProposalKind | undefined {
  return name === submitToolNames.plan
    ? "plan"
    : name === submitToolNames.goal
      ? "goal"
      : undefined;
}

export function modeLabel(mode: Mode): string {
  return mode === "plan" ? "Plan" : mode === "goal" ? "Goal" : "Agent";
}

/** The planning details the runtime records when a proposal reaches the host. */
export type ProposalPlanningDetails = {
  kind?: ProposalKind;
  proposalId?: string;
  title?: string;
  markdown?: string;
  question?: string;
  artifact?: PlanProposal["artifact"];
  version?: number;
  plan?: string;
  action?: "approve" | "reject";
  targetPermissionMode?: "ask" | "accept-edits" | "auto";
  executionId?: string;
  executionState?: PlanProposal["executionState"];
  proposal?: PlanProposal;
};

/** Everything a proposal tool needs; all of it is owned by the runtime. */
export type ProposalToolContext = {
  host: RuntimeHost;
  sessionId: string | undefined;
  turnId: string | undefined;
  setMode(mode: Mode): void;
  setPlanningState(state: PlanningState, details: ProposalPlanningDetails): void;
};

export function buildEnterModeTool(kind: ProposalKind, context: ProposalToolContext): AgentTool {
  const name = enterToolNames[kind];
  const label = modeLabel(kind);
  return {
    name,
    label: `Enter ${label} Mode`,
    description:
      kind === "plan"
        ? "Switch this same agent into Plan mode after the host confirms the durable session transition. Use when the user wants to agree on the implementation steps before any change is made."
        : "Switch this same agent into Goal mode after the host confirms the durable session transition. Use when the user states an outcome and wants you to agree on the goal and its acceptance criteria, then reach it autonomously.",
    parameters: Type.Object({}),
    executionMode: "sequential",
    execute: async (toolCallId) => {
      await context.host.call("plans.enter", {
        sessionId: context.sessionId,
        turnId: context.turnId,
        toolCallId,
        kind,
      });
      // The host is authoritative. Rebuild the live prompt and tool set only
      // after plans.enter has committed the new mode.
      context.setMode(kind);
      return {
        content: [
          {
            type: "text",
            text:
              kind === "plan"
                ? "Plan mode is active. Inspect the workspace, formulate the plan, then call SubmitPlan for approval."
                : "Goal mode is active. Clarify the outcome and how it will be verified, then call SubmitGoal for approval.",
          },
        ],
        details: { mode: kind, kind, planningState: "planning" },
      };
    },
  };
}

export function buildSubmitTool(kind: ProposalKind, context: ProposalToolContext): AgentTool {
  const name = submitToolNames[kind];
  return {
    name,
    label: kind === "plan" ? "Submit plan" : "Submit goal",
    description:
      kind === "plan"
        ? "Submit one new complete Markdown implementation plan for user approval. Prior submissions are immutable historical checkpoints; after a rejected, expired, or interrupted approval, revise the plan and submit a new full snapshot in this turn. Do not use this until the plan is concrete."
        : "Submit one new complete Markdown goal contract for user approval: the outcome to reach, the acceptance criteria that prove it, and the boundaries you must not cross. Prior submissions are immutable historical checkpoints; after a rejected, expired, or interrupted approval, revise the contract and submit a new full snapshot in this turn. Do not use this until the goal is unambiguous and every criterion is checkable.",
    parameters: Type.Object({
      title: Type.String({
        description:
          kind === "plan"
            ? "A concise title for the implementation plan."
            : "A concise title naming the goal.",
      }),
      markdown: Type.String({
        description:
          kind === "plan"
            ? "The exact Markdown implementation plan, including files, behavior, and validation."
            : "The exact Markdown goal contract, with a Goal section, an Acceptance criteria section of objectively checkable items, and a Boundaries section. Describe outcomes, not implementation steps.",
      }),
      question: Type.String({
        description:
          kind === "plan"
            ? "The question or decision the user should answer when approving this plan."
            : "The question or decision the user should answer when approving this goal contract.",
      }),
    }),
    executionMode: "sequential",
    execute: async (toolCallId, params) => {
      const title =
        isRecord(params) && typeof params.title === "string"
          ? params.title.trim()
          : "";
      const markdown =
        isRecord(params) && typeof params.markdown === "string"
          ? params.markdown
          : "";
      const question =
        isRecord(params) && typeof params.question === "string"
          ? params.question.trim()
          : "";
      if (!title || !markdown.trim() || !question) {
        return {
          content: [
            {
              type: "text",
              text: `${name} requires non-empty title, markdown, and question.`,
            },
          ],
          details: { errorCode: "PLAN_INVALID_ARGUMENT" },
          isError: true,
        };
      }
      let result: { status?: string; proposal?: PlanProposal };
      try {
        result = await context.host.call("plans.submit", {
          sessionId: context.sessionId,
          // This is the durable host turn ID passed into the runtime for the
          // current prompt, not a newly generated provider-side identifier.
          turnId: context.turnId,
          toolCallId,
          kind,
          title,
          markdown,
          question,
        });
      } catch (error) {
        const recovery = planWorkspaceRequiredResult(error);
        if (recovery) return recovery;
        const errorCode =
          (error as { data?: { errorCode?: string } })?.data?.errorCode ??
          "PLAN_SUBMIT_FAILED";
        return {
          content: [
            {
              type: "text",
              text: `${modeLabel(kind)} submission failed: ${errorCode}`,
            },
          ],
          details: { errorCode },
          isError: true,
          terminate: true,
        };
      }

      const proposal = result.proposal;
      if (
        result.status !== "pending" ||
        !proposal ||
        typeof proposal.id !== "string" ||
        !proposal.artifact ||
        typeof proposal.artifact.relativePath !== "string" ||
        typeof proposal.artifact.sha256 !== "string" ||
        typeof proposal.artifact.sizeBytes !== "number"
      ) {
        return {
          content: [
            {
              type: "text",
              text: `${modeLabel(kind)} submission returned an invalid proposal.`,
            },
          ],
          details: { errorCode: "PLAN_SUBMIT_FAILED" },
          isError: true,
          terminate: true,
        };
      }

      context.setPlanningState("awaiting_approval", {
        kind,
        proposalId: proposal.id,
        title: proposal.title || title,
        markdown: proposal.markdown || markdown,
        question: proposal.question || question,
        artifact: proposal.artifact,
        version: proposal.version,
        plan: proposal.markdown || markdown,
        executionId: proposal.executionId,
        executionState: proposal.executionState,
        proposal,
      });
      return {
        content: [
          {
            type: "text",
            text:
              kind === "plan"
                ? "Plan submitted for approval. Execution will begin only after approval."
                : "Goal contract submitted for approval. Autonomous execution will begin only after approval.",
          },
        ],
        details: { proposal },
        terminate: true,
      };
    },
  };
}
