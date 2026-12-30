import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  addUsage,
  type AgentEventEnvelope,
  type AgentActivity,
  type MessageUsage,
  type Mode,
  type SubagentDefinition,
  type UiMessage,
} from "@loom/shared";
import type {
  DelegationRegistry,
  DelegationRecord,
} from "./delegation-registry.js";
import type { DelegationChainRegistry } from "./delegation-chain.js";
import {
  beginDelegationWaitActivity,
  endDelegationWaitActivity,
  keepTurnOpenForDelegates,
  noteDelegationActivityEvent,
  publishDelegationSettlementEvent,
  resumeAfterDelegationsLoop,
  settleDelegationRecord,
  type DelegationSettlementHost,
} from "./delegation-settlement.js";
import {
  buildSubagentGuidance,
  scopeDelegateToolsForRun,
  type DelegationToolsBuilderHost,
} from "./delegation-support.js";
import {
  buildSubagentTaskTool,
  buildSubagentWaitTool,
  stopRunningSubagents,
} from "./delegation-tools-builder.js";
import {
  buildDelegationListTool,
  buildDelegationStopTool,
  type DelegationToolContext,
} from "./delegation-tools.js";
import {
  availableSubagentModelKeys,
  delegationModelKeyFor,
  isDefinitionPinOverride,
  isSessionModelOverride,
  subagentModelSummary,
  subagentProviderFor,
  type DelegationModels,
} from "./delegation-models.js";
import type { RuntimeHost } from "./host-client.js";
import type { CommandShellOption } from "@loom/shared";
import type { PluginSkillDef } from "./plugin-skills-prompt.js";
import type { ProjectInstructions } from "./project-instructions.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import type { SubagentRunResult } from "./subagent.js";

/**
 * Host contract for subagent & delegation coordination.
 *
 * Isolates delegation lifecycle, tool building, settlement, and cancellation
 * behind an explicit interface so adaptive concurrency policies (Ticket 11)
 * plug in here without growing `runtime.ts` or `subagent.ts`.
 */
export interface RuntimeSubagentCoordinatorHost {
  readonly sessionId: string;
  readonly host: RuntimeHost;
  readonly hostTaskLeases: boolean;
  readonly workspaceRoot?: string;
  readonly scratchDir?: string;
  readonly commandShell: CommandShellOption;
  readonly pluginSkills: PluginSkillDef[];
  readonly delegations: DelegationRegistry;
  readonly delegationChains: DelegationChainRegistry;
  readonly transcriptHistory: UiMessage[];
  readonly appendedDelegationRowIds: Set<string>;
  getProvider(): RuntimeProviderConfig;
  getSubagents(): SubagentDefinition[];
  getSubagentProviders(): Record<string, RuntimeProviderConfig>;
  getSubagentModelKeys(): Set<string>;
  getSubagentOverrideProviders(): Record<string, RuntimeProviderConfig>;
  getMode(): Mode;
  getProjectInstructions(): ProjectInstructions | undefined;
  getDisposed(): boolean;
  getRunCancelled(): boolean;
  getTurnHadError(): boolean;
  getTurnEpoch(): number;
  getAgentActivity(): AgentActivity | undefined;
  setAgentActivity(activity: AgentActivity): void;
  clearAgentActivity(): void;
  addTurnSubagentUsage(usage: MessageUsage | undefined): void;
  clearMutationRecovery(delegationId: string): void;
  emit(event: AgentEventEnvelope["event"], turnId?: string): void;
  terminateParentTurn(): void;
  getPendingSteeringSize(): number;
  getSteeringWaitAbort(): AbortController | undefined;
  setSteeringWaitAbort(controller: AbortController | undefined): void;
  setRequestStartedAt(ts: number): void;
  promptAgent(text: string): Promise<void>;
  waitForIdleAndSteering(): Promise<void>;
  runPendingRecoveries(): Promise<boolean>;
  buildToolsBuilderHost(): DelegationToolsBuilderHost;
  buildSettlementHost(): DelegationSettlementHost;
}

export function createDelegationModels(
  host: Pick<
    RuntimeSubagentCoordinatorHost,
    | "getSubagentProviders"
    | "getSubagentModelKeys"
    | "getSubagentOverrideProviders"
    | "getProvider"
  >,
): DelegationModels {
  return {
    enabledKeys: host.getSubagentModelKeys(),
    pinned: host.getSubagentProviders(),
    overrides: host.getSubagentOverrideProviders(),
    sessionProvider: host.getProvider(),
  };
}

export function runningDelegations(
  delegations: DelegationRegistry,
): DelegationRecord[] {
  return delegations.running();
}

export function runningDelegationIds(
  delegations: DelegationRegistry,
): Set<string> {
  return new Set(delegations.running().map((record) => record.delegationId));
}

