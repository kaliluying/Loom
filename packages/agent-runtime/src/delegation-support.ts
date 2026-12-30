import type { AsyncLocalStorage } from "node:async_hooks";
import type {
  AgentMessage,
  AgentTool,
  AgentToolResult,
  AfterToolCallContext,
  BeforeToolCallContext,
} from "@earendil-works/pi-agent-core";
import {
  DEFAULT_SUBAGENT_PERMISSION,
  OAUTH_AUTH_KIND,
  resolveSubagentToolNames,
  subagentModelKey,
  type AgentEventEnvelope,
  type CommandShellOption,
  type SessionThinkingLevel,
  type SubagentDefinition,
  type UiMessage,
} from "@loom/shared";
import { isRecord } from "./agent-messages.js";
import {
  CODEMODE_EXCLUDED_TOOLS,
  CODEMODE_TOOL_NAME,
  createCodemodeTool,
} from "./codemode-tool.js";
import { contextBudgetLimitsFor } from "./context-budget.js";
import type { DelegationChainRegistry } from "./delegation-chain.js";
import {
  originalTaskFromTranscript,
  seedDelegateMessages,
  selectChainRows,
  type DelegationChain,
} from "./delegation-history.js";
import type {
  DelegationRecord,
  DelegationRegistry,
} from "./delegation-registry.js";
import type { RuntimeHost } from "./host-client.js";
import {
  SKILL_TOOL_NAME,
  pluginSkillsPrompt,
  type PluginSkillDef,
} from "./plugin-skills-prompt.js";
import type { ProjectInstructions } from "./project-instructions.js";
import { projectInstructionsPrompt } from "./project-instructions-prompt.js";
import {
  buildProviderModel,
  type RuntimeProviderConfig,
} from "./provider-binding.js";
import type { SubagentRunResult, SubagentToolOutcome } from "./subagent.js";
import type { AdaptiveSubagentPool } from "./subagent-concurrency-pool.js";
import {
  commandShellGuidance,
  formatScratchDirForShell,
  shellScratchVariable,
} from "./tool-call-shaping.js";

/** Runtime state and callbacks needed to build Task, TaskWait, and TaskStop orchestration. */
export type DelegationToolsBuilderHost = {
  readonly sessionId: string;
  readonly host: RuntimeHost;
  readonly hostTaskLeases: boolean;
  readonly workspaceRoot: string | undefined;
  readonly scratchDir: string | undefined;
  readonly commandShell: CommandShellOption;
  readonly pluginSkills: PluginSkillDef[];
  readonly subagents: SubagentDefinition[];
  readonly provider: RuntimeProviderConfig;
  readonly thinkingLevel: SessionThinkingLevel;
  readonly infiniteProviderRetry: boolean;
  readonly subagentProviders: Record<string, RuntimeProviderConfig>;
  readonly subagentModelKeys: Set<string>;
  readonly toolCatalog: Map<string, AgentTool>;
  readonly builtinTools: WeakSet<AgentTool>;
  readonly delegations: DelegationRegistry;
  readonly subagentPool?: AdaptiveSubagentPool;
  readonly delegationChains: DelegationChainRegistry;
  readonly transcriptHistory: UiMessage[];
  readonly failedHostToolCalls: Set<string>;
  readonly mutationOwners: Map<string, string>;
  readonly instructionExecution: AsyncLocalStorage<
    (instructions: ProjectInstructions | undefined) => void
  >;
  getProjectInstructions(): ProjectInstructions | null | undefined;
  getSubagentOverrideProviders(): Record<string, RuntimeProviderConfig>;
  getDisposed(): boolean;
  getRunCancelled(): boolean;
  getTurnHadError(): boolean;
  getTurnId(): string | undefined;
  getTurnEpoch(): number;
  getPendingSteeringSize(): number;
  getSteeringWaitAbort(): AbortController | undefined;
  setSteeringWaitAbort(controller: AbortController | undefined): void;
  subagentProvider(definition: SubagentDefinition): RuntimeProviderConfig | undefined;
  isSessionModelOverride(key: string): boolean;
  isDefinitionPinOverride(definition: SubagentDefinition, key: string): boolean;
  availableSubagentModelKeys(): string[];
  delegationModelKeyFor(provider: RuntimeProviderConfig): string | undefined;
  isToolAllowedInMode(name: string): boolean;
  preparePathToolCall(
    context: BeforeToolCallContext,
    apply?: (instructions: ProjectInstructions | undefined) => void,
    builtinToolNames?: ReadonlySet<string>,
  ): Promise<void>;
  resolveOwnToolOutcome(
    context: AfterToolCallContext,
  ): SubagentToolOutcome | undefined;
  onEvent(envelope: AgentEventEnvelope): void;
  noteDelegationActivity(record: DelegationRecord, envelope: AgentEventEnvelope): void;
  publishDelegationSettlement(record: DelegationRecord): void;
  finishDelegation(record: DelegationRecord, result: SubagentRunResult): Promise<void>;
  settleDelegateWorktree(
    worktreeKey: string,
    merge: boolean,
    delegationId: string,
  ): Promise<string>;
  beginDelegationWait(targets: DelegationRecord[]): void;
  endDelegationWait(): void;
};

