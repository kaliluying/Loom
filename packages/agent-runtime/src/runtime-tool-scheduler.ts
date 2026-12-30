import type {
  Agent,
  AgentTool,
  BeforeToolCallContext,
} from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  MAX_ASK_TOOL_QUESTION_CHARS,
  askToolOptionLabel,
  isAskToolQuestionWithinLimit,
  normalizeAskToolOption,
  proposalKindForMode,
  type AgentEventEnvelope,
  type AskToolQuestion,
  type AskToolRequest,
  type AskToolResolution,
  type Mode,
} from "@loom/shared";
import { isRecord } from "./agent-messages.js";
import { createCodemodeTool, CODEMODE_EXCLUDED_TOOLS, CODEMODE_TOOL_NAME } from "./codemode-tool.js";
import type { DelegationRegistry } from "./delegation-registry.js";
import {
  restoredToolActivation,
  syncToolActivation,
  toolDeclarationPolicy,
  type ToolDeclarationPolicy,
} from "./fixed-tool-declarations.js";
import type { RuntimeHost } from "./host-client.js";
import { resolveMcpToolSelection } from "./mcp-tool-selection.js";
import { modeToolDenial, retainModeToolDeclaration, withModeExecutionGuard } from "./mode-tool-access.js";
import type { ProjectInstructions } from "./project-instructions.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { safeJson } from "./runtime-helpers.js";
import type { PluginToolDef } from "./runtime-match.js";
import type { RuntimePrompt } from "./runtime-prompt.js";
import { getCurrentTools } from "@earendil-works/pi-ai";
import { CONTEXT_COMPACTION_TOOL_NAME } from "./compaction-policy.js";
import { modeTransitionToolNames, submitToolNames } from "./proposal-tools.js";
import {
  SUBAGENT_LIST_TOOL_NAME,
  SUBAGENT_STOP_TOOL_NAME,
  SUBAGENT_TOOL_NAME,
  SUBAGENT_WAIT_TOOL_NAME,
} from "./subagent.js";
import {
  READ_ONLY_CORE_TOOLS,
  normalizeToolParams,
  requireAliasedParams,
} from "./tool-call-shaping.js";
import {
  ASK_TOOL_NAME,
  AGENT_CORE_TOOL_NAMES,
  CHAT_CORE_TOOL_NAMES,
  MAX_ON_DEMAND_TOOL_PROMPT_ENTRIES,
  MAX_TOOL_SEARCH_RESULT_NAMES,
  PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS,
  PATH_SCOPED_INSTRUCTION_TOOLS,
  pathInstructionScope,
  type PathInstructionResolution,
  type ToolCatalogEntry,
} from "./tool-catalog.js";
import { toolExecutionMode, withDynamicTaskExecutionMode } from "./tool-execution-policy.js";
import { withExplicitRequired } from "./tool-schema.js";
import {
  TOOL_SEARCH_NAME,
  isMissingToolResultPlaceholder,
  toolSearchActivatedNames,
} from "./tool-search-markers.js";

/**
 * Host contract for tool catalog management, declaration policy, deferred
 * tool activation/search, path locking, batch delegation ordering, and
 * path-scoped instructions.
 *
 * Explicit extension boundary for Ticket 11's path-level RWLock DAG scheduler.
 */