export function abortRunningDelegations(
  delegations: DelegationRegistry,
  parentErrorInterrupted = false,
): void {
  for (const record of delegations.running()) {
    record.parentErrorInterrupted = parentErrorInterrupted;
    record.abort();
  }
}

export function abortDelegationsFromPreviousTurns(
  delegations: DelegationRegistry,
  turnEpoch: number,
): void {
  for (const record of delegations.running()) {
    if (record.startedEpoch !== turnEpoch) record.abort();
  }
}

export function createDelegationToolContext(
  delegations: DelegationRegistry,
  delegationChains: DelegationChainRegistry,
): DelegationToolContext {
  return {
    delegations,
    runningDelegationIds: runningDelegationIds(delegations),
    chains: delegationChains,
  };
}

export function resolveSubagentProvider(
  models: DelegationModels,
  definition: SubagentDefinition,
): RuntimeProviderConfig | undefined {
  return subagentProviderFor(definition, models);
}

export function checkSessionModelOverride(
  provider: RuntimeProviderConfig,
  key: string,
): boolean {
  return isSessionModelOverride(provider, key);
}

export function checkDefinitionPinOverride(
  definition: SubagentDefinition,
  key: string,
): boolean {
  return isDefinitionPinOverride(definition, key);
}

export function listAvailableSubagentModelKeys(
  models: DelegationModels,
): string[] {
  return availableSubagentModelKeys(models);
}

export function formatSubagentModelSummary(
  models: DelegationModels,
): string | undefined {
  return subagentModelSummary(models);
}

export function resolveDelegationModelKeyFor(
  models: DelegationModels,
  provider: RuntimeProviderConfig,
): string | undefined {
  return delegationModelKeyFor(provider, models);
}

export function buildCoordinatorSubagentGuidance(
  toolsHost: DelegationToolsBuilderHost,
  definition: SubagentDefinition,
  instructions: ProjectInstructions | null | undefined,
): string[] {
  return buildSubagentGuidance(toolsHost, definition, instructions);
}

export function buildCoordinatorSubagentTool(
  toolsHost: DelegationToolsBuilderHost,
): AgentTool {
  return buildSubagentTaskTool(toolsHost);
}

export function buildCoordinatorSubagentWaitTool(
  toolsHost: DelegationToolsBuilderHost,
): AgentTool {
  return buildSubagentWaitTool(toolsHost);
}

export function buildCoordinatorSubagentListTool(
  delegations: DelegationRegistry,
  delegationChains: DelegationChainRegistry,
): AgentTool {
  return buildDelegationListTool(
    createDelegationToolContext(delegations, delegationChains),
  );
}

export function buildCoordinatorSubagentStopTool(
  stopFn: (ids: string[]) => Promise<unknown>,
): AgentTool {
  return buildDelegationStopTool((ids) => stopFn(ids) as ReturnType<typeof stopRunningSubagents>);
}

export function scopeCoordinatorDelegateTools(
  toolsHost: DelegationToolsBuilderHost,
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
  return scopeDelegateToolsForRun(
    toolsHost,
    tools,
    definition,
    mutationOwner,
    worktreeKeyOrApply,
    applyInstructions,
    delegateCodemode,
  );
}

export function settleCoordinatorDelegation(
  settlementHost: DelegationSettlementHost,
  record: DelegationRecord,
  result: SubagentRunResult,
): void {
  settleDelegationRecord(settlementHost, record, result);
}

export function publishCoordinatorDelegationSettlement(
  settlementHost: DelegationSettlementHost,
  record: DelegationRecord,
): void {
  publishDelegationSettlementEvent(settlementHost, record);
}

export function shouldKeepTurnOpenForDelegates(
  settlementHost: DelegationSettlementHost,
): boolean {
  return keepTurnOpenForDelegates(settlementHost);
}

export function noteCoordinatorDelegationActivity(
  settlementHost: DelegationSettlementHost,
  record: DelegationRecord,
  envelope: AgentEventEnvelope,
): void {
  noteDelegationActivityEvent(settlementHost, record, envelope);
}

export function beginCoordinatorDelegationWait(
  settlementHost: DelegationSettlementHost,
  targets: DelegationRecord[],
): void {
  beginDelegationWaitActivity(settlementHost, targets);
}

export function endCoordinatorDelegationWait(
  settlementHost: DelegationSettlementHost,
): void {
  endDelegationWaitActivity(settlementHost);
}

export async function resumeCoordinatorAfterDelegations(
  settlementHost: DelegationSettlementHost,
): Promise<void> {
  await resumeAfterDelegationsLoop(settlementHost);
}

export async function stopCoordinatorSubagents(
  delegations: DelegationRegistry,
  ids: string[] = [],
) {
  return stopRunningSubagents(delegations, ids);
}

export { addUsage };