/**
 * On-demand model resolution for Task-time model overrides. Asks Electron
 * main to authorize and resolve a `providerId/modelId` key outside the
 * opted-in launch catalog. Grants live in a separate cache so they cannot
 * rewrite definition pins or change launch-time reuse matching. Each new
 * parent turn replaces the cache so revoked grants must be authorized again.
 */
export async function resolveSubagentModelOnDemand(
  host: DelegationToolsBuilderHost,
  key: string,
): Promise<RuntimeProviderConfig | undefined> {
  const grants = host.getSubagentOverrideProviders();
  const cached = grants[key];
  if (cached) return cached;
  try {
    const result = await host.host.call("provider.resolveSubagentModel", { key });
    // A late response cannot authorize work in a newer turn or after disposal.
    if (host.getDisposed() || grants !== host.getSubagentOverrideProviders()) {
      return undefined;
    }
    if (result && typeof result === "object" && "modelId" in result) {
      const provider = result as RuntimeProviderConfig;
      const pinned = host.subagentProviders[key];
      if (pinned && pinned.id !== provider.id) {
        // Another account's opt-in must use its exact provider-id key.
        return undefined;
      }
      // Vendor-account (OAuth) providers need a resolveAuth callback so
      // pi-ai can obtain short-lived credentials per request. The JSON-RPC
      // result does not carry the callback, so we attach one that calls
      // back to Electron main — the same pattern sidecar.ts uses at launch.
      if (provider.authKind === OAUTH_AUTH_KIND) {
        provider.resolveAuth = () =>
          host.host.call("provider.resolveAuth", {
            sessionId: host.sessionId,
            providerId: provider.id,
          }) as ReturnType<NonNullable<RuntimeProviderConfig["resolveAuth"]>>;
      }
      grants[key] = provider;
      return provider;
    }
  } catch {
    // Host does not support on-demand resolution or the key is invalid.
  }
  return undefined;
}

/**
 * Session facts a delegate needs and cannot discover: the shell dialect, the
 * scratch directory, and the project's own instruction chain. The parent's
 * collaboration rules are deliberately left out — a delegate has no user to
 * talk to, and its report format is set by `composeSubagentSystemPrompt`.
 */
export function buildSubagentGuidance(
  host: DelegationToolsBuilderHost,
  definition: SubagentDefinition,
  instructions: ProjectInstructions | null | undefined = host.getProjectInstructions(),
): string[] {
  const tools = new Set(
    resolveSubagentToolNames(definition, [...host.toolCatalog.keys()]),
  );
  const blocks: string[] = [];
  if (tools.has("Read") || tools.has("Grep") || tools.has("Glob")) {
    blocks.push(
      'Searching and reading: prefer Read, Grep, and Glob over shell text utilities. Read accepts only an existing regular text file, never a directory. If a file name is uncertain or a directory must be listed, use Glob when it is available; otherwise use a bounded available search or listing tool instead of guessing a file name or reading the directory. Scope every call — Grep takes a file-or-directory `path` plus `include`, `outputMode`, and `headLimit`; Glob takes a directory `path` and `limit`; Read takes `offset` and `limit` and always reports `totalLines`; use Grep to locate content in large files before reading a targeted range. Use `outputMode: "filesWithMatches"` or `"count"` when contents are not needed. Grep uses the system\'s `rg` when installed and an in-process searcher otherwise — call Grep rather than shelling out to `rg`. Your context is finite too: an unscoped search over the whole workspace costs the tokens you need to finish.',
    );
  }
  if (tools.has("Edit") || tools.has("Write")) {
    blocks.push(
      "Editing: use Edit for one small unique replacement and Write for a coherent whole-file rewrite. Treat a failed edit as stale content — Read the file once, regenerate the change, and if it fails again report the exact mismatch instead of looping. Never write a file the task did not ask you to change; another agent may be working in the same tree.",
    );
  }
  if (tools.has("Bash")) {
    blocks.push(commandShellGuidance(host.commandShell, host.scratchDir));
  }
  if (host.scratchDir && (tools.has("Bash") || tools.has("Write"))) {
    blocks.push(
      `Write temporary and intermediate files into the session scratch directory \`${formatScratchDirForShell(host.commandShell, host.scratchDir)}\` (in Bash: ${shellScratchVariable(host.commandShell)}) using absolute paths, never into the workspace.`,
    );
  }
  if (tools.has(SKILL_TOOL_NAME)) {
    const skillsPrompt = pluginSkillsPrompt(host.pluginSkills);
    if (skillsPrompt) blocks.push(skillsPrompt);
  }
  const projectPrompt = projectInstructionsPrompt(instructions ?? undefined);
  if (projectPrompt) blocks.push(projectPrompt);
  return blocks;
}