export interface RuntimeToolSchedulerHost {
  readonly sessionId: string;
  readonly host: RuntimeHost;
  readonly agent: Agent;
  readonly mode: Mode;
  readonly model: Model<Api>;
  readonly provider: RuntimeProviderConfig;
  readonly pluginTools: PluginToolDef[];
  readonly delegations: DelegationRegistry;
  readonly mutationOwners: Map<string, string>;
  readonly builtinTools: WeakSet<AgentTool>;
  readonly preparedPathToolArgs: WeakMap<object, unknown>;
  readonly codemodeStore: Map<string, unknown>;
  readonly pathInstructionClaims: Map<string, Promise<PathInstructionResolution>>;
  readonly pendingAskTools: Map<
    string,
    {
      request: AskToolRequest;
      resolve: (answers: Array<string[] | null>) => void;
    }
  >;
  readonly projectPath: string | undefined;
  readonly baseProjectInstructions: ProjectInstructions | undefined;
  projectInstructions: ProjectInstructions | undefined;
  isTaskReadOnly?: (agentName: string) => boolean;
  toolCatalog: Map<string, AgentTool>;
  deferredToolNames: Set<string>;
  activeDeferredToolNames: Set<string>;
  declarationPolicy: ToolDeclarationPolicy | undefined;
  trackToolActivation: boolean;
  activationHydrated: boolean;
  buildToolDefinitions(): AgentTool[];
  composeSystemPrompt(): string;
  setAgentSystemPrompt(prompt: string): void;
  setAgentTools(tools: AgentTool[]): void;
  liveSessionContext(): { messages: import("@earendil-works/pi-agent-core").AgentMessage[] };
  extensionToolCall(context: BeforeToolCallContext): Promise<{ block?: boolean; reason?: string } | undefined>;
  emit(
    event: AgentEventEnvelope["event"],
    turnId?: string,
    timestamp?: number,
    options?: { nestedParentToolCallId?: string },
  ): void;
  isToolAllowedInMode(name: string): boolean;
  isPlanSafePluginTool(name: string): boolean;
  isCoreTool(name: string): boolean;
  activeTools(): AgentTool[];
  compactToolDescription(description: string): string;
  toolCatalogDescription(tool: AgentTool): string;
  buildToolSearchTool(): AgentTool;
  refreshToolDeclarationPolicy(): void;
  findDeferredTools(query: string): string[];
  activateDeferredTools(names: readonly string[]): string[];
  restoreDeferredToolsFromContext(): void;
  waitForBatchWritableDelegations(toolCallId: string, signal?: AbortSignal): Promise<void>;
  preparePathToolCall(
    context: BeforeToolCallContext,
    apply?: (instructions: ProjectInstructions | undefined) => void,
    builtinToolNames?: ReadonlySet<string>,
  ): Promise<void>;
  loadPathInstructions(
    toolName: string,
    params: unknown,
    apply?: (instructions: ProjectInstructions | undefined) => void,
  ): Promise<void>;
  applyProjectInstructions(resolved: ProjectInstructions | undefined): void;
}

export function rebuildToolCatalog(host: RuntimeToolSchedulerHost): void {
  const catalog = new Map<string, AgentTool>();
  for (const tool of host.buildToolDefinitions()) {
    if (!host.isToolAllowedInMode(tool.name) && !retainModeToolDeclaration(tool.name)) continue;
    // The execution mode is decided here, in one place, so no tool can grow
    // an accidental parallel batch: unknown tools remain sequential.
    // pi runs a whole batch sequentially when it holds one sequential tool;
    // the batch-level policy also keeps Task mixed with file reads behind
    // the delegate completion boundary.
    // The provider-facing schema is settled here too, at the single origin of
    // every tool, so the session agent and a delegated `Task` run send the
    // same declaration (#864).
    const builtin = host.builtinTools.has(tool);
    const catalogTool = withDynamicTaskExecutionMode(
      withModeExecutionGuard(
        withExplicitRequired({
          ...tool,
          executionMode: builtin ? toolExecutionMode(tool.name) : "sequential",
        }),
        () => host.isToolAllowedInMode(tool.name) ? undefined : modeToolDenial(tool.name, host.mode),
      ),
      () => host.agent?.state.messages.at(-1),
      { isTaskReadOnly: (agentName) => host.isTaskReadOnly?.(agentName) ?? false },
    );
    if (builtin) host.builtinTools.add(catalogTool);
    catalog.set(tool.name, catalogTool);
  }
  host.toolCatalog = catalog;
  const codemodeTool = withModeExecutionGuard(
    withExplicitRequired({
      ...createCodemodeTool({
        getCallableTools: () =>
          [...host.toolCatalog.values()].filter(
            (entry) =>
              !CODEMODE_EXCLUDED_TOOLS.has(entry.name) &&
              host.isToolAllowedInMode(entry.name),
          ),
        isToolAllowedInMode: (name) => host.isToolAllowedInMode(name),
        prepareToolCall: async (tool, nestedCallId, args) => {
          const assistantMessage = host.agent?.state.messages.at(-1);
          const contextPayload = {
            toolCall: {
              type: "toolCall",
              id: nestedCallId,
              name: tool.name,
              arguments: isRecord(args) ? args : {},
            },
            assistantMessage:
              assistantMessage ??
              ({ role: "assistant", content: [], timestamp: Date.now() } as never),
            args,
            context: {
              systemPrompt: "",
              messages: host.agent?.state.messages ?? [],
              tools: host.activeTools(),
            },
          } as BeforeToolCallContext;
          if (assistantMessage) {
            const blocked = await host.extensionToolCall(contextPayload);
            if (blocked?.block) {
              throw new Error(blocked.reason || `${tool.name} was blocked by extension hook.`);
            }
          }
          await host.preparePathToolCall(contextPayload);
        },
        emitNestedEvent: (event, nestedParentToolCallId) => {
          host.emit(event, undefined, Date.now(), { nestedParentToolCallId });
        },
        store: host.codemodeStore,
      }),
      executionMode: toolExecutionMode(CODEMODE_TOOL_NAME),
    }),
    () =>
      host.isToolAllowedInMode(CODEMODE_TOOL_NAME)
        ? undefined
        : modeToolDenial(CODEMODE_TOOL_NAME, host.mode),
  );
  host.builtinTools.add(codemodeTool);
  host.toolCatalog.set(CODEMODE_TOOL_NAME, codemodeTool);
  host.deferredToolNames = new Set(
    [...host.toolCatalog.keys()].filter(
      (name) => !host.isCoreTool(name) && name !== TOOL_SEARCH_NAME,
    ),
  );
  for (const name of host.activeDeferredToolNames) {
    if (!host.deferredToolNames.has(name)) {
      host.activeDeferredToolNames.delete(name);
    }
  }
  if (host.deferredToolNames.size > 0) {
    host.toolCatalog.set(
      TOOL_SEARCH_NAME,
      withExplicitRequired({
        ...host.buildToolSearchTool(),
        executionMode: "sequential",
      }),
    );
  }
  if (host.model) host.refreshToolDeclarationPolicy();
}

