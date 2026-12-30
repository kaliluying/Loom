import { randomUUID } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import {
  MAX_SUBAGENT_CONCURRENCY,
  normalizeSubagentName,
  resolveSubagentToolNames,
  subagentModelKey,
  subagentToolsLabel,
  type AgentEventEnvelope,
  type SubagentThinkingLevel,
} from "@loom/shared";
import { isRecord } from "./agent-messages.js";
import {
  DELEGATION_DEFAULT_MODEL_GUIDANCE,
  DELEGATION_MODEL_OPT_IN_GUIDANCE,
} from "./delegation-models.js";
import type {
  DelegationRecord,
  DelegationRegistry,
} from "./delegation-registry.js";
import { waitForDelegations } from "./delegation-settlement.js";
import {
  buildSubagentGuidance,
  delegateNeedsWorktree,
  resolveResumeChain,
  resolveSubagentModelOnDemand,
  resumedChainProvider,
  runningDelegationIds,
  scopeDelegateToolsForRun,
  seedResumedDelegate,
  subagentToolError,
  type DelegationToolsBuilderHost,
} from "./delegation-support.js";
import {
  TASKWAIT_DEFAULT_TIMEOUT_SECONDS,
  TASKWAIT_MAX_TIMEOUT_SECONDS,
  delegationSummary,
  formatDelegationHeartbeat,
  formatDelegationResults,
} from "./delegation-tools.js";
import type { ProjectInstructions } from "./project-instructions.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import {
  SUBAGENT_TOOL_NAME,
  SUBAGENT_WAIT_TOOL_NAME,
  SubagentRun,
  composeSubagentSystemPrompt,
  type SubagentRunResult,
} from "./subagent.js";
import { AdaptiveSubagentPool, isRateLimitSignal } from "./subagent-concurrency-pool.js";
import { clampThinkingLevel } from "./thinking-level.js";
import { PATH_MUTATING_TOOLS } from "./tool-catalog.js";

const defaultPools = new WeakMap<DelegationRegistry, AdaptiveSubagentPool>();

function poolForHost(host: DelegationToolsBuilderHost): AdaptiveSubagentPool {
  if (host.subagentPool) return host.subagentPool;
  let pool = defaultPools.get(host.delegations);
  if (!pool) {
    pool = new AdaptiveSubagentPool({
      initialConcurrency: MAX_SUBAGENT_CONCURRENCY,
      maxConcurrency: MAX_SUBAGENT_CONCURRENCY,
    });
    defaultPools.set(host.delegations, pool);
  }
  return pool;
}

/**
 * `Task`: delegate one bounded piece of work to a subagent (ADR 0062).
 *
 * The catalog of definitions rides in this tool's description rather than in
 * the system prompt, because the two change together: a project adding an
 * agent file changes the tool, and nothing else about the prompt.
 */