/**
 * A `Task` call that never reached a delegate. pi ignores an `isError` field
 * on a tool result — only a thrown error or `afterToolCall` marks one — so
 * the failure is registered the same way host tool failures are, and throwing
 * is avoided to keep the explanation in the result the model reads.
 */
export function subagentToolError(
  host: DelegationToolsBuilderHost,
  toolCallId: string,
  text: string,
): AgentToolResult<unknown> {
  host.failedHostToolCalls.add(toolCallId);
  return {
    content: [{ type: "text", text }],
    details: { error: text },
  };
}

/** Every delegation still working; a resume of one is a queueing attempt. */
export function runningDelegationIds(host: DelegationToolsBuilderHost): Set<string> {
  return new Set(
    host.delegations.running().map((record) => record.delegationId),
  );
}

/**
 * Resolve a `Task.resume` id to its chain, or fail with a message that tells
 * the model how to proceed (ADR 0276). The parent only ever sees
 * `delegationId`; the chain identity behind it stays internal.
 */
export function resolveResumeChain(
  host: DelegationToolsBuilderHost,
  resume: string,
  agentName: string,
): { ok: true; chain: DelegationChain } | { ok: false; message: string } {
  const lookup = host.delegationChains.resolveResume({
    resume,
    agentName,
    runningDelegationIds: runningDelegationIds(host),
  });
  if (lookup.ok) return lookup;
  const error = lookup.error;
  switch (error.kind) {
    case "unknown":
      return {
        ok: false,
        message: host.delegationChains.unknownResumeError(
          resume,
          host.delegationChains.resumableList({
            runningDelegationIds: runningDelegationIds(host),
          }),
        ),
      };
    case "running":
      return {
        ok: false,
        message: `Delegation ${error.delegationId} is still running. Call TaskWait to converge with it first, or start a new delegation. Resuming a running delegation is not queued.`,
      };
    case "not-resumable":
      return {
        ok: false,
        message:
          error.status === "interrupted"
            ? `Delegation ${resume} was interrupted — the app closed while it worked — so there is nothing to continue. Start a new delegation instead.`
            : `Delegation ${resume} ended as "${error.status}" and cannot be resumed. Only completed or failed delegations continue; start a new delegation instead.`,
      };
    case "agent-mismatch":
      return {
        ok: false,
        message: `Delegation ${resume} belongs to the ${error.expected} subagent, not ${error.actual}. Resume it with the matching agent name, or start a new delegation.`,
      };
    case "over-budget":
      return {
        ok: false,
        message: `Delegation ${resume} has read too much to resume cheaply. Start a new delegation and point it at the specific files it should re-read.`,
      };
  }
}

/**
 * The binding a resumed run keeps (ADR 0279 §4). A live chain records the
 * `providerId/modelId` key it resolved, which is preferred here; a chain
 * rebuilt from the transcript only knows the model id. Both paths are limited
 * to this definition's pins, session inheritance, and current override grants.
 */
export async function resumedChainProvider(
  host: DelegationToolsBuilderHost,
  chain: DelegationChain,
  definition: SubagentDefinition,
): Promise<RuntimeProviderConfig | undefined> {
  const modelId = chain.latestModelId?.trim().toLowerCase();
  if (!modelId) return undefined;
  const keys = new Set(host.availableSubagentModelKeys());
  if (definition.model) keys.add(subagentModelKey(definition.model));
  for (const pin of definition.fallbackModels ?? []) {
    keys.add(subagentModelKey(pin));
  }
  const overrides = host.getSubagentOverrideProviders();
  const binding = (key: string) =>
    keys.has(key) ? host.subagentProviders[key] ?? overrides[key] : undefined;
  const matches = (candidate: RuntimeProviderConfig | undefined) =>
    candidate?.modelId.trim().toLowerCase() === modelId;
  if (chain.latestModelKey) {
    const keyed =
      binding(chain.latestModelKey) ??
      (await resolveSubagentModelOnDemand(host, chain.latestModelKey));
    // A known binding must not silently become a different account with the
    // same model id after its grant disappears.
    return matches(keyed) ? keyed : undefined;
  }
  return [
    host.subagentProvider(definition),
    host.provider,
    ...[...keys].map(binding),
  ].find(matches);
}

/**
 * Rebuild the delegate's prior conversation from its transcript rows. The
 * rows carry `parentToolCallId` for exactly the chain's `Task` calls, so the
 * replay never picks up the parent's own rows or a sibling delegate's.
 */