export function refreshToolDeclarationPolicy(host: RuntimeToolSchedulerHost): void {
  const previous = host.declarationPolicy;
  const policy = toolDeclarationPolicy(host.model, [...host.toolCatalog.values()], host.deferredToolNames, host.composeSystemPrompt(), host.provider.id);
  if (previous && previous.key !== policy.key && host.trackToolActivation) {
    host.activeDeferredToolNames.clear();
    host.activationHydrated = true;
  }
  host.declarationPolicy = policy;
  host.trackToolActivation ||= Boolean(policy.tools || policy.fallback);
  if (policy.fallback && (previous?.key !== policy.key || previous.fallback !== policy.fallback)) {
    process.stderr.write(`[agent-runtime] fixed tool declarations unavailable (${policy.fallback}); using on-demand declarations; ToolSearch cache stability is not guaranteed.\n`);
  }
}

export function declaredTools(host: RuntimeToolSchedulerHost): AgentTool[] {
  return host.declarationPolicy?.tools ?? host.activeTools();
}

export function isPlanSafePluginTool(
  host: RuntimeToolSchedulerHost,name: string): boolean {
  return host.pluginTools.some(
    (def) =>
      def.name === name &&
      Array.isArray(def.planSafeActions) &&
      def.planSafeActions.length > 0,
  );
}

export function isToolAllowedInMode(
  host: RuntimeToolSchedulerHost,name: string): boolean {
  const kind = proposalKindForMode(host.mode);
  if (!kind) return true;
  // Contract modes are read-only: inspection tools, plan-safe plugin
  // actions (ADR 0211), and the one submit tool that belongs to this kind.
  if (host.isPlanSafePluginTool(name)) return true;
  return new Set([
    "Read",
    "Glob",
    "Grep",
    "RepoMap",
    "SymbolSearch",
    "ComputerPermissions",
    "ComputerListApps",
    "ComputerAppState",
    "BrowserPreview",
    "Bash",
    ASK_TOOL_NAME,
    CODEMODE_TOOL_NAME,
    CONTEXT_COMPACTION_TOOL_NAME,
    submitToolNames[kind],
  ]).has(name);
}