export function buildSubagentTaskTool(
  host: DelegationToolsBuilderHost,
): AgentTool {
  const names = host.subagents.map((definition) => definition.name);
  const catalog = host.subagents
    .map((definition) => {
      const defaultModel = definition.model
        ? `${subagentModelKey(definition.model)}; omit model or repeat this key to keep this default.`
        : "inherits the session.";
      return `- ${definition.name} (tools: ${subagentToolsLabel(definition)}): ${definition.description} Default model: ${defaultModel}`;
    })
    .join("\n");
  return {
    name: SUBAGENT_TOOL_NAME,
    label: "Task",
    description: [
      "Start one subagent in the background and return immediately; you keep working while it runs, then converge with TaskWait when you need its report.\n\nPrefer doing the work yourself. Only delegate when it saves significant context or enables genuine parallelism — not for tasks you can finish in a few tool calls.",
      "Use it only when the work is genuinely separable and substantial: parallel exploration of independent directions that each need many tool calls (one Task per direction in the same assistant message), a large multi-file implementation with a complete spec (fixer), an adversarial read-only review of a non-trivial change you already finished (code-reviewer), or a wide search whose raw output would fill this context (explorer, test-runner). A single file lookup or a small edit does not warrant delegation.",
      "Do not delegate what you can finish in a couple of tool calls, and do not delegate anything that needs the user — a subagent cannot ask a question or propose a plan on your behalf.",
      ...(host.availableSubagentModelKeys().length
        ? [
            "Only pass `model` when deliberately overriding the definition default with a listed delegation model; otherwise omit it. Repeating the definition's own Default model key, or the exact parent provider/model, is the same as omitting `model`.",
          ]
        : [
            `No delegation model overrides are configured. ${DELEGATION_DEFAULT_MODEL_GUIDANCE} ${DELEGATION_MODEL_OPT_IN_GUIDANCE}`,
          ]),
      "`task` is the delegate's only instruction. It cannot see this conversation, and you cannot correct it while it runs, so state the goal, the paths and facts it cannot infer, and exactly what to report back.",
      "To run delegates concurrently, emit several Task calls in one assistant message. A message that mixes Task with any other tool runs one call at a time. You may keep working or talk to the user while they run; the runtime delivers their reports when they finish. Call TaskStop only to cancel.",
      'To continue a previous subagent, pass its `resume` id (the `delegationId` returned by Task). Saying "reuse" in prose is not enough. Do not pass `model` when resuming; start a new delegation to change models.',
      `Available subagents:\n${catalog}`,
    ].join("\n\n"),
    parameters: Type.Object({
      agent: Type.String({
        description: `Name of the subagent to run: ${names.join(", ")}.`,
      }),
      task: Type.String({
        description:
          "The complete brief: goal, context the delegate cannot infer, and the exact report you want back.",
      }),
      description: Type.Optional(
        Type.String({
          description:
            "Short label for this delegation (3-6 words), shown to the user.",
        }),
      ),
      model: Type.Optional(
        Type.String({
          description:
            "Override the delegate's model for this run, e.g. 'anthropic/claude-sonnet-4-20250514'. Omit to use the subagent's default. Repeating the definition's own Default model key is the same as omitting this parameter. Only choose a different override from the available delegation model catalog. Forbidden when `resume` is set.",
        }),
      ),
      resume: Type.Optional(
        Type.String({
          description:
            "delegationId of a settled subagent in this conversation to continue. Omit to start a new session.",
        }),
      ),
    }),
    // Set in `rebuildToolCatalog`, which owns every execution mode; repeated
    // here so the intent survives a tool built outside that path.
    executionMode: "parallel",
    execute: async (toolCallId, params) => {
      const requested = isRecord(params) ? String(params.agent ?? "") : "";
      const definition = host.subagents.find(
        (candidate) => candidate.name === normalizeSubagentName(requested),
      );
      if (!definition) {
        return subagentToolError(
          host,
          toolCallId,
          `Unknown subagent "${requested}". Available: ${names.join(", ")}.`,
        );
      }
      const task =
        isRecord(params) && typeof params.task === "string"
          ? params.task.trim()
          : "";
      const resume =
        isRecord(params) && typeof params.resume === "string"
          ? params.resume.trim()
          : "";
      // Model override: Task.model > definition.model pin > session model.
      const modelOverride =
        isRecord(params) && typeof params.model === "string"
          ? params.model.trim()
          : "";
      // Resume keeps the chain's model; a new delegation is the way to switch.
      if (resume && modelOverride) {
        return subagentToolError(
          host,
          toolCallId,
          `Resuming a subagent cannot change its model. Omit \`model\` to continue ${resume}, or start a new delegation to pick a different model.`,
        );
      }
      if (!task) {
        return subagentToolError(
          host,
          toolCallId,
          `Delegating to ${definition.name} needs a non-empty \`task\` brief.`,
        );
      }
      let provider: RuntimeProviderConfig | undefined;
      if (modelOverride) {
        if (host.isDefinitionPinOverride(definition, modelOverride)) {
          provider = host.subagentProvider(definition);
          if (!provider) {
            return subagentToolError(
              host,
              toolCallId,
              `The ${definition.name} subagent pins ${definition.model?.providerId}/${definition.model?.modelId}, which is not configured in loom. Do this work yourself or delegate to another subagent.`,
            );
          }
        } else if (host.isSessionModelOverride(modelOverride)) {
          provider = host.provider;
        } else {
          provider = host.subagentModelKeys.has(modelOverride)
            ? host.subagentProviders[modelOverride]
            : host.getSubagentOverrideProviders()[modelOverride];
          if (!provider) {
            try {
              provider = await resolveSubagentModelOnDemand(host, modelOverride);
            } catch {
              // Resolution failed; fall through to the error below.
            }
          }
        }
        if (!provider) {
          const available = host.availableSubagentModelKeys();
          const hint = available.length
            ? ` Available: ${available.join(", ")}.`
            : ` No delegation model overrides are configured. ${DELEGATION_DEFAULT_MODEL_GUIDANCE} ${DELEGATION_MODEL_OPT_IN_GUIDANCE}`;
          return subagentToolError(
            host,
            toolCallId,
            `Model "${modelOverride}" is not available for delegation.${hint}`,
          );
        }
      } else {
        provider = host.subagentProvider(definition);
        if (!provider) {
          return subagentToolError(
            host,
            toolCallId,
            `The ${definition.name} subagent pins ${definition.model?.providerId}/${definition.model?.modelId}, which is not configured in loom. Do this work yourself or delegate to another subagent.`,
          );
        }
      }
      const declaredToolNames = resolveSubagentToolNames(
        definition,
        [...host.toolCatalog.keys()],
      );
      const tools = declaredToolNames
        .map((name) => host.toolCatalog.get(name))
        .filter((tool): tool is AgentTool => tool !== undefined);
      if (tools.length === 0) {
        return subagentToolError(
          host,
          toolCallId,
          `The ${definition.name} subagent declares no tool available in this session.`,
        );
      }
      const startedAt = Date.now();
      // The delegate runs in the background (ADR 0089): `Task` returns
      // immediately with a delegation id, and TaskWait converges later.
      const resumeLookup = resume
        ? resolveResumeChain(host, resume, definition.name)
        : undefined;
      if (resume && resumeLookup && !resumeLookup.ok) {
        return subagentToolError(host, toolCallId, resumeLookup.message);
      }
      const resumedChain = resumeLookup?.ok ? resumeLookup.chain : undefined;
      const resumeEpoch = host.getTurnEpoch();
      const resumedProvider = resumedChain
        ? await resumedChainProvider(host, resumedChain, definition)
        : undefined;
      if (
        host.getDisposed() ||
        host.getRunCancelled() ||
        host.getTurnHadError() ||
        resumeEpoch !== host.getTurnEpoch()
      ) {
        return subagentToolError(
          host,
          toolCallId,
          "The parent turn ended before delegation could resume.",
        );
      }
      // Authorization may yield while a parallel Task starts this chain.
      if (resume) {
        const current = resolveResumeChain(host, resume, definition.name);
        if (!current.ok) {
          return subagentToolError(host, toolCallId, current.message);
        }
      }
      const runningCount = host.delegations.running().length;
      const pool = poolForHost(host);
      const admission = pool.canAdmit(runningCount);
      if (!admission.allowed) {
        const reasonSuffix =
          admission.reason === "rate_limit"
            ? ` (provider rate-limit backoff active${admission.retryAfterMs ? `, retry in ~${Math.ceil(admission.retryAfterMs / 1000)}s` : ""})`
            : admission.reason === "memory_pressure"
              ? " (throttled due to host memory pressure)"
              : "";
        return subagentToolError(
          host,
          toolCallId,
          `${admission.limit} subagents are already running for this session${reasonSuffix}. Wait for some with TaskWait or stop them with TaskStop before delegating more.`,
        );
      }
      if (resumedProvider) provider = resumedProvider;
      const modelChangedFrom =
        resumedChain?.latestModelId && !resumedProvider
          ? resumedChain.latestModelId
          : undefined;
      const initialMessages = resumedChain
        ? seedResumedDelegate(host, resumedChain, provider)
        : undefined;
      if (resume && !initialMessages) {
        if (resumedChain) {
          host.delegationChains.drop(resumedChain.delegateSessionId);
        }
        return subagentToolError(
          host,
          toolCallId,
          host.delegationChains.noHistoryResumeError(
            resume,
            host.delegationChains.resumableList({
              runningDelegationIds: runningDelegationIds(host),
            }),
          ),
        );
      }
      const delegationId = randomUUID();
      if (host.hostTaskLeases) {
        try {
          await host.host.call("tasks.begin", {
            sessionId: host.sessionId,
            turnId: host.getTurnId(),
            taskId: delegationId,
            parentToolCallId: toolCallId,
            agentName: definition.name,
            permissionScope: definition.permission ?? "inherit",
          });
        } catch (error) {
          return subagentToolError(
            host,
            toolCallId,
            `Task admission refused: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      // ADR 0329: in an isolated session a delegate that can write files gets
      // its own worktree, keyed by its chain so a resume reuses it.
      const worktreeKey = delegateNeedsWorktree(
        host.workspaceRoot,
        declaredToolNames,
      )
        ? resumedChain?.delegateSessionId ?? delegationId
        : undefined;
      if (worktreeKey) {
        try {
          await host.host.call("worktree.delegate.create", {
            sessionId: host.sessionId,
            delegationId: worktreeKey,
          });
        } catch (error) {
          return subagentToolError(
            host,
            toolCallId,
            `Could not prepare an isolated worktree for the ${definition.name} subagent: ${
              error instanceof Error ? error.message : String(error)
            }. No work was started.`,
          );
        }
        if (
          host.getDisposed() ||
          host.getRunCancelled() ||
          host.getTurnHadError() ||
          resumeEpoch !== host.getTurnEpoch()
        ) {
          void host.settleDelegateWorktree(worktreeKey, false, delegationId);
          return subagentToolError(
            host,
            toolCallId,
            "The parent turn ended before delegation could start.",
          );
        }
      }
      const controller = new AbortController();
      if (
        host.hostTaskLeases &&
        (host.getDisposed() ||
          host.getRunCancelled() ||
          host.getTurnHadError() ||
          resumeEpoch !== host.getTurnEpoch())
      ) {
        controller.abort();
      }
      const thinkingLevel: SubagentThinkingLevel =
        definition.thinkingLevel === "omit"
          ? "omit"
          : clampThinkingLevel(
              provider,
              definition.thinkingLevel ?? host.thinkingLevel,
            );
      const abortSignal = controller.signal;
      let resolveCompletion: () => void = () => {};
      const completion = new Promise<void>((resolve) => {
        resolveCompletion = resolve;
      });
      const objective =
        isRecord(params) && typeof params.description === "string"
          ? params.description.trim()
          : task;
      const providerKey = host.delegationModelKeyFor(provider);
      const chain = host.delegationChains.start({
        delegateSessionId: resumedChain?.delegateSessionId ?? delegationId,
        delegationId,
        toolCallId,
        agentName: definition.name,
        originalTask: resumedChain?.originalTask ?? task,
        objective,
        latestModelId: provider.modelId,
        ...(providerKey ? { latestModelKey: providerKey } : {}),
        resumedFrom: resumedChain,
      });
      const record: DelegationRecord = {
        delegationId,
        parentToolCallId: toolCallId,
        writable: declaredToolNames.some((name) => PATH_MUTATING_TOOLS.has(name)),
        taskTurnId: host.getTurnId(),
        agentName: definition.name,
        modelId: provider.modelId,
        thinkingLevel,
        status: "running",
        startedAt,
        completion,
        resolveCompletion,
        abort: () => controller.abort(),
        stopRequested: false,
        turns: 0,
        toolCalls: 0,
        lastActivityAt: startedAt,
        lastPhase: "waiting-model",
        startedEpoch: host.getTurnEpoch(),
        reportDelivered: false,
        delegateSessionId: chain.delegateSessionId,
        ...(worktreeKey ? { worktreeKey } : {}),
        ...(resumedChain ? { resumedFrom: resume } : {}),
        ...(modelChangedFrom ? { modelChangedFrom } : {}),
      };
      host.delegations.add(record);
      let subagentRun: SubagentRun;
      try {
        const delegatePrompt = (instructions: ProjectInstructions | undefined) =>
          composeSubagentSystemPrompt({
            definition,
            guidance: buildSubagentGuidance(host, definition, instructions ?? null),
            toolNames: declaredToolNames,
          });
        const applyInstructions = (
          instructions: ProjectInstructions | undefined,
        ) => {
          subagentRun.setSystemPrompt(delegatePrompt(instructions));
        };
        const builtinToolNames = new Set(
          tools
            .filter((tool) => host.builtinTools.has(tool))
            .map((tool) => tool.name),
        );
        const emitDelegateEnvelope = (envelope: AgentEventEnvelope) => {
          host.noteDelegationActivity(record, envelope);
          host.onEvent(envelope);
        };
        const scopedTools = scopeDelegateToolsForRun(
          host,
          tools,
          definition,
          delegationId,
          worktreeKey,
          applyInstructions,
          {
            parentToolCallId: toolCallId,
            builtinToolNames,
            emitDelegateEvent: emitDelegateEnvelope,
          },
        );
        subagentRun = new SubagentRun({
          definition,
          sessionId: host.sessionId,
          turnId: host.getTurnId(),
          parentToolCallId: toolCallId,
          delegationId: record.delegationId,
          scratchDir: host.scratchDir,
          task,
          provider,
          infiniteProviderRetry: host.infiniteProviderRetry,
          thinkingLevel,
          fallbackModels: (definition.fallbackModels ?? []).map((pin) => ({
            key: subagentModelKey(pin),
            provider: host.subagentProviders[subagentModelKey(pin)],
          })),
          inheritedThinkingLevel: host.thinkingLevel,
          onModelChange: (next, level) => {
            record.modelId = next.modelId;
            record.thinkingLevel = level;
            host.delegationChains.retarget(record.delegateSessionId, {
              modelKey: host.delegationModelKeyFor(next),
              modelId: next.modelId,
            });
            host.publishDelegationSettlement(record);
          },
          systemPrompt: composeSubagentSystemPrompt({
            definition,
            guidance: buildSubagentGuidance(host, definition),
            toolNames: declaredToolNames,
          }),
          tools: scopedTools,
          beforeToolCall: async (context) => {
            await host.preparePathToolCall(
              context,
              applyInstructions,
              builtinToolNames,
            );
            return undefined;
          },
          onEvent: emitDelegateEnvelope,
          resolveToolOutcome: (context) => host.resolveOwnToolOutcome(context),
          signal: abortSignal,
          ...(initialMessages ? { initialMessages } : {}),
        });
      } catch {
        record.reportDelivered = true;
        if (worktreeKey) {
          void host.settleDelegateWorktree(worktreeKey, false, delegationId);
        }
        await host.finishDelegation(record, {
          agentName: definition.name,
          modelId: provider.modelId,
          thinkingLevel,
          status: "failed",
          report: "",
          turns: 0,
          toolCalls: 0,
          error: {
            code: "SUBAGENT_INITIALIZATION_FAILED",
            message: "The subagent runtime could not be initialized.",
          },
        });
        return subagentToolError(
          host,
          toolCallId,
          `Could not initialize the ${definition.name} subagent. No work was started.`,
        );
      }

      let runPromise: Promise<SubagentRunResult>;
      try {
        runPromise = subagentRun.run();
      } catch (error) {
        runPromise = Promise.reject(error);
      }
      void runPromise
        .then((result) => {
          if (result.status === "completed") pool.recordSuccess();
          else if (isRateLimitSignal(result.error)) pool.recordRateLimit();
          return host.finishDelegation(record, result);
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : "unknown error";
          if (isRateLimitSignal({ message })) pool.recordRateLimit();
          void host.finishDelegation(record, {
            agentName: definition.name,
            modelId: provider.modelId,
            thinkingLevel,
            status: "failed",
            report: "",
            turns: 0,
            toolCalls: 0,
            error: {
              code: "UNEXPECTED_DELEGATION_REJECTION",
              message,
            },
          });
        });

      const label =
        isRecord(params) && typeof params.description === "string"
          ? params.description.trim()
          : "";
      return {
        content: [
          {
            type: "text",
            text: `Delegation ${delegationId} started: the ${definition.name} subagent is working in the background${label ? ` (${label})` : ""}. Continue your own independent work, then call TaskWait with this delegationId to converge, or TaskStop to stop it.`,
          },
        ],
        details: {
          delegationId,
          agent: definition.name,
          status: "running",
          startedAt,
          modelId: provider.modelId,
          thinkingLevel,
          ...(resumedChain ? { resumedFrom: resume } : {}),
        },
      };
    },
  };
}

/** `TaskWait`: converge on running delegations (ADR 0089). */
export function buildSubagentWaitTool(
  host: DelegationToolsBuilderHost,
): AgentTool {
  return {
    name: SUBAGENT_WAIT_TOOL_NAME,
    label: "Task Wait",
    description:
      'Wait for one or more subagents started by Task and return their reports. `delegationIds` defaults to every running subagent; use mode "any" with `minCompleted` to converge as soon as the first (or first N) finish. Settled delegations return immediately, so re-reading a report by id is cheap. New user input interrupts the wait without canceling delegates; handle it before waiting again. A wait timeout is not a failure: unfinished delegates keep working and the runtime delivers their reports when they finish.',
    parameters: Type.Object({
      delegationIds: Type.Optional(
        Type.Array(
          Type.String({ description: "Delegation ids returned by Task." }),
          { description: "Defaults to all running subagents." },
        ),
      ),
      mode: Type.Optional(
        Type.Union([Type.Literal("all"), Type.Literal("any")], {
          description:
            "Wait for every target (all) or the first to finish (any).",
        }),
      ),
      minCompleted: Type.Optional(
        Type.Number({
          minimum: 1,
          description:
            'With mode "any": wait until at least this many finished.',
        }),
      ),
      timeoutSeconds: Type.Optional(
        Type.Number({
          minimum: 1,
          maximum: TASKWAIT_MAX_TIMEOUT_SECONDS,
          description: `Max seconds to wait; defaults to ${TASKWAIT_DEFAULT_TIMEOUT_SECONDS}.`,
        }),
      ),
    }),
    executionMode: "sequential",
    execute: async (_toolCallId, params, signal) => {
      const ids =
        isRecord(params) && Array.isArray(params.delegationIds)
          ? params.delegationIds.map(String)
          : [];
      const mode = isRecord(params) && params.mode === "any" ? "any" : "all";
      const minCompleted =
        isRecord(params) && typeof params.minCompleted === "number"
          ? Math.max(1, Math.floor(params.minCompleted))
          : 1;
      const timeoutSeconds =
        isRecord(params) && typeof params.timeoutSeconds === "number"
          ? Math.min(
              Math.max(1, Math.floor(params.timeoutSeconds)),
              TASKWAIT_MAX_TIMEOUT_SECONDS,
            )
          : TASKWAIT_DEFAULT_TIMEOUT_SECONDS;

      const targets = ids.length
        ? ids
            .map((id) => host.delegations.get(id))
            .filter(
              (record): record is DelegationRecord => record !== undefined,
            )
        : host.delegations.running();
      if (targets.length === 0) {
        const text = ids.length
          ? "None of the requested delegation ids exist in this session. Call TaskList to see them."
          : "No subagents are currently running.";
        return {
          content: [{ type: "text", text }],
          details: { delegations: [] },
        };
      }
      const unknownIds = ids.filter((id) => !host.delegations.has(id));
      const targetCompleted =
        mode === "all"
          ? targets.length
          : Math.min(Math.max(minCompleted, 1), targets.length);
      const deadline = Date.now() + timeoutSeconds * 1000;
      host.beginDelegationWait(targets);
      const waitAbort = new AbortController();
      host.setSteeringWaitAbort(waitAbort);
      let timedOut = false;
      try {
        if (!host.getPendingSteeringSize()) {
          timedOut = await waitForDelegations(
            targets,
            targetCompleted,
            deadline,
            signal
              ? AbortSignal.any([signal, waitAbort.signal])
              : waitAbort.signal,
          );
        }
      } finally {
        if (host.getSteeringWaitAbort() === waitAbort) {
          host.setSteeringWaitAbort(undefined);
        }
        host.endDelegationWait();
      }
      const interrupted =
        host.getPendingSteeringSize() > 0 &&
        !signal?.aborted &&
        !host.getRunCancelled() &&
        !host.getDisposed() &&
        !host.getTurnHadError();
      const results = targets.map((record) => ({
        delegationId: record.delegationId,
        agent: record.agentName,
        status: record.status,
        modelId: record.modelId,
        thinkingLevel: record.thinkingLevel,
        startedAt: record.startedAt,
        ...(record.completedAt ? { completedAt: record.completedAt } : {}),
        ...(record.result?.error ? { error: record.result.error } : {}),
        ...(record.result?.scratchReportPath
          ? { scratchReportPath: record.result.scratchReportPath }
          : {}),
        report:
          record.status === "running"
            ? formatDelegationHeartbeat(record)
            : (record.result?.report ?? `(${record.status} without a report)`),
      }));
      const note = interrupted
        ? "Interrupted by new user input. Unfinished subagents keep working; handle the user's message before waiting again."
        : timedOut
          ? `Still running after ${timeoutSeconds}s: ${results.filter((r) => r.status !== "running").length}/${targets.length} finished. This is not a failure — unfinished delegates keep working and the runtime will deliver their reports when they finish. Call TaskStop only to cancel.\n${targets
              .filter((record) => record.status === "running")
              .map(formatDelegationHeartbeat)
              .join("\n")}`
          : mode === "any"
            ? `Converged after ${results.filter((r) => r.status !== "running").length} of ${targets.length} finished.`
            : undefined;
      const unknownNote =
        unknownIds.length > 0
          ? `Unknown delegation ids (not found in this session): ${unknownIds.join(", ")}.`
          : undefined;
      const formatted = formatDelegationResults(
        results,
        [note, unknownNote].filter(Boolean).join("\n") || undefined,
      );
      for (const record of targets) {
        if (
          record.status !== "running" &&
          formatted.includedDelegationIds.has(record.delegationId)
        ) {
          record.reportDelivered = true;
        }
      }
      return {
        content: [{ type: "text", text: formatted.text }],
        details: {
          status: interrupted ? "interrupted" : timedOut ? "timeout" : "completed",
          ...(unknownIds.length ? { unknownIds } : {}),
          delegations: results,
        },
      };
    },
  };
}

/** Shared cancellation path for TaskStop and explicit desktop controls. */
export async function stopRunningSubagents(
  delegations: DelegationRegistry,
  ids: string[] = [],
) {
  const targets = ids.length
    ? [...new Set(ids)]
        .map((id) => delegations.get(id))
        .filter(
          (record): record is DelegationRecord =>
            record !== undefined && record.status === "running",
        )
    : delegations.running();
  for (const record of targets) {
    record.stopRequested = true;
    record.abort();
  }
  let stopTimeout: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(targets.map((record) => record.completion)),
    new Promise<void>((resolve) => {
      stopTimeout = setTimeout(resolve, 5_000);
    }),
  ]);
  if (stopTimeout !== undefined) clearTimeout(stopTimeout);
  const pending = targets.filter((record) => record.status === "running");
  const stopped = targets.filter((record) => record.status === "stopped");
  const settled = targets.filter(
    (record) => record.status !== "running" && record.status !== "stopped",
  );
  const text =
    targets.length === 0
      ? "No matching running subagents to stop."
      : pending.length > 0
        ? `Cancellation requested for ${targets.length} subagent${targets.length === 1 ? "" : "s"}; ${pending.length} have not confirmed termination and remain running.`
        : settled.length > 0
          ? `Cancellation settled for ${targets.length} subagent${targets.length === 1 ? "" : "s"}: ${stopped.length} stopped and ${settled.length} had already finished.`
          : `Stopped ${stopped.length} subagent${stopped.length === 1 ? "" : "s"}.`;
  return {
    content: [{ type: "text" as const, text }],
    details: {
      stopped: stopped.map(delegationSummary),
      ...(pending.length > 0
        ? { stopPending: pending.map(delegationSummary) }
        : {}),
      ...(settled.length > 0 ? { settled: settled.map(delegationSummary) } : {}),
    },
  };
}