export function seedResumedDelegate(
  host: DelegationToolsBuilderHost,
  chain: DelegationChain,
  provider: RuntimeProviderConfig,
): AgentMessage[] | undefined {
  const originalTask =
    chain.originalTask ??
    originalTaskFromTranscript(host.transcriptHistory, chain);
  if (!originalTask) return undefined;
  const rows = selectChainRows(host.transcriptHistory, chain);
  if (rows.length === 0) return undefined;
  // The seed is truncated against the delegate's own budget (ADR 0299 §7),
  // derived from the same model the resumed run will use, so the first
  // request fits the window instead of overflowing on arrival.
  const model = buildProviderModel(provider);
  return seedDelegateMessages({
    originalTask,
    rows,
    provider,
    model,
    budget: contextBudgetLimitsFor(model),
  });
}

/**
 * Only inside an isolated session, and only for delegates that can edit
 * files (Write/Edit); Bash-only and read-only delegates share the session
 * worktree (ADR 0329, Q11).
 */
export function delegateNeedsWorktree(
  workspaceRoot: string | undefined,
  toolNames: readonly string[],
): boolean {
  return (
    workspaceRoot !== undefined &&
    toolNames.some((name) => name === "Write" || name === "Edit")
  );
}

/** Wrap a delegate's tools with its permission and mutation-recovery scope. */
export function scopeDelegateToolsForRun(
  host: DelegationToolsBuilderHost,
  tools: AgentTool[],
  definition: SubagentDefinition,
  mutationOwner: string,
  worktreeKeyOrApply?:
    | string
    | ((instructions: ProjectInstructions | undefined) => void),
  applyInstructions?: (instructions: ProjectInstructions | undefined) => void,
  delegateCodemode?: {
    parentToolCallId: string;
    builtinToolNames: ReadonlySet<string>;
    emitDelegateEvent: (envelope: AgentEventEnvelope) => void;
  },
): AgentTool[] {
  const worktreeKey =
    typeof worktreeKeyOrApply === "string" ? worktreeKeyOrApply : undefined;
  const apply =
    typeof worktreeKeyOrApply === "function"
      ? worktreeKeyOrApply
      : applyInstructions;
  const scope = definition.permission ?? DEFAULT_SUBAGENT_PERMISSION;
  const scopedRegular: AgentTool[] = tools
    .filter((tool) => tool.name !== CODEMODE_TOOL_NAME)
    .map((tool) => ({
      ...tool,
      execute: async (toolCallId, args, signal, onUpdate) => {
        host.mutationOwners.set(toolCallId, mutationOwner);
        if (scope !== DEFAULT_SUBAGENT_PERMISSION) {
          host.delegations.setPermissionScope(toolCallId, scope);
        }
        if (worktreeKey) host.delegations.setWorktree(toolCallId, worktreeKey);
        try {
          return await host.instructionExecution.run(
            apply ?? (() => undefined),
            () => tool.execute(toolCallId, args, signal, onUpdate),
          );
        } finally {
          host.delegations.clearPermissionScope(toolCallId);
          host.delegations.clearWorktree(toolCallId);
          host.mutationOwners.delete(toolCallId);
        }
      },
    }));
  if (!tools.some((tool) => tool.name === CODEMODE_TOOL_NAME)) {
    return scopedRegular;
  }
  const delegateStore = new Map<string, unknown>();
  const scopedCodemode = createCodemodeTool({
    getCallableTools: () =>
      scopedRegular.filter(
        (entry) =>
          !CODEMODE_EXCLUDED_TOOLS.has(entry.name) &&
          host.isToolAllowedInMode(entry.name),
      ),
    isToolAllowedInMode: (name) => host.isToolAllowedInMode(name),
    prepareToolCall: async (tool, nestedCallId, args) => {
      if (!delegateCodemode) return;
      await host.preparePathToolCall(
        {
          toolCall: {
            type: "toolCall",
            id: nestedCallId,
            name: tool.name,
            arguments: isRecord(args) ? args : {},
          },
          assistantMessage: {
            role: "assistant",
            content: [],
            timestamp: Date.now(),
          } as never,
          args,
          context: { systemPrompt: "", messages: [], tools: scopedRegular },
        } as BeforeToolCallContext,
        apply,
        delegateCodemode.builtinToolNames,
      );
    },
    emitNestedEvent: (event, nestedParentToolCallId) => {
      delegateCodemode?.emitDelegateEvent({
        sessionId: host.sessionId,
        turnId: host.getTurnId(),
        ts: Date.now(),
        parentToolCallId: delegateCodemode.parentToolCallId,
        nestedParentToolCallId,
        agentName: definition.name,
        event,
      });
    },
    store: delegateStore,
  });
  return [...scopedRegular, scopedCodemode];
}