export function isCoreTool(
  host: RuntimeToolSchedulerHost,name: string): boolean {
  return (
    name === CONTEXT_COMPACTION_TOOL_NAME ||
    name === CODEMODE_TOOL_NAME ||
    retainModeToolDeclaration(name) ||
    modeTransitionToolNames.has(name) ||
    // The whole delegation lifecycle stays in the core set rather than the
    // on-demand catalog: a capability the model has to go looking for is one
    // it will not use, and delegation is worth the extra schemas per request.
    name === SUBAGENT_TOOL_NAME ||
    name === SUBAGENT_WAIT_TOOL_NAME ||
    name === SUBAGENT_LIST_TOOL_NAME ||
    name === SUBAGENT_STOP_TOOL_NAME ||
    (host.mode === "agent"
      ? AGENT_CORE_TOOL_NAMES.has(name)
      : proposalKindForMode(host.mode)
        ? new Set([
            "Read",
            "Glob",
            "Grep",
            "RepoMap",
            "SymbolSearch",
            "Bash",
            "BrowserPreview",
            ASK_TOOL_NAME,
            CODEMODE_TOOL_NAME,
          ]).has(name) || host.isPlanSafePluginTool(name)
        : CHAT_CORE_TOOL_NAMES.has(name))
  );
}

export function activeTools(host: RuntimeToolSchedulerHost): AgentTool[] {
  return [...host.toolCatalog.entries()]
    .filter(
      ([name]) =>
        host.isCoreTool(name) ||
        name === TOOL_SEARCH_NAME ||
        host.activeDeferredToolNames.has(name),
    )
    .map(([, tool]) => tool);
}

export function optionalToolsPrompt(host: RuntimeToolSchedulerHost): string {
  const entries: ToolCatalogEntry[] = [...host.deferredToolNames]
    .map((name) => host.toolCatalog.get(name))
    .filter((tool): tool is AgentTool => tool !== undefined)
    .map((tool) => ({
      name: tool.name,
      description: host.toolCatalogDescription(tool),
    }));
  if (entries.length === 0) return "";

  const visibleEntries = entries.slice(0, MAX_ON_DEMAND_TOOL_PROMPT_ENTRIES);
  const lines = visibleEntries.map(
    (entry) => `- ${entry.name}: ${host.compactToolDescription(entry.description)}`,
  );
  if (entries.length > visibleEntries.length) {
    lines.push(
      `- ... ${entries.length - visibleEntries.length} more; search by exact name or capability`,
    );
  }
  return [
    "# On-demand tools",
    `The following capabilities are available on demand. Call ${TOOL_SEARCH_NAME} with an exact tool name or a short capability description before using an on-demand tool that has not been activated. A visible schema is not activation; the tool_activation section, when present, records active names.`,
    ...lines,
  ].join("\n");
}

export function compactToolDescription(
  host: RuntimeToolSchedulerHost,description: string): string {
  const compact = description.replace(/\s+/g, " ").trim();
  return compact.length <= 120 ? compact : `${compact.slice(0, 117)}...`;
}

export function toolCatalogDescription(
  host: RuntimeToolSchedulerHost,tool: AgentTool): string {
  switch (tool.name) {
    case "BrowserPreview":
      return "Preview an HTML file in the built-in browser panel.";
    case "PluginCheck":
      return "Validate a loom plugin directory.";
    case "PluginScaffold":
      return "Create a loom plugin from a template.";
    case "PluginPack":
      return "Validate and package a loom plugin.";
    default:
      return host.compactToolDescription(tool.description);
  }
}

export function buildToolSearchTool(host: RuntimeToolSchedulerHost): AgentTool {
  return {
    name: TOOL_SEARCH_NAME,
    label: "Tool Search",
    description:
      "Find and activate an on-demand tool by exact name or capability. Use this before calling an inactive tool listed under On-demand tools, even when its schema is already visible. Activation does not bypass approval or mode restrictions.",
    parameters: Type.Object({
      query: Type.String({
        description:
          "Exact tool name or a short capability description, for example `BrowserPreview` or `validate plugin`.",
      }),
    }),
    execute: async (_toolCallId, params) => {
      const query =
        isRecord(params) && typeof params.query === "string"
          ? params.query.trim()
          : "";
      const matches = host.findDeferredTools(query);
      const activated = host.activateDeferredTools(matches);
      const available = [...host.deferredToolNames];
      const availablePreview = available.slice(0, MAX_TOOL_SEARCH_RESULT_NAMES);
      const remaining = available.length - availablePreview.length;
      const text =
        activated.length > 0
          ? `Activated on-demand tools: ${activated.join(", ")}. They are available on the next model turn.`
          : matches.length > 0
            ? `These tools are already active: ${matches.join(", ")}.`
            : `No matching on-demand tool. Available names: ${availablePreview.join(", ")}${remaining > 0 ? `, and ${remaining} more` : ""}.`;
      return {
        content: [{ type: "text", text }],
        details: {
          query,
          matches,
          activated,
          ...(activated.length > 0 ? { addedToolNames: activated } : {}),
        },
      };
    },
  };
}

export function selectedMcpTools(
  host: RuntimeToolSchedulerHost,input: string | RuntimePrompt): string[] {
  return resolveMcpToolSelection(
    typeof input === "string" ? undefined : input.mcpServerIds,
    host.pluginTools,
    name => host.toolCatalog.has(name) && host.isToolAllowedInMode(name),
    typeof input === "string" ? undefined : input.mcpToolNames,
  );
}

export function activateDeferredTools(
  host: RuntimeToolSchedulerHost,names: readonly string[]): string[] {
  const activated = names.filter(name => host.deferredToolNames.has(name)
    && !host.activeDeferredToolNames.has(name));
  for (const name of activated) host.activeDeferredToolNames.add(name);
  return activated;
}

export function findDeferredTools(
  host: RuntimeToolSchedulerHost,query: string): string[] {
  const normalizedQuery = query.toLowerCase();
  if (!normalizedQuery) return [];
  const terms = normalizedQuery.split(/[\s,;|/]+/).filter(Boolean);
  return [...host.deferredToolNames]
    .map((name) => {
      const tool = host.toolCatalog.get(name);
      const normalizedName = name.toLowerCase();
      const description = tool?.description.toLowerCase() ?? "";
      let score = 0;
      if (normalizedName === normalizedQuery) score += 10_000;
      else if (normalizedName.includes(normalizedQuery)) score += 2_000;
      for (const term of terms) {
        if (normalizedName.includes(term)) score += 300;
        if (description.includes(term)) score += 25;
      }
      return { name, score };
    })
    .filter((candidate) => candidate.score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, 4)
    .map((candidate) => candidate.name);
}

export function resetDeferredToolsForPrompt(host: RuntimeToolSchedulerHost): void {
  // Sticky activation (#1225): on-demand tools stay active for the whole
  // session instead of being reset at every prompt. A context-only restore
  // drops the activation whenever the announcing rows fall out of the window
  // (compaction, long turns), and the next direct call then fails with
  // "Tool <name> not found" at name resolution — the intermittent 0 ms
  // rejection on Windows. `rebuildToolCatalog` still prunes names that left
  // the catalog (mode switches, extension reloads), so the set cannot
  // outlive the tools it names.
  host.restoreDeferredToolsFromContext();
  host.setAgentTools(host.activeTools());
}

/**
 * Re-activates the on-demand tools whose successful activation the model
 * can still see. The context keeps every ToolSearch result that announced
 * "Activated on-demand tools: X" and every result X itself produced, so
 * starting a turn with an empty set while those rows remain leaves the
 * model calling tools that are missing from the schema (#225). Only
 * successful results count, and only for names still in the deferred
 * catalog, which `rebuildToolCatalog` already limits to the current mode.
 */

export function restoreDeferredToolsFromContext(host: RuntimeToolSchedulerHost): void {
  if (host.deferredToolNames.size === 0) return;
  if (host.trackToolActivation && host.activationHydrated) return;
  const { messages } = host.liveSessionContext();
  const restored = host.declarationPolicy && restoredToolActivation(messages, host.declarationPolicy.key);
  if (restored !== undefined) {
    host.trackToolActivation = true;
    for (const name of restored.active) {
      if (host.deferredToolNames.has(name)) host.activeDeferredToolNames.add(name);
    }
  }
  host.activationHydrated = true;
  const lastSystem = restored ? restored.replayFrom - 1 : messages.map((message) => message.role).lastIndexOf("system");
  if (!restored && lastSystem >= 0) {
    for (const tool of getCurrentTools(messages)) {
      if (host.deferredToolNames.has(tool.name)) host.activeDeferredToolNames.add(tool.name);
    }
  }
  // Legacy histories lack declarations. For current histories, only results
  // after the last declaration can represent an activation not yet declared.
  for (const message of messages.slice(lastSystem + 1)) {
    if (restored && (message.role !== "toolResult" || message.toolName !== TOOL_SEARCH_NAME)) continue;
    if (message.role !== "toolResult" || message.isError) continue;
    if (isMissingToolResultPlaceholder(message.content)) continue;
    const names =
      message.toolName === TOOL_SEARCH_NAME
        ? toolSearchActivatedNames(
            message.details,
            "addedToolNames" in message ? message.addedToolNames : undefined,
          )
        : [message.toolName];
    for (const name of names) {
      if (host.deferredToolNames.has(name)) {
        host.activeDeferredToolNames.add(name);
      }
    }
  }
}

export function normalizeAskQuestions(
  host: RuntimeToolSchedulerHost,params: unknown): AskToolQuestion[] | undefined {
  if (!isRecord(params) || !Array.isArray(params.questions)) return undefined;
  const questions: AskToolQuestion[] = [];
  for (const raw of params.questions) {
    if (!isRecord(raw)) return undefined;
    const question = typeof raw.question === "string" ? raw.question.trim() : "";
    if (!question || !isAskToolQuestionWithinLimit(question)) return undefined;
    const options: AskToolQuestion["options"] = [];
    const seenLabels = new Set<string>();
    if (Array.isArray(raw.options)) {
      for (const rawOption of raw.options) {
        const option = normalizeAskToolOption(rawOption);
        if (!option) continue;
        const label = askToolOptionLabel(option);
        if (seenLabels.has(label)) continue;
        seenLabels.add(label);
        options.push(option);
      }
    }
    if (options.length === 0) return undefined;
    questions.push({
      question,
      options,
      ...(raw.multiSelect === true ? { multiSelect: true } : {}),
    });
  }
  return questions.length > 0 && questions.length <= 20 ? questions : undefined;
}

export function waitForAskTool(
  host: RuntimeToolSchedulerHost,
  request: AskToolRequest,
  signal?: AbortSignal,
): Promise<Array<string[] | null>> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (answers: Array<string[] | null>) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      host.pendingAskTools.delete(request.requestId);
      resolve(answers);
    };
    const abort = () => finish(request.questions.map(() => null));
    host.pendingAskTools.set(request.requestId, { request, resolve: finish });
    host.emit({ type: "asktool_request", request });
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

export function resolveAskTool(
  host: RuntimeToolSchedulerHost,resolution: AskToolResolution): { ok: boolean } {
  if (resolution.sessionId !== host.sessionId) {
    throw Object.assign(new Error("asktool session mismatch"), {
      errorCode: "ASKTOOL_NOT_FOUND",
    });
  }
  const pending = host.pendingAskTools.get(resolution.requestId);
  if (!pending) {
    throw Object.assign(new Error("asktool request is no longer pending"), {
      errorCode: "ASKTOOL_NOT_FOUND",
    });
  }
  if (!Array.isArray(resolution.answers) || resolution.answers.length !== pending.request.questions.length) {
    throw Object.assign(new Error("asktool answer count does not match questions"), {
      errorCode: "ASKTOOL_INVALID_ARGUMENT",
    });
  }
  const answers = resolution.answers.map((answer, index) => {
    if (answer === null) return null;
    if (!Array.isArray(answer)) {
      throw Object.assign(new Error(`asktool answer ${index + 1} must be an array or null`), {
        errorCode: "ASKTOOL_INVALID_ARGUMENT",
      });
    }
    const values = answer
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.trim())
      .filter(Boolean);
    if (!pending.request.questions[index].multiSelect && values.length > 1) {
      throw Object.assign(new Error(`asktool question ${index + 1} accepts one answer`), {
        errorCode: "ASKTOOL_INVALID_ARGUMENT",
      });
    }
    return [...new Set(values)];
  });
  pending.resolve(answers);
  return { ok: true };
}

export function resolvePendingAskTools(host: RuntimeToolSchedulerHost): void {
  const pending = [...host.pendingAskTools.values()];
  host.pendingAskTools.clear();
  for (const entry of pending) {
    entry.resolve(entry.request.questions.map(() => null));
  }
}

export function pathLockKey(
  host: RuntimeToolSchedulerHost,toolCallId: string, params: unknown): string {
  const rawPath = isRecord(params) ? String(params.path ?? "") : "";
  if (!rawPath) return "";
  const worktreeKey = host.delegations.worktreeKey(toolCallId);
  return worktreeKey ? `${worktreeKey}\0${rawPath}` : rawPath;
}

export async function waitForBatchWritableDelegations(
  host: RuntimeToolSchedulerHost,
  toolCallId: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!toolCallId || host.mutationOwners.has(toolCallId)) return;
  const messages = host.agent?.state.messages ?? [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const toolCalls = message.content.filter(
      (block): block is Extract<AssistantMessage["content"][number], { type: "toolCall" }> =>
        block.type === "toolCall",
    );
    const currentIndex = toolCalls.findIndex((call) => call.id === toolCallId);
    if (currentIndex < 0) continue;
    if (currentIndex === 0) return;
    const precedingTaskIds = new Set(
      toolCalls
        .slice(0, currentIndex)
        .filter((call) => call.name === SUBAGENT_TOOL_NAME)
        .map((call) => call.id),
    );
    if (precedingTaskIds.size === 0) return;
    const running = host.delegations.running().filter(
      (record) =>
        record.status === "running" &&
        record.writable === true &&
        record.parentToolCallId !== undefined &&
        precedingTaskIds.has(record.parentToolCallId),
    );
    if (running.length === 0) return;
    const completions = Promise.all(running.map((record) => record.completion));
    if (!signal) {
      await completions;
      return;
    }
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
      void completions.finally(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      });
    });
    return;
  }
}

export async function preparePathToolCall(
  host: RuntimeToolSchedulerHost,
  context: BeforeToolCallContext,
  apply?: (instructions: ProjectInstructions | undefined) => void,
  builtinToolNames?: ReadonlySet<string>,
): Promise<void> {
  const name = context.toolCall.name;
  const selected = context.context?.tools?.find((tool) => tool.name === name);
  const builtin = builtinToolNames ? builtinToolNames.has(name) : selected && host.builtinTools.has(selected);
  if (!builtin) return;
  if (!builtinToolNames && READ_ONLY_CORE_TOOLS.has(name)) {
    await host.waitForBatchWritableDelegations(context.toolCall.id);
  }
  if (!PATH_SCOPED_INSTRUCTION_TOOLS.has(name)) return;
  const params = normalizeToolParams(name, context.args);
  requireAliasedParams(name, params);
  await host.loadPathInstructions(name, params, apply);
  if (typeof context.args === "object" && context.args !== null) {
    host.preparedPathToolArgs.set(context.args, params);
  }
}

export async function loadPathInstructions(
  host: RuntimeToolSchedulerHost,
  toolName: string,
  params: unknown,
  apply?: (instructions: ProjectInstructions | undefined) => void,
): Promise<void> {
  if (!PATH_SCOPED_INSTRUCTION_TOOLS.has(toolName)) {
    return undefined;
  }
  const path = isRecord(params) && typeof params.path === "string"
    ? params.path.trim()
    : "";
  if (!path) return undefined;

  const key = `${host.projectPath ?? ""}\u0000${pathInstructionScope(path)}`;
  let resolution = host.pathInstructionClaims.get(key);
  if (!resolution) {
    resolution = host.host
      .call<ProjectInstructions | undefined>(
        "project.instructions.resolve",
        {
          sessionId: host.sessionId,
          path,
          ...(host.projectPath ? { projectPath: host.projectPath } : {}),
        },
        PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS,
      )
      .then((instructions) => ({ instructions, fallback: false }))
      .catch(() => ({
        // Path-scoped rules are best-effort. Do not carry a sibling path's
        // rules into this tool call when the resolver or host is unavailable.
        instructions: undefined,
        fallback: true,
      }));
    host.pathInstructionClaims.set(key, resolution);
  }
  const resolved = await resolution;
  // Rules are scoped to the file currently being accessed. Rebuild the
  // complete chain so sibling-directory rules never leak into one another
  // and edits to an existing instruction file take effect immediately.
  (apply ?? ((instructions) => host.applyProjectInstructions(instructions)))(
    resolved.fallback ? host.baseProjectInstructions : resolved.instructions,
  );
}

export function applyProjectInstructions(
  host: RuntimeToolSchedulerHost,resolved: ProjectInstructions | undefined): void {
  if (
    host.projectInstructions === resolved ||
    safeJson(host.projectInstructions ?? null) === safeJson(resolved ?? null)
  ) {
    return;
  }
  host.projectInstructions = resolved;
  host.setAgentSystemPrompt(host.composeSystemPrompt());
}
