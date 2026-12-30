import {
  MAX_MUTATION_RECOVERY_FAILURES, BASH_PATCH_FAILURE_KEY,
  RECOVERABLE_MUTATION_ERROR_CODES, mutationFailureKey, isPatchCommand,
  mutationTerminationAdvice, mutationTerminationMessage,
} from "./mutation-recovery.js";
import { DESKTOP_AGENT_IDENTITY } from "./agent-identity.js";
import { DelegationRegistry, type DelegationRecord } from "./delegation-registry.js";
import {
  beginDelegationWaitActivity,
  endDelegationWaitActivity,
  finishDelegationRun,
  keepTurnOpenForDelegates,
  noteDelegationActivityEvent,
  publishDelegationSettlementEvent,
  resumeAfterDelegationsLoop,
  settleDelegateWorktreeCall,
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
  DELEGATION_RESUME_PROMPT,
  MAX_RETAINED_DELEGATIONS,
  TASKWAIT_DEFAULT_TIMEOUT_SECONDS,
  TASKWAIT_MAX_TIMEOUT_SECONDS,
  agentActivityEqual,
  buildDelegationListTool,
  buildDelegationStopTool,
  delegationSummary,
  formatDelegationHeartbeat,
  formatDelegationResults,
  waitingSubagentsActivity,
  type DelegationToolContext,
} from "./delegation-tools.js";
import {
  availableSubagentModelKeys,
  delegationModelKeyFor,
  isDefinitionPinOverride,
  isSessionModelOverride,
  subagentModelSummary,
  subagentProviderFor,
  DELEGATION_DEFAULT_MODEL_GUIDANCE,
  DELEGATION_MODEL_OPT_IN_GUIDANCE,
  type DelegationModels,
} from "./delegation-models.js";
import { resolveMcpToolSelection } from "./mcp-tool-selection.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { TOOL_ACTIVATION_SECTION, toolDeclarationPolicy, toolActivationSection, restoredToolActivation, syncToolActivation, type ToolDeclarationPolicy } from "./fixed-tool-declarations.js";
import {
  CODEMODE_EXCLUDED_TOOLS,
  CODEMODE_TOOL_NAME,
  createCodemodeTool,
} from "./codemode-tool.js";
import { orderSystemRows, SystemTranscriptJournal } from "./system-transcript-journal.js";
import {
  buildEnterModeTool,
  buildSubmitTool,
  enterToolKind,
  modeLabel,
  modeTransitionToolNames,
  submitToolKind,
  submitToolNames,
  type ProposalToolContext,
} from "./proposal-tools.js";
import { accountModelStream } from "./request-usage.js";
import { modeToolDenial, retainModeToolDeclaration, withModeExecutionGuard } from "./mode-tool-access.js";
import { restoreHostedSearchReplay } from "./hosted-search-replay.js";
import { requestExtensionUi } from "./extensions/ui-request.js";
import { readLocalRequestErrorDetails } from "./local-request-errors.js";
import { isValidToolCall, recoverMalformedToolCalls } from "./tool-call-recovery.js";
import {
  imageGenerationDescription,
  imageGenerationOutputSchema,
  imageGenerationParameters,
} from "./image-generation/tool.js";
import {
  delegateWorktreeNote,
  isolatedWorkspaceGuidance,
  type DelegateWorktreeSettlement,
} from "./delegate-worktree.js";
import {
  MAX_ACCEPTED_COMMAND_TIMEOUT,
  MAX_COMMAND_TIMEOUT_SECONDS,
  MIN_COMMAND_TIMEOUT_SECONDS,
  READ_ONLY_CORE_TOOLS,
  TOOL_ABORT_GRACE_MS,
  TOOL_OUTPUT_UPDATE_THROTTLE_MS,
  aliasParam,
  appendToolProgress,
  commandShellGuidance,
  commandShellToolDescription,
  commandTimeoutMs,
  formatScratchDirForShell,
  normalizeToolParams,
  pathParam,
  requireAliasedParams,
  shellScratchVariable,
} from "./tool-call-shaping.js";
import { todoWriteDescription, todoWriteParameters } from "./todo-tool.js";
import { scheduledToolParameters, scheduledToolDescriptions } from "./scheduled-tools.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import {
  settledDelegationMessage,
  taskMessageSnapshot,
} from "./delegation-message.js";
import {
  Agent,
  type AgentContext,
  type AgentEvent,
  type AgentLoopTurnUpdate,
  type AgentMessage,
  type AgentTool,
  type AgentToolResult,
  type AfterToolCallContext,
  type AfterToolCallResult,
  type BeforeToolCallContext,
  type BeforeToolCallResult,
  type PrepareNextTurnContext,
} from "@earendil-works/pi-agent-core";
import {
  isContextOverflow,
  getCurrentTools,
  getPromptCacheTtlMs,
  getToolStateChanges,
  toToolDeclaration,
  type Api,
  type AssistantMessage,
  type ImageContent,
  type Model,
  type Models,
  type SimpleStreamOptions,
  type ToolResultMessage,
  type Usage,
  type UserMessage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  OAUTH_AUTH_KIND,
  type TrustedExtensionCommand,
  type TrustedExtensionDiagnostic,
  type TrustedExtensionSpec,
  type TrustedExtensionUiResponse,
} from "@loom/shared";
import type {
  TrustedExtensionRunner,
  RegisteredTrustedExtensionAgent,
  TrustedExtensionBridge,
} from "./extensions/runner.js";
import type {
  AgentActivity,
  AgentActivityAgent,
  AgentActivityAgentPhase,
  AgentActivityError,
  AgentEventEnvelope,
  AgentStatus,
  AgentPromptAttachment,
  PromptCacheRetention,
  AskToolQuestion,
  AskToolRequest,
  AskToolResolution,
  ContextCompactionFallback,
  CommandShellOption,
  ContextCompactionReason,
  ContextCompactionRecord,
  ContextCompactionSettings,
  MessageUsage,
  Mode,
  MessageAttachment,
  SessionMessageOrigin,
  PlanExecution,
  PlanProposal,
  PlanningState,
  SubagentDefinition,
  SubagentRunStatus,
  SessionThinkingLevel,
  SubagentThinkingLevel,
  ThinkingLevel,
  ToolTokenUsage,
  UiMessage,
} from "@loom/shared";
import {
  addUsage,
  checkpointGeneration,
  contextCompactionMark,
  cumulativeDelta,
  DEFAULT_SUBAGENT_PERMISSION,
  askToolOptionLabel,
  formatAskToolOutput,
  formatSessionMessage,
  hostedSearchFromMessage,
  isCommandShellOption,
  isAskToolQuestionWithinLimit,
  isToolsOutputParams,
  MAX_ASK_TOOL_QUESTION_CHARS,
  normalizeAskToolOption,
  normalizeSubagentName,
  proposalKindForMode,
  resolveSubagentToolNames,
  subagentCanMutate,
  splitInlineContent,
  subagentModelKey,
  subagentToolsLabel,
  type ProposalKind,
  type SubagentPermission,
  GEN_UI_SKILL_ID,
  withoutReasoningReplayPlaceholder,
} from "@loom/shared";
import {
  buildRuntimeMatchDigest,
  matchesRuntimeDigest,
  withUpdatedProviderDigest,
  type PluginToolDef,
  type RuntimeMatchConfig,
  type RuntimeMatchDigest,
} from "./runtime-match.js";
export type { PluginToolDef, RuntimeMatchConfig } from "./runtime-match.js";
import { createStreamCoalescer, type StreamCoalescer } from "./stream-coalescer.js";
import { checkGenUiFragment, genUiFragmentCheckNote, isGenUiFragmentPath } from "./gen-ui-fragment-check.js";
import type { RuntimeHost } from "./host-client.js";
import { classifyAgentError } from "./agent-errors.js";
import {
  isMissingToolResultPlaceholder,
  MISSING_TOOL_RESULT_PLACEHOLDER,
  TOOL_SEARCH_NAME,
  toolNameList,
  toolSearchActivatedNames,
} from "./tool-search-markers.js";
export { TOOL_SEARCH_NAME } from "./tool-search-markers.js";
import { hostContentBlockText, withoutInlineBinary } from "./tool-result-blocks.js";
export {
  ASK_TOOL_NAME,
  PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS,
} from "./tool-catalog.js";
import {
  ASK_TOOL_NAME,
  AGENT_CORE_TOOL_NAMES,
  CHAT_CORE_TOOL_NAMES,
  MAX_ON_DEMAND_TOOL_PROMPT_ENTRIES,
  MAX_TOOL_SEARCH_RESULT_NAMES,
  PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS,
  PATH_MUTATING_TOOLS,
  PATH_SCOPED_INSTRUCTION_TOOLS,
  pathInstructionScope,
  type PathInstructionResolution,
  type ToolCatalogEntry,
} from "./tool-catalog.js";
import { isProgressOnlyAssistantTurn, messageRequestsTools } from "./progress-turn.js";
import {
  assistantContent,
  isRecord,
  nowIso,
  timestampMs,
  toJsonObject,
  toJsonValue,
  truncateTextWithMarker,
  usageFromPi,
  usageToPi,
} from "./agent-messages.js";
import { withExplicitRequired } from "./tool-schema.js";
import { buildSessionContext } from "./session-context.js";
import { prepareCompaction } from "./pi-runtime-compaction-plan.js";
import { compact } from "./pi-runtime-compaction-summary.js";
import {
  COMPACTION_FALLBACK_KEEP_RECENT_RATIO,
  COMPACTION_FALLBACK_MARKER,
  COMPACTION_FALLBACK_MAX_SUMMARY_CHARS,
  COMPACTION_FALLBACK_NOTICE_TOKENS,
  COMPACTION_FALLBACK_NO_SUMMARY,
  CONTEXT_COMPACTION_TOOL_DESCRIPTION,
  CONTEXT_COMPACTION_TOOL_NAME,
  CONTEXT_COMPACTION_TOOL_REPLY,
  CONTEXT_FALLBACK_REMINDER_TOKENS,
  CONTEXT_REMINDER_MAX_TOKENS,
  CONTEXT_REMINDER_MIN_TOKENS,
  CONTEXT_REMINDER_RATIO,
  CONTEXT_ROLLOVER_SUMMARY,
  PROGRESS_TURN_NUDGE,
  SILENT_TURN_NUDGE,
  compactionEnabled,
  contextBudgetReminder,
  contextFallbackReminder,
  boundedText,
  emptyFileOps,
  resolveCompactionStrategy,
  looksLikePseudoToolCall,
  stripCompactionFallbackNotice,
  turnAbortedError,
  type CompactionStrategy,
} from "./compaction-policy.js";
export {
  COMPACTION_FALLBACK_MARKER,
  looksLikePseudoToolCall,
  type CompactionStrategy,
} from "./compaction-policy.js";
import {
  ESTIMATED_TEXT_CHARS_PER_TOKEN,
  estimateContextTokens,
  estimateTokens,
} from "./pi-runtime-estimates.js";
import { convertToLlm } from "./pi-runtime-messages.js";
import type {
  CompactionEntry,
  CompactionPreparation,
  CompactionSettings,
  Entry,
  MessageEntry,
} from "./pi-runtime-types.js";
import {
  initialSystemTranscript,
  CONTEXT_BUDGET_SECTION,
  syncSystemSections,
  systemTranscriptCheckpoint,
  removeTrailingAssistantMessages,
  rebuildSystemTranscript,
  replaceSystemPrompt,
  systemPromptContent,
} from "./system-transcript.js";
import {
  dedupeToolCallMessages,
  createToolCallIdentity,
  reportDuplicateToolCallDrop,
} from "./tool-call-dedupe.js";
import { PromptCacheWarmer } from "./prompt-cache-warmer.js";
import {
  SessionCacheTracker,
  SessionReasoningDropTracker,
  detectTransformReasoningDrops,
  extractProviderReasoningDrops,
  promptTokensFromUsage,
} from "./turn-diagnostics.js";
import type {
  CacheWarmingMode,
  MessageDiagnostic,
  ReasoningDropDiagnostic,
} from "@loom/shared";
import {
  apiBindingForProviderModel,
  buildProviderModel,
  copilotRequestHeaders,
  createExtensionAgentModels,
  createProviderModels,
  DEFAULT_CONTEXT_WINDOW,
  providerRequestFetch,
  providerRequestKey,
  type RuntimeProviderConfig,
} from "./provider-binding.js";
import {
  contextBudgetFor,
  automaticCompactionThresholdFor,
  contextBudgetLimitsFor,
  retainedUserMessageBudget,
  type ContextBudget,
} from "./context-budget.js";
import { PathMutex } from "./path-lock.js";
import { DelegationChainRegistry } from "./delegation-chain.js";
import {
  extractReadFiles,
  isReadOnlyToolName,
  listedReadFiles,
  originalTaskFromTranscript,
  rebuildChainsFromTranscript,
  selectChainRows,
  seedDelegateMessages,
  type DelegationChain,
} from "./delegation-history.js";
import {
  clampOutputToContext,
  effectiveModelContextWindow,
  estimateOutputCapInputTokens,
  requestTranscript,
} from "./output-cap.js";
import {
  composeSubagentSystemPrompt,
  MAX_SUBAGENT_REPORT_CHARS,
  SubagentRun,
  SUBAGENT_LIST_TOOL_NAME,
  SUBAGENT_STOP_TOOL_NAME,
  SUBAGENT_TOOL_NAME,
  SUBAGENT_WAIT_TOOL_NAME,
  type SubagentRunResult,
  type SubagentToolOutcome,
} from "./subagent.js";
import {
  composeModeSystemPrompt,
  DEFAULT_RUNTIME_SYSTEM_PROMPT,
} from "./mode-prompts.js";
import { agentThinkingLevel, clampThinkingLevel, omitThinkingModel } from "./thinking-level.js";
import {
  alignRetainedReasoningIdentity,
  harvestRetainedReasoning,
  type ReasoningReplayIdentity,
} from "./reasoning-replay.js";
import { genericModelConfig, visionFromModelConfig } from "./model-capabilities.js";
import type { ProjectInstructions } from "./project-instructions.js";
import { projectInstructionsPrompt } from "./project-instructions-prompt.js";
import type { CustomSystemPrompt } from "./custom-system-prompt.js";
import { projectMemoryPrompt } from "./project-memory-prompt.js";
import {
  pluginSkillsPrompt,
  pluginSkillsPromptSections,
  SKILL_TOOL_NAME,
  type PluginSkillDef,
} from "./plugin-skills-prompt.js";
import { pluginSkillsDigest } from "./plugin-skills.js";
import {
  openCodeEndpointFromProvider,
  withOpenCodeSessionHeaders,
} from "./opencode-session-headers.js";
import { withFastModeOptions } from "./fast-mode.js";
import { withSessionAffinityOptions } from "./session-affinity.js";
import { withCompactionRequestHeaders } from "./compaction-request.js";
import type { CompactionRequestShape } from "./compaction-diagnostics.js";
import {
  addSummaryUsage,
  compactionSummaryInputLimit,
  compactionSummaryOutputBudget,
  COMPACTION_SUMMARY_RETRY_POLICY,
  estimateSummaryPromptTokens,
  planSummaryChunks,
  reduceSummaryInput,
} from "./compaction-summary-input.js";
import {
  CHECKPOINT_TRUNCATION_MARKER,
  COMPACTION_RETAINED_TAIL_SHAPE,
  compactionRetentionMode,
  retainedTailForContext,
  selectRecentTail,
  selectRetainedUserMessages,
  type CompactionRetentionMode,
} from "./compaction-tail.js";
import {
  mergeProviderHeaders,
  withProviderHeaders,
} from "./provider-headers.js";
import {
  captureProviderResponse,
  classifyProviderError,
  createProviderRetryStream,
  delayWithAbort,
  PROVIDER_RATE_LIMIT_MAX_RETRIES,
  PROVIDER_TRANSIENT_MAX_RETRIES,
  carriesRetryDelayHeaders,
  isTransientProviderRetryCode,
  providerRateLimitDelayMs,
  providerSetupRetryDelayMs,
  streamIdleTimeoutMs,
  withStreamIdleTimeout,
} from "./provider-retry.js";

import {
  ContextEstimateCalibration,
  type ContextCalibration,
} from "./context-calibration.js";

import { rebuildNodeNetworkTransport } from "./node-proxy.js";
import {
  createProviderTransportHealth,
  explainsProviderFetchFailure,
  withProviderFetchFailure,
  type ProviderFetchFailure,
  type ProviderTransportHealth,
} from "./provider-transport-recovery.js";

export type { RuntimeProviderConfig } from "./provider-binding.js";

import {
  promptContent,
  runtimeAttachmentFromMessage,
  type RuntimePrompt,
  type RuntimePromptAttachment,
} from "./runtime-prompt.js";
import {
  PROVIDER_REQUEST_MAX_RETRIES,
  estimateToolTokenUsage,
  estimateVisibleResponseOutputTokens,
  safeJson,
  toolResultFromUi,
  type CheckpointBuild,
  type CheckpointBuildFailure,
  type CheckpointBuildSuccess,
  type CheckpointPersistResult,
  type CompactionFailureReason,
  type ShapedPreparation,
  type StreamMessageView,
} from "./runtime-helpers.js";
export { toolResultFromUi } from "./runtime-helpers.js";
import {
  appendLiveEntry as appendRuntimeLiveEntry,
  applyHostedSearchToAssistant,
  dropDuplicateToolCallsForSession,
  entriesWithCompaction as buildEntriesWithCompaction,
  historyToEntries as convertHistoryToEntries,
  type RuntimeSessionHistoryHost,
} from "./runtime-session-history.js";
import {
  abortDelegationsFromPreviousTurns as abortStaleDelegations,
  abortRunningDelegations as abortActiveDelegations,
  buildCoordinatorSubagentGuidance,
  buildCoordinatorSubagentListTool,
  buildCoordinatorSubagentStopTool,
  buildCoordinatorSubagentTool,
  buildCoordinatorSubagentWaitTool,
  checkDefinitionPinOverride,
  checkSessionModelOverride,
  createDelegationModels,
  createDelegationToolContext,
  formatSubagentModelSummary,
  listAvailableSubagentModelKeys,
  noteCoordinatorDelegationActivity,
  beginCoordinatorDelegationWait,
  publishCoordinatorDelegationSettlement,
  resolveDelegationModelKeyFor,
  resolveSubagentProvider,
  resumeCoordinatorAfterDelegations,
  runningDelegationIds as collectRunningDelegationIds,
  runningDelegations as collectRunningDelegations,
  scopeCoordinatorDelegateTools,
  settleCoordinatorDelegation,
  shouldKeepTurnOpenForDelegates,
  stopCoordinatorSubagents,
} from "./runtime-subagent-coordinator.js";
import {
  activateTrustedExtensionAgent as activateRuntimeExtensionAgent,
  applyExtensionAgent as applyRuntimeExtensionAgent,
  createExtensionBridge as buildRuntimeExtensionBridge,
  extensionBeforeAgentStart as runExtensionBeforeAgentStart,
  extensionContext as runExtensionContext,
  extensionCwd as resolveExtensionCwd,
  extensionModelRegistry as buildExtensionModelRegistry,
  extensionProviderFor as buildExtensionProviderFor,
  extensionToolCall as runExtensionToolCall,
  extensionToolResult as runExtensionToolResult,
  forwardAgentEventToExtensions as forwardEventToExtensions,
  getTrustedExtensionReports as readTrustedExtensionReports,
  loadTrustedExtensions as loadRuntimeTrustedExtensions,
  loadTrustedExtensionsForSession as loadRuntimeTrustedExtensionsForSession,
  runTrustedExtensionCommand as execTrustedExtensionCommand,
  setExtensionModel as applyExtensionModel,
  withExtensionProviderHooks as applyExtensionProviderHooks,
  type RuntimeExtensionBridgeHost,
} from "./runtime-extension-bridge.js";
import {
  activateDeferredTools as activateSchedulerDeferredTools,
  activeTools as listActiveTools,
  applyProjectInstructions as applySchedulerProjectInstructions,
  buildToolSearchTool as createToolSearchTool,
  compactToolDescription as formatCompactToolDescription,
  declaredTools as listDeclaredTools,
  findDeferredTools as searchDeferredTools,
  isCoreTool as checkIsCoreTool,
  isPlanSafePluginTool as checkIsPlanSafePluginTool,
  isToolAllowedInMode as checkIsToolAllowedInMode,
  loadPathInstructions as resolvePathInstructions,
  normalizeAskQuestions as normalizeSchedulerAskQuestions,
  optionalToolsPrompt as formatOptionalToolsPrompt,
  pathLockKey as buildPathLockKey,
  preparePathToolCall as prepareSchedulerPathToolCall,
  rebuildToolCatalog as rebuildSchedulerToolCatalog,
  refreshToolDeclarationPolicy as refreshSchedulerToolDeclarationPolicy,
  resetDeferredToolsForPrompt as resetSchedulerDeferredToolsForPrompt,
  resolveAskTool as resolveSchedulerAskTool,
  resolvePendingAskTools as resolveSchedulerPendingAskTools,
  restoreDeferredToolsFromContext as restoreSchedulerDeferredToolsFromContext,
  selectedMcpTools as selectSchedulerMcpTools,
  toolCatalogDescription as formatToolCatalogDescription,
  waitForAskTool as waitForSchedulerAskTool,
  waitForBatchWritableDelegations as awaitBatchWritableDelegations,
  type RuntimeToolSchedulerHost,
} from "./runtime-tool-scheduler.js";
import { buildRuntimeToolDefinitions, type RuntimeToolSpecsHost } from "./runtime-tool-specs.js";
import { handleAgentEvent as processRuntimeAgentEvent } from "./runtime-agent-events.js";
import {
  finalizeCurrentAssistant as finalizeRuntimeAssistant,
  reportMutationTermination as reportRuntimeMutationTermination,
  type RuntimeAgentEventsHost,
} from "./runtime-agent-events-finalize.js";
import type { RuntimeCompactionHost } from "./runtime-compaction-summary.js";
import {
  codexShapedPreparation as buildCodexShapedPreparation,
  compactionSummaryWouldExceedBudget as doesCompactionSummaryExceedBudget,
  fallbackPreparation as buildFallbackPreparation,
  fallbackRetainedTail as selectFallbackRetainedTail,
  fitSummaryInputToBudget as fitCompactionSummaryInput,
  generateChunkedCompaction as generateChunkedCompactionSummary,
  generateCompaction as generateCompactionSummary,
  planSummaryRequests as countSummaryRequests,
  prepareCompactionInput as buildCompactionInput,
  prepareFallbackCompactionInput as buildFallbackCompactionInput,
  summaryInputLimit as computeSummaryInputLimit,
} from "./runtime-compaction-summary.js";
import {
  buildCheckpoint as buildCompactionCheckpoint,
  buildRolloverCheckpoint as buildCompactionRolloverCheckpoint,
  checkpointDetails as buildCheckpointDetails,
  checkpointDetailsWithGeneration as addGenerationToCheckpointDetails,
  createCheckpoint as createCompactionCheckpoint,
  createFallbackCheckpoint as createCompactionFallbackCheckpoint,
  liveSessionContext as buildLiveSessionContext,
  persistCheckpoint as persistCompactionCheckpoint,
  reasoningReplayIdentity as getReasoningReplayIdentity,
  retainedReasoningForCheckpoint as getRetainedReasoningForCheckpoint,
} from "./runtime-compaction-checkpoint.js";
import {
  automaticCompactionNeeded as isAutomaticCompactionNeeded,
  automaticCompactionWouldExceedHardLimit as wouldAutomaticCompactionExceedHardLimit,
  claimContextBudgetReminder as claimCompactionBudgetReminder,
  compactManually as runManualCompaction,
  contextBudget as computeContextBudget,
  disposeSpeculativeCompaction,
  emitCompactionDiagnostic as sendCompactionDiagnostic,
  emitCompactionFailure as sendCompactionFailure,
  emitCompactionFailureDiagnostic as sendCompactionFailureDiagnostic,
  installCheckpoint as installCompactionCheckpoint,
  invalidateSpeculativeCompaction,
  performCompaction as executeCompaction,
  prepareNextTurn as prepareNextCompactionTurn,
  rebuiltAgentContext as buildRebuiltAgentContext,
  recordContextCalibration as saveContextCalibration,
  recoverCompactionFailure as recoverFailedCompaction,
  retainedUserMessageBudget as computeRetainedUserMessageBudgetForHost,
  runCompaction as runCompactionPass,
  setCompactionSettings as applyCompactionSettings,
  withContextBudgetReminder as appendContextBudgetReminder,
} from "./runtime-compaction-coordinator.js";
import {
  buildRetryActivityError,
  claimProviderRetry as claimRuntimeProviderRetry,
  clearMutationRecovery as clearRuntimeMutationRecovery,
  enrichProviderErrorWithDiagnostics,
  recoverProviderTransport as recoverRuntimeProviderTransport,
  rerunProgressOnlyTurn as rerunRuntimeProgressOnlyTurn,
  rerunSilentTurn as rerunRuntimeSilentTurn,
  resetRunRecoveryState as resetRuntimeRunRecoveryState,
  retryPendingProviderFailure as retryRuntimePendingProviderFailure,
  runPendingRecoveries as runRuntimePendingRecoveries,
  type RuntimeProviderRecoveryHost,
} from "./runtime-provider-recovery.js";

export type AgentRuntimeOptions = {
  host: RuntimeHost;
  sessionId: string;
  mode: Mode;
  /** Durable host turn ID for the current prompt, used by plan identity. */
  turnId?: string;
  provider: RuntimeProviderConfig;
  thinkingLevel: SessionThinkingLevel;
  /** Persisted opt-in for retrying transient provider failures until success. */
  infiniteProviderRetry?: boolean;
  /** Prompt cache warming mode; defaults to "off" in unit tests when omitted. */
  cacheWarmingMode?: CacheWarmingMode;
  /** Prompt cache retention preference; defaults to "short" (5m). */
  cacheRetention?: PromptCacheRetention;
  /**
   * Fast mode for main turns, already resolved by the launcher from the
   * session `/fast` switch and the model binding's opt-in (ADR 0334).
   */
  fastMode?: boolean;
  systemPrompt?: string;
  /** pi-compatible SYSTEM.md / APPEND_SYSTEM.md resolved for the session (issue #542). */
  customSystemPrompt?: CustomSystemPrompt;
  /** Session-bound workspace root used for path-scoped instruction requests. */
  projectPath?: string;
  /**
   * An isolated session's git worktree (ADR 0329). Files, the extension cwd,
   * and edit bookkeeping use it; `projectPath` stays the project identity.
   */
  workspaceRoot?: string;
  /** Instructions resolved from the session's workspace. */
  projectInstructions?: ProjectInstructions;
  /** Durable project context loaded from host-owned project memory. */
  projectMemory?: string;
  /** Persisted transcript to seed the agent with (session isolation: each
   * session's agent carries only its own history). */
  history?: UiMessage[];
  /** Latest host-owned checkpoint used only to rebuild model context. */
  compaction?: ContextCompactionRecord;
  compactionSettings?: ContextCompactionSettings;
  /**
   * Which compaction family to use. Tests set it explicitly; production reads
   * `LOOM_COMPACTION_STRATEGY` and otherwise summarizes.
   */
  compactionStrategy?: CompactionStrategy;
  /** Plugin agent tools to expose to the model this session. */
  pluginTools?: PluginToolDef[];
  /** Plugin skills advertised in the system prompt and loaded via `Skill`. */
  pluginSkills?: PluginSkillDef[];
  /** Trusted extensions enabled for this session (D387); loaded by
   * `loadTrustedExtensions()` before the first prompt. */
  trustedExtensions?: TrustedExtensionSpec[];
  /** Effective command shell selected by the Node Host for this session. */
  commandShell: CommandShellOption;
  /** Absolute per-session scratch directory for temporary files (D114).
   * Advertised to the model in the system prompt; the Node Host enforces it as
   * a second containment root. */
  scratchDir?: string;
  /** Absolute per-session directory for inline visualization fragments
   * (ADR gen-ui-inline-visualization). Advertised in the system prompt;
   * the containment root. */
  visualizationsDir?: string;
  onEvent: (envelope: AgentEventEnvelope) => void;
  /** Bounded diagnostics routed to the Electron logger, never the transcript. */
  onDiagnostic?: (diagnostic: AgentRuntimeDiagnostic) => void;
  /**
   * Subagent definitions this session may delegate to (ADR 0062), already
   * merged and capped by Electron main. Empty means no `Task` tool at all.
   */
  subagents?: SubagentDefinition[];
  /** Opt-in Host admission and terminal fencing for delegated Tasks. */
  hostTaskLeases?: boolean;
  /**
   * Provider resolved for each definition that pins one, keyed by its model
   * key. Main owns credential lookup, so a pinned provider that is missing
   * here is unavailable and the delegate must fail loudly rather than
   * silently run on the session's model.
   */
  subagentProviders?: Record<string, RuntimeProviderConfig>;
  /** Resolved keys explicitly opted into Task.model selection; pins alone grant no override. */
  subagentModelKeys?: string[];
};

export type AgentRuntimeDiagnostic = {
  kind: "compaction_failure" | "compaction_shape" | "cache_warming" | "turn_diagnostics";
  sessionId: string;
  turnId?: string;
  requestId: string;
  data: Record<string, unknown>;
};

export class DesktopAgentRuntime {
  private agent: Agent;
  private models: Models;
  private model: Model<Api>;
  private turnId?: string;
  private disposed = false;
  readonly sessionId: string;
  private mode: Mode;
  private provider: RuntimeProviderConfig;
  private thinkingLevel: SessionThinkingLevel;
  private host: RuntimeHost;
  private onEvent: (envelope: AgentEventEnvelope) => void;
  private onDiagnostic: (diagnostic: AgentRuntimeDiagnostic) => void;
  private streamSink: StreamCoalescer;
  private baseSystemPrompt: string;
  private customSystemPrompt?: CustomSystemPrompt;
  private planningState: PlanningState;
  private pendingPlanId?: string;
  private currentAssistant?: UiMessage;
  private pluginTools: PluginToolDef[];
  private pluginSkills: PluginSkillDef[];
  private trustedExtensionSpecs: TrustedExtensionSpec[];
  private extensionRunner?: TrustedExtensionRunner;
  private trustedExtensionLoad?: Promise<void>;
  private extensionSessionName?: string;
  private extensionTurnIndex = 0;
  /** Headers an extension edited in `before_provider_headers` for the current turn. */
  private extensionProviderHeaders?: Record<string, string>;
  /** Subagent definitions offered through the `Task` tool (ADR 0062). */
  private subagents: SubagentDefinition[];
  private readonly hostTaskLeases: boolean;
  private subagentProviders: Record<string, RuntimeProviderConfig>;
  private subagentModelKeys: Set<string>;
  /** On-demand Task.model grants; never mixed into launch opt-in matching. */
  private subagentOverrideProviders: Record<string, RuntimeProviderConfig>;
  /**
   * Background delegations of this session (ADR 0089). `Task` starts one and
   * returns; `TaskWait`/`TaskList`/`TaskStop` drive it afterwards.
   */
  private readonly delegations = new DelegationRegistry();
  /** Resumable chains rebuilt from the transcript and updated as Task settles. */
  private readonly delegationChains = new DelegationChainRegistry();
  /** Transcript rows used to rebuild a resumed delegate's context (ADR 0279):
   * the seed history at launch plus every row this session's delegates emit. */
  private readonly transcriptHistory: UiMessage[];
  /** Row ids already in `transcriptHistory` from live delegate events, so a
   * retried stream appends once. */
  private readonly appendedDelegationRowIds = new Set<string>();
  /** The prompt this runtime composed last, so a mid-turn refresh can tell its
   * own prompt from a transient variant it must not clobber. */
  private composedSystemPrompt?: string;
  /** Set by `abort` / `dispose` so a finishing delegate cannot restart the parent. */
  private runCancelled = false;
  /** Serializes same-path mutations across the parent and its delegates. */
  private writeLocks = new PathMutex({ canonicalize: true });
  /** Complete tool registry; only the active subset is sent to the provider. */
  private toolCatalog = new Map<string, AgentTool>();
  /** Tools intentionally omitted from the initial provider request. */
  private deferredToolNames = new Set<string>();
  /** Deferred tools activated for this runtime and declaration epoch. */
  private activeDeferredToolNames = new Set<string>();
  private declarationPolicy?: ToolDeclarationPolicy;
  private trackToolActivation = false;
  private activationHydrated = false;
  private scratchDir?: string;
  private visualizationsDir?: string;
  private projectPath?: string;
  /** Set only for an isolated session; see `RuntimeConfig.workspaceRoot`. */
  private workspaceRoot?: string;
  private commandShell: CommandShellOption;
  private baseProjectInstructions?: ProjectInstructions;
  private projectInstructions?: ProjectInstructions;
  /** Weak argument identity binds preparation to the exact validated call, without retained IDs. */
  private preparedPathToolArgs = new WeakMap<object, unknown>();
  private builtinTools = new WeakSet<AgentTool>();
  private instructionExecution = new AsyncLocalStorage<(instructions: ProjectInstructions | undefined) => void>();
  private projectMemory?: string;
  /** Per-prompt claims prevent repeated path-resolution RPCs for one directory. */
  private pathInstructionClaims = new Map<
    string,
    Promise<PathInstructionResolution>
  >();
  /* Timing anchors (D137). `requestStartedAt` marks the moment the agent is
   * free to issue the next provider request — turn start, or the last tool
   * result coming back — so `providerWaitMs` below is the model's own latency
   * rather than the whole turn. With parallel tool calls the last one wins,
   * which is the correct anchor: the request goes out once all have resolved. */
  private requestStartedAt?: number;
  private streamStartedAt?: number;
  private agentActivity?: AgentActivity;
  private providerResponseStatus?: number;
  private providerRetryHeaders?: Record<string, string>;
  /**
   * Size and message count of the provider attempt in flight. A failed request
   * has to be correlatable with how much context it carried, and on a network
   * failure the request never returns a response to read it from (issue #234).
   */
  private providerRequestBytes?: number;
  private providerRequestMessages?: number;
  /**
   * The estimate that describes the provider attempt in flight, parked by
   * `streamFn` and consumed when that attempt settles with a usage report.
   * Without the pair there is nothing to measure the estimator against.
   */
  private inFlightContextEstimate?: ContextCalibration;
  private readonly contextCalibration = new ContextEstimateCalibration();
  /**
   * Transport cause of the last provider attempt that rejected before any
   * response arrived, captured where the original Error still exists. pi-ai
   * only forwards a flattened `errorMessage`, so without this the real errno is
   * gone before classification and `fetch failed` reaches the log as
   * `networkCategory: "unknown"` (issue #234).
   */
  private providerFetchFailure?: ProviderFetchFailure;
  /**
   * Consecutive-failure policy for the shared undici pool. Rebuilding the pool
   * is a process-wide action, so the evidence stays per session and the pool is
   * rebuilt only when the same origin keeps failing unanswered (issue #234).
   */
  private readonly providerTransportHealth: ProviderTransportHealth =
    createProviderTransportHealth();
  private pendingProviderRetry?: ReturnType<typeof classifyAgentError>;
  /** Non-429 setup + stream failures since the last successful response. */
  private providerTransientRetryAttempt = 0;
  /** Shared OpenCode-style 429 retry count across setup and stream phases. */
  private providerRateLimitRetryAttempt = 0;
  /** Opt-in mode removes only the retry-count ceiling; abort and backoff stay intact. */
  private infiniteProviderRetry = false;
  private cacheWarmingMode: CacheWarmingMode = "off";
  private cacheRetention: PromptCacheRetention = "short";
  private readonly cacheWarmer: PromptCacheWarmer;
  private readonly cacheTracker = new SessionCacheTracker();
  private readonly reasoningDropTracker = new SessionReasoningDropTracker();
  private lastPromptTokens = 0;
  private lastCacheTtlMs?: number;
  private cacheContextRevision = 0;
  private pendingTransformReasoningDrops: ReasoningDropDiagnostic[] = [];
  private fastMode = false;
  private activeProviderRetryAttempt = 0;
  private providerRetryInProgress = false;
  private suppressProviderRetryRunEnd = false;
  private providerRetryAbort?: AbortController;
  /* Silent-turn recovery: a turn that ends with no tool call and no visible
   * text is invisible to the user. 15 of 255 recorded sessions ended a turn
   * that way, and every one of them was followed by the user typing "继续".
   * One automatic re-run per prompt, then the failure becomes visible. */
  private pendingSilentTurnRerun = false;
  private silentTurnRerunAttempted = false;
  /**
   * The first settled reply to a current Host-ledger completion notice may
   * need no acknowledgement (D446). Spent by that reply, and revoked as soon
   * as accepted user steering enters the model context.
   */
  private allowSilentCompletion = false;
  private silentTurnRerunInProgress = false;
  private suppressSilentTurnRunEnd = false;
  /** Autonomous plan/goal execution: one progress-only continue (#43). */
  private autonomousExecution = false;
  private pendingProgressTurnRerun = false;
  private progressTurnRerunAttempted = false;
  private progressTurnRerunInProgress = false;
  private suppressProgressTurnRunEnd = false;
  private activeToolCalls = new Map<
    string,
    { toolName: string; args: unknown; startedAt: number }
  >();
  private pendingAskTools = new Map<
    string,
    {
      request: AskToolRequest;
      resolve: (answers: Array<string[] | null>) => void;
    }
  >();
  /** Host failures need to reach pi-agent-core's tool error channel without
   * discarding the structured diagnostics returned in `details`. */
  private failedHostToolCalls = new Set<string>();
  /** Per-prompt mutation failures provide one recovery attempt, then stop. */
  private mutationFailureCounts = new Map<string, number>();
  /** `<failure key> <error code>` pairs that already spent their free retry. */
  private mutationRecoveryGraces = new Set<string>();
  /** Tool-call ownership keeps concurrent delegates' mutation budgets apart. */
  private mutationOwners = new Map<string, string>();
  /** Session-scoped key/value store backing `store()` and `load()` inside `codemode`. */
  private codemodeStore = new Map<string, unknown>();
  /** Why the recovery guard ended the turn, pending its visible error row. */
  private pendingMutationTermination?: {
    kind: "edit" | "patch-command";
    target: string;
    lastErrorCode?: string;
  };
  private terminatingToolCalls = new Set<string>();
  private fullEntries: MessageEntry[];
  private readonly fullEntryIds = new Set<string>();
  private matchDigest: RuntimeMatchDigest;
  private usesTranscriptSystemMessagesCache?: boolean;
  private readonly uniqueToolCalls: ReturnType<typeof createToolCallIdentity>;
  private readonly systemJournal = new SystemTranscriptJournal();
  private composedSections: Record<string, string> = {};
  private activeCompaction?: ContextCompactionRecord;
  private compactionEnabled: boolean;
  private readonly compactionStrategy: CompactionStrategy;
  private pendingUserMessageId?: string;
  private acceptingSteering = false;
  private steeringContinuation = false;
  private steeringWaitAbort?: AbortController;
  private pendingSteering = new Map<AgentMessage, { id: string; toolNames: string[] }>();
  private pendingOverflow = false;
  private overflowRecoveryAttempted = false;
  private overflowRecoveryInProgress = false;
  private suppressOverflowRunEnd = false;
  private turnHadError = false;
  /** Bumped at the start of each parent `prompt()` / `executeApprovedPlan()`. */
  private turnEpoch = 0;
  private compactionAbort?: AbortController;
  private compactionInProgress = false;
  /** Runtime operations that own a durable turn until their async cleanup ends. */
  private readonly activeTurnSettlements = new Map<string, Promise<void>>();
  /** The in-flight checkpoint was cut short by Stop/dispose, not by a failure. */
  private compactionAborted = false;
  /** Set by the `new_context` tool, consumed at the next turn boundary. */
  private pendingModelCompaction = false;
  /** One-shot request to finish the current turn at the next boundary. */
  private gracefulStopRequested = false;
  /** Codex's `claim_*` flags: one of each reminder per context window. */
  private contextReminderClaimed = false;
  private contextFallbackReminderClaimed = false;
  private activeToolProgressCleanups = new Set<(flush: boolean) => void>();
  /**
   * Abort handlers for the tool calls currently awaiting `tools.execute`.
   * `abort()` drives these directly: a tool must be released even when the
   * signal it was handed never fires, or the stop RPC stays pending forever.
   */
  private activeToolAborts = new Set<() => void>();
  private hostCloseUnsubscribe?: () => void;
  private turnSubagentUsage?: MessageUsage;
  private compactionRequestShape?: CompactionRequestShape;
  private compactionShapeLogged = false;
  private compactionDiagnosticBudget?: {
    hardLimit: number;
    outputBudget: number;
    plannedChunks: number;
  };

  constructor(opts: AgentRuntimeOptions) {
    this.sessionId = opts.sessionId;
    this.turnId = opts.turnId;
    this.mode = opts.mode;
    this.planningState = proposalKindForMode(this.mode) ? "planning" : "inactive";
    this.provider = opts.provider;
    this.thinkingLevel = clampThinkingLevel(opts.provider, opts.thinkingLevel);
    this.infiniteProviderRetry = opts.infiniteProviderRetry === true;
    this.cacheWarmingMode = opts.cacheWarmingMode ?? "off";
    this.cacheRetention = opts.cacheRetention ?? "short";
    this.fastMode = opts.fastMode === true;
    this.host = opts.host;
    this.onDiagnostic = opts.onDiagnostic ?? (() => undefined);
    this.hostCloseUnsubscribe = this.host.onClose?.(() => {
      this.cleanupActiveToolProgress();
    });
    this.streamSink = createStreamCoalescer(opts.onEvent);
    this.onEvent = (envelope) => this.streamSink.push(envelope);
    this.pluginTools = opts.pluginTools ?? [];
    this.pluginSkills = [...(opts.pluginSkills ?? [])].sort((left, right) => left.id.localeCompare(right.id));
    this.trustedExtensionSpecs = opts.trustedExtensions ?? [];
    this.subagents = opts.subagents ?? [];
    this.hostTaskLeases = opts.hostTaskLeases === true;
    this.subagentProviders = opts.subagentProviders ?? {};
    this.subagentModelKeys = new Set(opts.subagentModelKeys ?? []);
    this.subagentOverrideProviders = {};
    if (!isCommandShellOption(opts.commandShell) || !opts.commandShell.available) {
      throw Object.assign(new Error("active command shell is invalid or unavailable"), {
        errorCode: "COMMAND_SHELL_INVALID",
      });
    }
    this.commandShell = opts.commandShell;
    this.scratchDir = opts.scratchDir;
    this.visualizationsDir = opts.visualizationsDir;
    this.projectPath = opts.projectPath?.trim() || undefined;
    this.workspaceRoot = opts.workspaceRoot?.trim() || undefined;
    this.customSystemPrompt = opts.customSystemPrompt;
    this.baseProjectInstructions = opts.projectInstructions;
    this.projectInstructions = opts.projectInstructions;
    this.projectMemory = opts.projectMemory?.trim() || undefined;
    this.compactionEnabled = compactionEnabled(opts.compactionSettings);
    this.compactionStrategy = resolveCompactionStrategy(opts.compactionStrategy);
    this.matchDigest = buildRuntimeMatchDigest({
      provider: this.provider,
      pluginTools: this.pluginTools,
      commandShell: this.commandShell,
      baseProjectInstructions: this.baseProjectInstructions,
      customSystemPrompt: this.customSystemPrompt,
      projectMemory: this.projectMemory,
      projectPath: this.projectPath,
      workspaceRoot: this.workspaceRoot,
      subagents: this.subagents,
      hostTaskLeases: this.hostTaskLeases,
      subagentProviders: this.subagentProviders,
      subagentModelKeys: this.subagentModelKeys,
      trustedExtensionSpecs: this.trustedExtensionSpecs,
    });

    this.rebuildToolCatalog();
    const model = buildProviderModel(this.provider);
    this.model = model;
    const models = createProviderModels(this.provider, model);
    this.models = models;
    const runtimeApiKey = providerRequestKey(this.provider);

    this.transcriptHistory = [...(opts.history ?? [])];
    this.fullEntries = this.historyToEntries(this.transcriptHistory);
    for (const entry of this.fullEntries) {
      if (entry.id) this.fullEntryIds.add(entry.id);
    }
    this.uniqueToolCalls = createToolCallIdentity(this.fullEntries.map((entry) => entry.message));
    this.activeCompaction = opts.compaction;
    this.cacheTracker.hydrateFromHistory(this.transcriptHistory, opts.compaction);
    this.reasoningDropTracker.hydrateFromHistory(this.transcriptHistory, opts.compaction);
    for (let index = this.transcriptHistory.length - 1; index >= 0; index -= 1) {
      const msg = this.transcriptHistory[index];
      if (msg.role === "assistant" && msg.usage) {
        const tokens = promptTokensFromUsage(msg.usage);
        if (tokens > 0) {
          this.lastPromptTokens = tokens;
          break;
        }
      }
    }
    this.cacheWarmer = new PromptCacheWarmer({
      getMode: () => this.cacheWarmingMode,
      getLastPromptTokens: () => this.lastPromptTokens,
      providerId: this.provider.id,
      nativeCost: this.provider.modelConfig?.nativeCost,
      executeWarm: (warmModel, warmContext, warmOptions) =>
        this.thinkingLevel === "omit"
          ? this.models.stream(omitThinkingModel(warmModel), warmContext, warmOptions).result()
          : this.models.streamSimple(warmModel, warmContext, warmOptions).result(),
      onWarmed: (result) => {
        const tokens = promptTokensFromUsage(result.usage);
        if (tokens > 0) this.lastPromptTokens = tokens;
        this.cacheTracker.recordWarm({
          modelKey: `${this.provider.id}/${result.model.id}`,
          promptTokens: tokens || this.lastPromptTokens,
          timestamp: Date.now(),
        });
      },
      onStatusChange: () => {
        if (!this.disposed && (this.cacheWarmingMode !== "off" || this.cacheWarmer.status.warmCount > 0)) {
          this.emit({ type: "status", status: this.getStatus() });
        }
      },
      onLog: (entry) => {
        this.onDiagnostic({
          kind: "cache_warming",
          sessionId: this.sessionId,
          ...(this.turnId ? { turnId: this.turnId } : {}),
          requestId: randomUUID(),
          data: { ...entry },
        });
      },
    });
    this.delegationChains.hydrate(
      rebuildChainsFromTranscript(this.transcriptHistory),
    );
    // Parts: [0] is the product persona; [1:] are operational rules a custom
    // SYSTEM.md must not remove (tool guidance, delegation, scratch, skills).
    const defaultSystemPromptParts = [
      DEFAULT_RUNTIME_SYSTEM_PROMPT,
      // Workflow rules.
      "Complete the requested work and relevant checks without expanding scope. Preserve unrelated user changes. Resolve recoverable blockers yourself.",
      // Visibility rules.
      "Before each tool batch, briefly state its purpose. Keep the user informed during long work. The final response must state the outcome, verification, and remaining blockers. Never claim actions or checks you did not perform.",
      // File-reference formatting.
      "File references: when citing a real local file, use a Markdown link with a short label and the exact absolute path as its target, e.g. [file.ts](/workspace/src/file.ts:42). Add only a starting line (:line or :line:column) when useful; do not use ranges or GitHub #L anchors. Wrap destinations containing spaces in angle brackets. Do not wrap links in backticks or use file://, vscode://, or https:// for local files. Link only to existing files in the accessible workspace; mention unavailable or other-repository files as code text.",
      // Delegation steering (ADR 0089).
      ...(this.subagents.length
        ? [
            `## Delegation
Do the work yourself by default. Delegate only bounded, independent tasks with a clear benefit over direct execution.
No recursive delegation, duplicate work, or agent debates.
Allow at most one optional review pass unless the user requests more. Fix and retest concrete, in-scope defects without restarting broad reviews.
Do not invent objections or turn speculative risks into blockers. Stop when the requested work is complete and relevant checks pass, or report a genuine blocker.`,
            ...(this.subagentModelSummary()
              ? [this.subagentModelSummary()!]
              : []),
          ]
        : []),
      // Editing workflow.
      `Editing workflow: inside the advertised workspace, use Edit for small, uniquely anchored changes and Write for new files or intentional whole-file rewrites. Never modify the same path concurrently. Do not use shell apply_patch, git apply, patch, or hand-edited unified-diff files. On failure, diagnose the cause, refresh content or anchors with Read or a complete tool-provided reveal when needed, and correct the payload before retrying. After three failed edit attempts on the same path in one user turn, stop editing that path, report the exact error, and continue unblocked work. For an authorized worktree outside the advertised workspace, use a guarded, deterministic Bash edit that aborts on unexpected content, then verify the diff.`,
      // Shell dialect and scratch variable are selected by the Node Host.
      commandShellGuidance(this.commandShell, this.scratchDir),
      // Session scratch directory (D114).
      ...(this.scratchDir
        ? [
            `Your scratch directory for this session is \`${formatScratchDirForShell(this.commandShell, this.scratchDir)}\` (in Bash: ${shellScratchVariable(this.commandShell)}). Store ad-hoc temporary and intermediate files there using absolute paths. Workspace writes must be task-related project files or required toolchain outputs. Scratch persists across turns and is deleted with the session.`,
          ]
        : []),
      // Inline visualizations (ADR gen-ui-inline-visualization).
      ...(this.visualizationsDir
        ? [
            `Visualization directory (absolute paths only, .html fragments only; see the ${GEN_UI_SKILL_ID} skill): \`${this.visualizationsDir}\``,
          ]
        : []),
      // Isolated session (ADR 0329).
      ...(this.workspaceRoot ? [isolatedWorkspaceGuidance()] : []),
    ];
    // A custom SYSTEM.md replaces only the product persona line, never the
    // operational rules in the default parts: tool guidance, delegation
    // steering and scratch mechanics keep the desktop working (issue #542).
    this.baseSystemPrompt = [
      (
        opts.customSystemPrompt?.replace ??
        opts.systemPrompt ??
        DEFAULT_RUNTIME_SYSTEM_PROMPT
      ).trim(),
      ...defaultSystemPromptParts.slice(1),
    ].join("\n\n");
    this.refreshToolDeclarationPolicy();
    this.restoreDeferredToolsFromContext();
    const tools = this.declaredTools();
    this.agent = new Agent({
      identity: DESKTOP_AGENT_IDENTITY,
      streamFn: (m, context, options) => {
        this.setAgentActivity({ phase: "waiting-model", since: Date.now() });
        this.providerResponseStatus = undefined;
        this.providerRetryHeaders = undefined;
        this.providerRequestBytes = undefined;
        this.providerRequestMessages = context.messages?.length;
        // Park what this request is expected to cost, so the usage report that
        // settles it can be measured against it (`contextBudget` corrects the
        // same shape).
        // The target model travels with the estimate: hosted search only
        // costs what this model's adapter will actually replay.
        this.inFlightContextEstimate = estimateContextTokens(
          context.messages ?? [],
          m,
        );
        // A new model request starts a new transport streak: the evidence that
        // justified a rebuild does not carry into the next request (issue #234).
        this.providerFetchFailure = undefined;
        this.providerTransportHealth.reset();
        const requestOptions: SimpleStreamOptions = withProviderHeaders(
          withOpenCodeSessionHeaders(
            {
              ...options,
              cacheRetention: options?.cacheRetention ?? this.cacheRetention,
              maxRetries: PROVIDER_REQUEST_MAX_RETRIES,
              sessionId: this.sessionId,
              // pi-ai only exposes onResponse after a request succeeds. Capture the
              // failed response separately so a 429 can honor Retry-After headers,
              // and capture the transport cause of a rejection while the original
              // Error still exists (issue #234).
              fetch: providerRequestFetch(
                m.api,
                captureProviderResponse(
                  options?.fetch,
                  (response, requestBytes, failure) => {
                    this.providerResponseStatus = response?.status;
                    this.providerRequestBytes = requestBytes;
                    this.providerFetchFailure = failure;
                    if (failure) this.recoverProviderTransport(failure);
                    // A gateway 502/503 can also state Retry-After, so keep headers
                    // for every status whose delay is usable, not only for 429.
                    this.providerRetryHeaders = carriesRetryDelayHeaders(
                      response?.status,
                    )
                      ? response?.headers
                      : undefined;
                  },
                ),
                this.provider.authKind,
              ),
              onResponse: async (response, responseModel) => {
                this.providerResponseStatus = response.status;
                await options?.onResponse?.(response, responseModel);
              },
            },
            {
              ...openCodeEndpointFromProvider(this.provider, m),
              sessionId: this.sessionId,
            },
          ),
          mergeProviderHeaders(
            copilotRequestHeaders(this.provider, context),
            this.provider.headers,
          ),
          m.api,
        );
        // Only main turns ask for the priority tier: subagents, compaction and
        // one-shot requests build their own options and keep the default.
        const hookedOptions = withFastModeOptions(
          withSessionAffinityOptions(
            this.withExtensionProviderHooks(requestOptions, m),
            {
              provider: this.provider,
              api: m.api,
              baseUrl: m.baseUrl,
              sessionId: this.sessionId,
            },
          ),
          m.api,
          this.fastMode,
        );
        // The watchdog must be able to *stop* what it abandons. It wraps the
        // retry adapter, so draining alone would let the adapter wake from its
        // backoff and open a second request for this turn while the runtime is
        // already re-running the turn — two provider requests and two bills for
        // one answer. So the stall trips a signal this request owns, combined
        // with pi's own run signal (Stop must keep working): the adapter refuses
        // to start an attempt on an aborted signal, and its backoff sleep rejects.
        const stallAbort = new AbortController();
        // Both output clamps, ours and pi-ai's inside `streamSimple`, must see
        // the instructions the adapter sends, not every superseded snapshot.
        const requestContext = requestTranscript(m, context);
        const transformDrop = detectTransformReasoningDrops(requestContext.messages, m);
        this.pendingTransformReasoningDrops = transformDrop ? [transformDrop] : [];
        const {
          signal: _warmSignal,
          onResponse: _warmOnResponse,
          onPayload: _warmOnPayload,
          ...warmBaseOptions
        } = hookedOptions;
        const warmRevision = ++this.cacheContextRevision;
        this.lastCacheTtlMs = getPromptCacheTtlMs(m, hookedOptions);
        this.cacheWarmer.start(
          { model: m, context: requestContext, options: warmBaseOptions },
          () => !this.disposed && this.cacheContextRevision === warmRevision,
        );
        const attemptOptions: SimpleStreamOptions = {
          ...hookedOptions,
          // Cap the output budget at the pi-desktop layer so the estimate
          // holds for both adapter branches: `streamSimple` re-derives
          // max_tokens, but the low-level `stream` path used by
          // `thinkingLevel: "omit"` would otherwise send it untouched, and
          // both consume an estimate that under-counts CJK text (issue B).
          maxTokens: clampOutputToContext(m, requestContext, hookedOptions.maxTokens),
          signal: AbortSignal.any([
            ...(hookedOptions.signal ? [hookedOptions.signal] : []),
            stallAbort.signal,
          ]),
        };
        const usageTurnId = this.turnId;
        const retryStream = createProviderRetryStream(
          m,
          requestContext,
          attemptOptions,
          (retryOptions) => accountModelStream(m, () =>
            this.thinkingLevel === "omit"
              ? this.models.stream(omitThinkingModel(m), requestContext, retryOptions)
              : this.models.streamSimple(m, requestContext, retryOptions), {
                providerId: this.provider.id,
                nativeCost: this.provider.modelConfig?.nativeCost,
                onUsage: (usage) => this.emit({ type: "usage", usage }, usageTurnId),
              }),
          {
            claim: (error, phase) => this.claimProviderRetry(error, phase),
            headers: () => this.providerRetryHeaders,
            status: () => this.providerResponseStatus,
            failure: () => this.providerFetchFailure,
            onRetry: ({ error, attempt, delayMs }) => {
              this.setAgentActivity({
                phase: "retrying",
                since: Date.now(),
                attempt,
                ...(this.infiniteProviderRetry ? { infinite: true } : {}),
                retryDelayMs: delayMs,
                error: this.retryActivityError(error),
              });
            },
          },
        );
        // Zero-event idle watchdog: a stream that emits nothing for the
        // configured budget ends as a STREAM_FAILED error and re-enters the
        // shared transient retry path instead of hanging the turn on a
        // connection the provider never closes.
        return this.uniqueToolCalls(
          withStreamIdleTimeout(retryStream, m, streamIdleTimeoutMs(), () => stallAbort.abort()),
          context.messages,
        );
      },
      // A vendor account has no long-lived key. Leaving it unset keeps pi-ai
      // from overriding the auth the provider just resolved for this request.
      getApiKey: async () => runtimeApiKey || undefined,
      // The provider's rule that a tool-call id is unique is enforced here, on
      // the last view before the wire: the request is the only place it can be
      // guaranteed for both a rebuilt context and one that grew in this process.
      convertToLlm: async (messages) => {
        await this.systemJournal.persist(messages, this.fullEntries, async (message) => {
          await this.host.call("session.appendMessage", {
            sessionId: this.sessionId, turnId: this.turnId, message,
          });
        });
        return alignRetainedReasoningIdentity(
          convertToLlm(this.dropDuplicateToolCalls(messages)), this.reasoningReplayIdentity(),
        );
      },
      prepareRequest: ({ context }) => this.prepareToolDeclarations(context),
      // Extensions see every provider request, including the first one of a
      // run, which `prepareNextTurn` never reaches (spec 16 §6, issue #1838).
      transformContext: (messages) => this.extensionContext(messages),
      prepareNextTurnWithContext: (context, signal) =>
        this.prepareNextTurn(context, signal),
      afterToolCall: async (context) => this.afterToolCall(context),
      initialState: {
        model,
        tools: [],
        thinkingLevel: agentThinkingLevel(this.thinkingLevel),
        messages: initialSystemTranscript(this.composeSystemPrompt(), tools, this.liveSessionContext().messages, this.composedSections),
      },
      // Plan transitions must be the only tool call in an assistant batch.
      // Sequential execution also makes the host-confirmed mode change visible
      // before the next model request in the same run.
      beforeToolCall: (context) => this.beforeToolCall(context),
      // pi prepares the entire parallel batch in source order before launching
      // execution. Any sequential member still makes the whole batch sequential.
      toolExecution: "parallel",
      steeringMode: "all",
      // pi-agent-core 0.87 replaces shouldStopAfterTurn with finishTurn. A
      // queued renderer prompt ends a completed turn at the next boundary,
      // without treating an error or abort as a graceful stop.
      finishTurn: async ({ message }) => {
        if (!this.gracefulStopRequested) return;
        if (message.stopReason === "error" || message.stopReason === "aborted") return;
        this.gracefulStopRequested = false;
        return { action: "end" };
      },
    });

    // Avoid Pi inserting a tool-only baseline ahead of restored legacy rows.
    this.setAgentTools(tools);

    // pi awaits every listener, so a throw here would reject the run in
    // progress and, with nothing awaiting that rejection, could take the whole
    // sidecar down. Contain it: log with the session attached and let the
    // loop continue; a handler that failed on one event still sees the next.
    this.agent.subscribe((event) =>
      this.handleAgentEvent(event).catch((error: unknown) => {
        this.logEventHandlerFailure(event, error);
      }),
    );
  }

  private logEventHandlerFailure(event: AgentEvent, error: unknown): void {
    const detail =
      error instanceof Error
        ? `${error.name}: ${error.message}${error.stack ? `\n${error.stack}` : ""}`
        : String(error);
    process.stderr.write(
      `[agent-runtime] event handler failed (session=${this.sessionId} turn=${this.turnId} event=${event.type}): ${detail}\n`,
    );
  }

  /** Update the opt-in retry policy without rebuilding an idle runtime. */
  setInfiniteProviderRetry(enabled: boolean): void {
    if (this.disposed) throw new Error("runtime disposed");
    this.infiniteProviderRetry = enabled;
  }

  /** Apply updated cache-warming mode and reconcile any active timer immediately. */
  setCacheWarmingMode(mode: CacheWarmingMode): void {
    if (this.disposed) throw new Error("runtime disposed");
    this.cacheWarmingMode = mode;
    this.cacheWarmer.onModeChanged();
  }

  /** Apply updated prompt cache retention preference for subsequent turns. */
  setCacheRetention(retention: PromptCacheRetention): void {
    if (this.disposed) throw new Error("runtime disposed");
    this.cacheRetention = retention;
  }

  /** Apply the session `/fast` switch to the next turn of a reused runtime. */
  setFastMode(enabled: boolean): void {
    if (this.disposed) throw new Error("runtime disposed");
    this.fastMode = enabled;
  }

  /** Refresh catalog instructions without changing the running session owner. */
  setPluginSkills(skills: PluginSkillDef[]): void {
    if (this.disposed) throw new Error("runtime disposed");
    if (this.getStatus().isRunning) throw new Error("cannot update skills during an active turn");
    const sorted = [...skills].sort((left, right) => left.id.localeCompare(right.id));
    if (pluginSkillsDigest(this.pluginSkills) === pluginSkillsDigest(sorted)) return;
    this.pluginSkills = sorted;
    this.rebuildToolCatalog();
    this.setAgentTools(this.activeTools());
    this.setAgentSystemPrompt(this.composeSystemPrompt());
  }

  /** Switch the planning state on this Agent without creating another Agent. */
  setMode(mode: Mode): void {
    if (this.disposed) throw new Error("runtime disposed");
    // Plan and Goal are both contract-negotiating states (D198); only Agent
    // executes freely.
    const kind = proposalKindForMode(mode);
    const planningState: PlanningState = kind ? "planning" : "inactive";
    const details = kind ? { kind } : {};
    if (this.mode === mode) {
      this.setPlanningState(planningState, details);
      return;
    }
    this.mode = mode;
    this.activeDeferredToolNames.clear();
    this.rebuildToolCatalog();
    this.restoreDeferredToolsFromContext();
    this.setAgentSystemPrompt(this.composeSystemPrompt());
    this.setAgentTools(this.activeTools());
    this.setPlanningState(planningState, details);
  }

  getMode(): Mode {
    return this.mode;
  }

  private agentUsesTranscriptSystemMessages(): boolean {
    if (this.usesTranscriptSystemMessagesCache !== undefined) {
      return this.usesTranscriptSystemMessagesCache;
    }
    let current: object | null = this.agent.state as unknown as object;
    while (current) {
      const descriptor = Object.getOwnPropertyDescriptor(current, "systemPrompt");
      if (descriptor) {
        const result = typeof descriptor.get === "function" && !descriptor.set;
        this.usesTranscriptSystemMessagesCache = result;
        return result;
      }
      current = Object.getPrototypeOf(current) as object | null;
    }
    this.usesTranscriptSystemMessagesCache = false;
    return false;
  }

  private setAgentSystemPrompt(prompt: string): void {
    if (!this.agentUsesTranscriptSystemMessages()) {
      (this.agent.state as unknown as { systemPrompt: string }).systemPrompt = prompt;
      return;
    }
    this.agent.state.messages = prompt === this.composedSystemPrompt
      ? syncSystemSections(this.agent.state.messages, this.composedSections)
      : replaceSystemPrompt(this.agent.state.messages, prompt);
  }

  private setAgentMessages(messages: AgentMessage[]): void {
    if (!this.agentUsesTranscriptSystemMessages()) {
      this.agent.state.messages = messages;
      return;
    }
    this.agent.state.messages = rebuildSystemTranscript(
      this.agent.state.messages.filter((message) => message.role !== "system" || !this.systemJournal.isPersisted(message)), messages,
    );
  }

  /** Steering is consumed after next-turn preparation; sync before dispatch. */
  private prepareToolDeclarations(context: AgentContext): AgentLoopTurnUpdate {
    const tools = this.declaredTools();
    let messages = context.messages;
    const changes = getToolStateChanges(getCurrentTools(messages), tools.map(toToolDeclaration));
    if (changes.toolsAdded.length || changes.toolsRemoved.length) {
      messages = [...messages, {
        role: "system", content: "", ...changes, timestamp: Date.now(),
      }];
    }
    if (this.trackToolActivation && this.declarationPolicy) {
      messages = syncToolActivation(messages, toolActivationSection(
        this.declarationPolicy.key, this.activeDeferredToolNames,
      ));
    }
    for (const message of messages.slice(context.messages.length)) {
      this.agent.state.messages.push(message);
    }
    return { context: { ...context, messages, tools } };
  }

  private setAgentTools(tools: AgentTool[]): void {
    this.agent.state.tools = this.declarationPolicy?.tools ?? tools;
    if (this.trackToolActivation && this.declarationPolicy) {
      const section = toolActivationSection(this.declarationPolicy.key, this.activeDeferredToolNames);
      this.composedSections = { ...this.composedSections, [TOOL_ACTIVATION_SECTION]: section };
      this.composedSystemPrompt = Object.values(this.composedSections).filter(Boolean).join("\n\n");
      this.agent.state.messages = syncToolActivation(this.agent.state.messages, section);
    }
  }

  private agentSystemPromptContent(): string {
    return this.agentUsesTranscriptSystemMessages()
      ? systemPromptContent(this.agent.state.messages)
      : this.agent.state.systemPrompt;
  }

  private composeSystemPrompt(): string {
    const projectPrompt = projectInstructionsPrompt(this.projectInstructions);
    const memoryPrompt = projectMemoryPrompt(this.projectMemory);
    const optionalToolsPrompt = this.optionalToolsPrompt();
    this.composedSections = {
      runtime: this.baseSystemPrompt,
      ...(this.trackToolActivation && this.declarationPolicy ? {
        [TOOL_ACTIVATION_SECTION]: toolActivationSection(this.declarationPolicy.key, this.activeDeferredToolNames),
      } : {}),
      ...pluginSkillsPromptSections(this.pluginSkills),
      // The resumable-delegation list deliberately stays out: it changes on
      // every settlement, and a system-prompt change rewrites the request
      // prefix provider prompt caches key on (ADR 0337). `TaskList` carries it
      // instead, so the parent pays for it only when it reads it.
      context: composeModeSystemPrompt(this.mode, [
        ...(this.customSystemPrompt?.append ? [this.customSystemPrompt.append] : []),
        ...(optionalToolsPrompt ? [optionalToolsPrompt] : []),
        ...(projectPrompt ? [projectPrompt] : []),
        ...(memoryPrompt ? [memoryPrompt] : []),
      ].join("\n\n")),
    };
    const composed = Object.values(this.composedSections).filter(Boolean).join("\n\n");
    this.composedSystemPrompt = composed;
    return composed;
  }
  /**
   * Host failures and mutation-failure termination are recorded per tool-call
   * id while the call runs; this is where they reach pi's tool-error channel.
   * Subagents reuse it so a delegate's host failure behaves like the parent's.
   */
  private resolveOwnToolOutcome({
    toolCall,
  }: AfterToolCallContext): SubagentToolOutcome | undefined {
    const terminate = this.terminatingToolCalls.delete(toolCall.id);
    const failed = this.failedHostToolCalls.delete(toolCall.id);
    const error = this.delegations.takeMutationTermination(toolCall.id);
    if (!failed) return terminate ? { terminate: true } : undefined;
    return {
      isError: true,
      ...(terminate ? { terminate: true } : {}),
      ...(error ? { error } : {}),
    };
  }

  private async afterToolCall(
    context: AfterToolCallContext,
  ): Promise<AfterToolCallResult | undefined> {
    const own = this.resolveOwnToolOutcome(context);
    const fromExtensions = await this.extensionToolResult(context, own);
    if (!fromExtensions) return own;
    return { ...(own ?? {}), ...fromExtensions };
  }

  /** `tool_call` hook: an extension may block a call with a reason (spec 16 §6). */
  private get extensionBridgeHost(): RuntimeExtensionBridgeHost {
    const runtime = this;
    return {
      get sessionId() { return runtime.sessionId; },
      get host() { return runtime.host; },
      get agent() { return runtime.agent; },
      get trustedExtensionSpecs() { return runtime.trustedExtensionSpecs; },
      get deferredToolNames() { return runtime.deferredToolNames; },
      get activeDeferredToolNames() { return runtime.activeDeferredToolNames; },
      get projectPath() { return runtime.projectPath; },
      get workspaceRoot() { return runtime.workspaceRoot; },
      get scratchDir() { return runtime.scratchDir; },
      get mode() { return runtime.mode; },
      get disposed() { return runtime.disposed; },
      get runCancelled() { return runtime.runCancelled; },
      get provider() { return runtime.provider; },
      set provider(v) { runtime.provider = v; },
      get model() { return runtime.model; },
      set model(v) { runtime.model = v; },
      get models() { return runtime.models; },
      set models(v) { runtime.models = v; },
      get matchDigest() { return runtime.matchDigest; },
      set matchDigest(v) { runtime.matchDigest = v; },
      get thinkingLevel() { return runtime.thinkingLevel; },
      set thinkingLevel(v) { runtime.thinkingLevel = v; },
      get fastMode() { return runtime.fastMode; },
      set fastMode(v) { runtime.fastMode = v; },
      get extensionRunner() { return runtime.extensionRunner; },
      set extensionRunner(v) { runtime.extensionRunner = v; },
      get trustedExtensionLoad() { return runtime.trustedExtensionLoad; },
      set trustedExtensionLoad(v) { runtime.trustedExtensionLoad = v; },
      get extensionSessionName() { return runtime.extensionSessionName; },
      set extensionSessionName(v) { runtime.extensionSessionName = v; },
      get extensionTurnIndex() { return runtime.extensionTurnIndex; },
      set extensionTurnIndex(v) { runtime.extensionTurnIndex = v; },
      get extensionProviderHeaders() { return runtime.extensionProviderHeaders; },
      set extensionProviderHeaders(v) { runtime.extensionProviderHeaders = v; },
      get pendingModelCompaction() { return runtime.pendingModelCompaction; },
      set pendingModelCompaction(v) { runtime.pendingModelCompaction = v; },
      get toolCatalog() { return runtime.toolCatalog; },
      set toolCatalog(v) { runtime.toolCatalog = v; },
      isIdle: () => runtime.isIdle(),
      abort: () => runtime.abort(),
      contextBudget: (messages) => runtime.contextBudget(messages),
      activeTools: () => runtime.activeTools(),
      setAgentTools: (tools) => runtime.setAgentTools(tools),
      composeSystemPrompt: () => runtime.composeSystemPrompt(),
      setAgentSystemPrompt: (prompt) => runtime.setAgentSystemPrompt(prompt),
      rebuildToolCatalog: () => runtime.rebuildToolCatalog(),
      extensionCwd: () => runtime.extensionCwd(),
      extensionProviderFor: (agent, model) => runtime.extensionProviderFor(agent, model),
      applyExtensionAgent: (agent, model) => runtime.applyExtensionAgent(agent, model),
      setExtensionModel: (model, signal) => runtime.setExtensionModel(model, signal),
      extensionModelRegistry: () => runtime.extensionModelRegistry(),
      createExtensionBridge: () => runtime.createExtensionBridge(),
      loadTrustedExtensionsForSession: () => runtime.loadTrustedExtensionsForSession(),
    };
  }

  private async extensionToolCall(context: BeforeToolCallContext): Promise<BeforeToolCallResult | undefined> {
    return runExtensionToolCall(this.extensionBridgeHost, context);
  }

  private async extensionToolResult(context: AfterToolCallContext, own: AfterToolCallResult | undefined): Promise<AfterToolCallResult | undefined> {
    return runExtensionToolResult(this.extensionBridgeHost, context, own);
  }

  private async extensionContext(messages: AgentMessage[]): Promise<AgentMessage[]> {
    return runExtensionContext(this.extensionBridgeHost, messages);
  }

  private forwardAgentEventToExtensions(event: AgentEvent): void {
    forwardEventToExtensions(this.extensionBridgeHost, event);
  }

  private async beforeToolCall(
    context: BeforeToolCallContext,
  ): Promise<BeforeToolCallResult | undefined> {
    if (this.deferredToolNames.has(context.toolCall.name) && !this.activeDeferredToolNames.has(context.toolCall.name)) {
      return { block: true, reason: `Call ${TOOL_SEARCH_NAME} to activate ${context.toolCall.name} before using it. A tool declaration does not grant execution permission.` };
    }
    const toolCalls = (context.assistantMessage.content as Array<{ type?: string }>).filter(
      (block) => block.type === "toolCall",
    );
    const transition = modeTransitionToolNames.has(context.toolCall.name);
    const transitionInBatch = toolCalls.some((block) =>
      modeTransitionToolNames.has((block as { name?: string }).name ?? ""),
    );
    if (transitionInBatch && toolCalls.length !== 1) {
      return {
        block: true,
        reason: `${[...modeTransitionToolNames].join(", ")} must be the only tool call in the assistant message.`,
      };
    }
    if (!transition) {
      if (!this.isToolAllowedInMode(context.toolCall.name)) {
        return { block: true, reason: modeToolDenial(context.toolCall.name, this.mode) };
      }
      const blocked = await this.extensionToolCall(context);
      if (blocked?.block) return blocked;
      await this.preparePathToolCall(context);
      return undefined;
    }
    const enterKind = enterToolKind(context.toolCall.name);
    if (enterKind && this.mode !== "agent") {
      return {
        block: true,
        reason: `${context.toolCall.name} is available only in Agent mode.`,
      };
    }
    const submitKind = submitToolKind(context.toolCall.name);
    if (submitKind && this.mode !== submitKind) {
      return {
        block: true,
        reason: `${context.toolCall.name} is available only in ${modeLabel(submitKind)} mode.`,
      };
    }
    return undefined;
  }

  private setPlanningState(
    state: PlanningState,
    details: {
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
    } = {},
  ): void {
    this.planningState = state;
    this.pendingPlanId = details.proposalId;
    this.emit({ type: "planning_state", state, ...details });
  }

  /** True when this runtime can be reused for a prompt with the given config. */
  matches(config: RuntimeMatchConfig): boolean {
    return (
      !this.disposed &&
      matchesRuntimeDigest(
        this.matchDigest,
        {
          mode: this.mode,
          thinkingLevel: this.thinkingLevel,
          provider: this.provider,
        },
        config,
      )
    );
  }

  /**
   * Load the enabled trusted extensions (D387). Called once by the sidecar
   * after construction; a failing entry is reported through diagnostics and
   * never fails the session.
   */
  async loadTrustedExtensions(): Promise<void> {
    await loadRuntimeTrustedExtensions(this.extensionBridgeHost);
  }

  private async loadTrustedExtensionsForSession(): Promise<void> {
    await loadRuntimeTrustedExtensionsForSession(this.extensionBridgeHost);
  }

  /** Run a registered extension slash command in this session (spec 16 §8). */
  async runTrustedExtensionCommand(name: string, args: string): Promise<{ handled: boolean }> {
    return execTrustedExtensionCommand(this.extensionBridgeHost, name, args);
  }

  private extensionProviderFor(agent: RegisteredTrustedExtensionAgent, model: Model<Api>): RuntimeProviderConfig {
    return buildExtensionProviderFor(this.extensionBridgeHost, agent, model);
  }

  private applyExtensionAgent(agent: RegisteredTrustedExtensionAgent, model: Model<Api>): void {
    applyRuntimeExtensionAgent(this.extensionBridgeHost, agent, model);
  }

  async activateTrustedExtensionAgent(agentKey: string, modelId: string): Promise<boolean> {
    return activateRuntimeExtensionAgent(this.extensionBridgeHost, agentKey, modelId);
  }

  private async setExtensionModel(model: unknown, signal?: AbortSignal): Promise<boolean> {
    return applyExtensionModel(this.extensionBridgeHost, model, signal);
  }

  private isIdle(): boolean {
    return !this.agentActivity && !this.agent.state.isStreaming;
  }

  private extensionModelRegistry(): Record<string, unknown> {
    return buildExtensionModelRegistry(this.extensionBridgeHost);
  }

  getTrustedExtensionReports() {
    return readTrustedExtensionReports(this.extensionBridgeHost);
  }

  private extensionCwd(): string {
    return resolveExtensionCwd(this.extensionBridgeHost);
  }

  private createExtensionBridge(): TrustedExtensionBridge {
    return buildRuntimeExtensionBridge(this.extensionBridgeHost);
  }

  private get sessionHistoryHost(): RuntimeSessionHistoryHost {
    const runtime = this;
    return {
      get sessionId() { return runtime.sessionId; },
      get provider() { return runtime.provider; },
      get model() { return runtime.model; },
      get systemJournal() { return runtime.systemJournal; },
      get fullEntries() { return runtime.fullEntries; },
      get fullEntryIds() { return runtime.fullEntryIds; },
      get activeCompaction() { return runtime.activeCompaction; },
      getCurrentAssistant: () => runtime.currentAssistant,
      setCurrentAssistant: (message) => { runtime.currentAssistant = message; },
      emit: (event, turnId) => runtime.emit(event, turnId),
    };
  }

  private historyToEntries(history: UiMessage[]): MessageEntry[] {
    return convertHistoryToEntries(this.sessionHistoryHost, history);
  }

  private dropDuplicateToolCalls(messages: AgentMessage[]): AgentMessage[] {
    return dropDuplicateToolCallsForSession(this.sessionId, messages);
  }

  private entriesWithCompaction(
    checkpoint: ContextCompactionRecord | undefined = this.activeCompaction,
  ): Entry[] {
    return buildEntriesWithCompaction(this.sessionHistoryHost, checkpoint);
  }

  private appendLiveEntry(id: string, message: AgentMessage): void {
    appendRuntimeLiveEntry(this.sessionHistoryHost, id, message);
  }

  private get toolSpecsHost(): RuntimeToolSpecsHost {
    const runtime = this;
    return {
      get sessionId() { return runtime.sessionId; },
      get turnId() { return runtime.turnId; },
      get host() { return runtime.host; },
      get hostTaskLeases() { return runtime.hostTaskLeases; },
      get provider() { return runtime.provider; },
      get mode() { return runtime.mode; },
      get pluginTools() { return runtime.pluginTools; },
      get delegations() { return runtime.delegations; },
      get writeLocks() { return runtime.writeLocks; },
      get instructionExecution() { return runtime.instructionExecution; },
      get preparedPathToolArgs() { return runtime.preparedPathToolArgs; },
      get builtinTools() { return runtime.builtinTools; },
      get activeToolProgressCleanups() { return runtime.activeToolProgressCleanups; },
      get activeToolAborts() { return runtime.activeToolAborts; },
      get failedHostToolCalls() { return runtime.failedHostToolCalls; },
      get mutationOwners() { return runtime.mutationOwners; },
      get mutationFailureCounts() { return runtime.mutationFailureCounts; },
      get mutationRecoveryGraces() { return runtime.mutationRecoveryGraces; },
      get terminatingToolCalls() { return runtime.terminatingToolCalls; },
      get pendingMutationTermination() { return runtime.pendingMutationTermination; },
      set pendingMutationTermination(v) { runtime.pendingMutationTermination = v; },
      get scratchDir() { return runtime.scratchDir; },
      get visualizationsDir() { return runtime.visualizationsDir; },
      get projectPath() { return runtime.projectPath; },
      get workspaceRoot() { return runtime.workspaceRoot; },
      get commandShell() { return runtime.commandShell; },
      get pluginSkills() { return runtime.pluginSkills; },
      get subagents() { return runtime.subagents; },
      get compactionEnabled() { return runtime.compactionEnabled; },
      get extensionRunner() { return runtime.extensionRunner; },
      pathLockKey: (toolCallId, params) => runtime.pathLockKey(toolCallId, params),
      loadPathInstructions: (toolName, params, apply) => runtime.loadPathInstructions(toolName, params, apply),
      waitForBatchWritableDelegations: (toolCallId, signal) => runtime.waitForBatchWritableDelegations(toolCallId, signal),
      applyProjectInstructions: (resolved) => runtime.applyProjectInstructions(resolved),
      clearMutationRecovery: (owner) => runtime.clearMutationRecovery(owner),
      emit: (event, turnId) => runtime.emit(event, turnId),
      normalizeAskQuestions: (params) => runtime.normalizeAskQuestions(params),
      waitForAskTool: (request, signal) => runtime.waitForAskTool(request, signal),
      buildEnterModeTool: (kind) => runtime.buildEnterModeTool(kind),
      buildSubmitTool: (kind) => runtime.buildSubmitTool(kind),
      buildSubagentTool: () => runtime.buildSubagentTool(),
      buildSubagentWaitTool: () => runtime.buildSubagentWaitTool(),
      buildSubagentListTool: () => runtime.buildSubagentListTool(),
      buildSubagentStopTool: () => runtime.buildSubagentStopTool(),
      buildContextCompactionTool: () => runtime.buildContextCompactionTool(),
    };
  }

  private buildToolDefinitions(): AgentTool[] {
    return buildRuntimeToolDefinitions(this.toolSpecsHost);
  }

  private get toolSchedulerHost(): RuntimeToolSchedulerHost {
    const runtime = this;
    return {
      get sessionId() { return runtime.sessionId; },
      get host() { return runtime.host; },
      get agent() { return runtime.agent; },
      get mode() { return runtime.mode; },
      get model() { return runtime.model; },
      get provider() { return runtime.provider; },
      get pluginTools() { return runtime.pluginTools; },
      get delegations() { return runtime.delegations; },
      get mutationOwners() { return runtime.mutationOwners; },
      get builtinTools() { return runtime.builtinTools; },
      get preparedPathToolArgs() { return runtime.preparedPathToolArgs; },
      get codemodeStore() { return runtime.codemodeStore; },
      get pathInstructionClaims() { return runtime.pathInstructionClaims; },
      get pendingAskTools() { return runtime.pendingAskTools; },
      get projectPath() { return runtime.projectPath; },
      get baseProjectInstructions() { return runtime.baseProjectInstructions; },
      get projectInstructions() { return runtime.projectInstructions; },
      set projectInstructions(v) { runtime.projectInstructions = v; },
      isTaskReadOnly: (agentName) => { const def = runtime.subagents.find((s) => s.name === normalizeSubagentName(agentName)); return Boolean(def && !subagentCanMutate(def, resolveSubagentToolNames(def, [...runtime.toolCatalog.keys()]))); },
      get toolCatalog() { return runtime.toolCatalog; },
      set toolCatalog(v) { runtime.toolCatalog = v; },
      get deferredToolNames() { return runtime.deferredToolNames; },
      set deferredToolNames(v) { runtime.deferredToolNames = v; },
      get activeDeferredToolNames() { return runtime.activeDeferredToolNames; },
      set activeDeferredToolNames(v) { runtime.activeDeferredToolNames = v; },
      get declarationPolicy() { return runtime.declarationPolicy; },
      set declarationPolicy(v) { runtime.declarationPolicy = v; },
      get trackToolActivation() { return runtime.trackToolActivation; },
      set trackToolActivation(v) { runtime.trackToolActivation = v; },
      get activationHydrated() { return runtime.activationHydrated; },
      set activationHydrated(v) { runtime.activationHydrated = v; },
      buildToolDefinitions: () => runtime.buildToolDefinitions(),
      composeSystemPrompt: () => runtime.composeSystemPrompt(),
      setAgentSystemPrompt: (prompt) => runtime.setAgentSystemPrompt(prompt),
      setAgentTools: (tools) => runtime.setAgentTools(tools),
      liveSessionContext: () => runtime.liveSessionContext(),
      extensionToolCall: (context) => runtime.extensionToolCall(context),
      emit: (event, turnId, timestamp, options) => runtime.emit(event, turnId, timestamp, options),
      isToolAllowedInMode: (name) => runtime.isToolAllowedInMode(name),
      isPlanSafePluginTool: (name) => runtime.isPlanSafePluginTool(name),
      isCoreTool: (name) => runtime.isCoreTool(name),
      activeTools: () => runtime.activeTools(),
      compactToolDescription: (description) => runtime.compactToolDescription(description),
      toolCatalogDescription: (tool) => runtime.toolCatalogDescription(tool),
      buildToolSearchTool: () => runtime.buildToolSearchTool(),
      refreshToolDeclarationPolicy: () => runtime.refreshToolDeclarationPolicy(),
      findDeferredTools: (query) => runtime.findDeferredTools(query),
      activateDeferredTools: (names) => runtime.activateDeferredTools(names),
      restoreDeferredToolsFromContext: () => runtime.restoreDeferredToolsFromContext(),
      waitForBatchWritableDelegations: (toolCallId, signal) => runtime.waitForBatchWritableDelegations(toolCallId, signal),
      preparePathToolCall: (context, apply, builtinToolNames) => runtime.preparePathToolCall(context, apply, builtinToolNames),
      loadPathInstructions: (toolName, params, apply) => runtime.loadPathInstructions(toolName, params, apply),
      applyProjectInstructions: (resolved) => runtime.applyProjectInstructions(resolved),
    };
  }

  private rebuildToolCatalog(): void {
    rebuildSchedulerToolCatalog(this.toolSchedulerHost);
  }

  private refreshToolDeclarationPolicy(): void {
    refreshSchedulerToolDeclarationPolicy(this.toolSchedulerHost);
  }

  private declaredTools(): AgentTool[] {
    return listDeclaredTools(this.toolSchedulerHost);
  }

  private isPlanSafePluginTool(name: string): boolean {
    return checkIsPlanSafePluginTool(this.toolSchedulerHost, name);
  }

  private isToolAllowedInMode(name: string): boolean {
    return checkIsToolAllowedInMode(this.toolSchedulerHost, name);
  }

  private isCoreTool(name: string): boolean {
    return checkIsCoreTool(this.toolSchedulerHost, name);
  }

  private activeTools(): AgentTool[] {
    return listActiveTools(this.toolSchedulerHost);
  }

  private optionalToolsPrompt(): string {
    return formatOptionalToolsPrompt(this.toolSchedulerHost);
  }

  private compactToolDescription(description: string): string {
    return formatCompactToolDescription(this.toolSchedulerHost, description);
  }

  private toolCatalogDescription(tool: AgentTool): string {
    return formatToolCatalogDescription(this.toolSchedulerHost, tool);
  }

  private buildToolSearchTool(): AgentTool {
    return createToolSearchTool(this.toolSchedulerHost);
  }

  private get delegationModels(): DelegationModels {
    return createDelegationModels({
      getSubagentProviders: () => this.subagentProviders,
      getSubagentModelKeys: () => this.subagentModelKeys,
      getSubagentOverrideProviders: () => this.subagentOverrideProviders,
      getProvider: () => this.provider,
    });
  }

  private subagentProvider(definition: SubagentDefinition): RuntimeProviderConfig | undefined {
    return resolveSubagentProvider(this.delegationModels, definition);
  }

  private isSessionModelOverride(key: string): boolean {
    return checkSessionModelOverride(this.provider, key);
  }

  private isDefinitionPinOverride(definition: SubagentDefinition, key: string): boolean {
    return checkDefinitionPinOverride(definition, key);
  }

  private availableSubagentModelKeys(): string[] {
    return listAvailableSubagentModelKeys(this.delegationModels);
  }

  private subagentModelSummary(): string | undefined {
    return formatSubagentModelSummary(this.delegationModels);
  }

  private delegationModelKeyFor(provider: RuntimeProviderConfig): string | undefined {
    return resolveDelegationModelKeyFor(this.delegationModels, provider);
  }

  /** What the delegation tools in ./delegation-tools.ts need from a turn. */
  private get delegationToolContext(): DelegationToolContext {
    return createDelegationToolContext(this.delegations, this.delegationChains);
  }

  private get proposalToolContext(): ProposalToolContext {
    return {
      host: this.host,
      sessionId: this.sessionId,
      turnId: this.turnId,
      setMode: (mode) => this.setMode(mode),
      setPlanningState: (state, details) => this.setPlanningState(state, details),
    };
  }

  private buildEnterModeTool(kind: ProposalKind): AgentTool {
    return buildEnterModeTool(kind, this.proposalToolContext);
  }

  private get delegationSettlementHost(): DelegationSettlementHost {
    const runtime = this;
    return {
      get sessionId() { return runtime.sessionId; },
      get host() { return runtime.host; },
      get hostTaskLeases() { return runtime.hostTaskLeases; },
      get delegations() { return runtime.delegations; },
      get delegationChains() { return runtime.delegationChains; },
      get transcriptHistory() { return runtime.transcriptHistory; },
      get appendedDelegationRowIds() { return runtime.appendedDelegationRowIds; },
      getDisposed: () => runtime.disposed,
      getRunCancelled: () => runtime.runCancelled,
      getTurnHadError: () => runtime.turnHadError,
      getTurnEpoch: () => runtime.turnEpoch,
      getAgentActivity: () => runtime.agentActivity,
      setAgentActivity: (activity) => runtime.setAgentActivity(activity),
      clearAgentActivity: () => runtime.clearAgentActivity(),
      addTurnSubagentUsage: (usage) => {
        runtime.turnSubagentUsage = addUsage(runtime.turnSubagentUsage, usage);
      },
      clearMutationRecovery: (delegationId) => runtime.clearMutationRecovery(delegationId),
      emit: (event, turnId) => runtime.emit(event, turnId),
      publishDelegationSettlement: (record) => runtime.publishDelegationSettlement(record),
      terminateParentTurn: () => runtime.terminateParentTurn(),
      getPendingSteeringSize: () => runtime.pendingSteering.size,
      getSteeringWaitAbort: () => runtime.steeringWaitAbort,
      setSteeringWaitAbort: (controller) => {
        runtime.steeringWaitAbort = controller;
      },
      setRequestStartedAt: (ts) => {
        runtime.requestStartedAt = ts;
      },
      promptAgent: (text) => runtime.agent.prompt(text),
      waitForIdleAndSteering: () => runtime.waitForIdleAndSteering(),
      runPendingRecoveries: () => runtime.runPendingRecoveries(),
    };
  }

  private get delegationToolsBuilderHost(): DelegationToolsBuilderHost {
    const runtime = this;
    return {
      get sessionId() { return runtime.sessionId; },
      get host() { return runtime.host; },
      get hostTaskLeases() { return runtime.hostTaskLeases; },
      get workspaceRoot() { return runtime.workspaceRoot; },
      get scratchDir() { return runtime.scratchDir; },
      get commandShell() { return runtime.commandShell; },
      get pluginSkills() { return runtime.pluginSkills; },
      get subagents() { return runtime.subagents; },
      get provider() { return runtime.provider; },
      get thinkingLevel() { return runtime.thinkingLevel; },
      get infiniteProviderRetry() { return runtime.infiniteProviderRetry; },
      get subagentProviders() { return runtime.subagentProviders; },
      get subagentModelKeys() { return runtime.subagentModelKeys; },
      get toolCatalog() { return runtime.toolCatalog; },
      get builtinTools() { return runtime.builtinTools; },
      get delegations() { return runtime.delegations; },
      get delegationChains() { return runtime.delegationChains; },
      get transcriptHistory() { return runtime.transcriptHistory; },
      get failedHostToolCalls() { return runtime.failedHostToolCalls; },
      get mutationOwners() { return runtime.mutationOwners; },
      get instructionExecution() { return runtime.instructionExecution; },
      getProjectInstructions: () => runtime.projectInstructions,
      getSubagentOverrideProviders: () => runtime.subagentOverrideProviders,
      getDisposed: () => runtime.disposed,
      getRunCancelled: () => runtime.runCancelled,
      getTurnHadError: () => runtime.turnHadError,
      getTurnId: () => runtime.turnId,
      getTurnEpoch: () => runtime.turnEpoch,
      getPendingSteeringSize: () => runtime.pendingSteering.size,
      getSteeringWaitAbort: () => runtime.steeringWaitAbort,
      setSteeringWaitAbort: (controller) => {
        runtime.steeringWaitAbort = controller;
      },
      subagentProvider: (definition) => runtime.subagentProvider(definition),
      isSessionModelOverride: (key) => runtime.isSessionModelOverride(key),
      isDefinitionPinOverride: (definition, key) =>
        runtime.isDefinitionPinOverride(definition, key),
      availableSubagentModelKeys: () => runtime.availableSubagentModelKeys(),
      delegationModelKeyFor: (provider) => runtime.delegationModelKeyFor(provider),
      isToolAllowedInMode: (name) => runtime.isToolAllowedInMode(name),
      preparePathToolCall: (context, apply, builtinToolNames) =>
        runtime.preparePathToolCall(context, apply, builtinToolNames),
      resolveOwnToolOutcome: (context) => runtime.resolveOwnToolOutcome(context),
      onEvent: (envelope) => runtime.onEvent(envelope),
      noteDelegationActivity: (record, envelope) =>
        runtime.noteDelegationActivity(record, envelope),
      publishDelegationSettlement: (record) =>
        runtime.publishDelegationSettlement(record),
      finishDelegation: (record, result) =>
        finishDelegationRun(runtime.delegationSettlementHost, record, result),
      settleDelegateWorktree: (worktreeKey, merge, delegationId) =>
        settleDelegateWorktreeCall(runtime.delegationSettlementHost, worktreeKey, merge, delegationId),
      beginDelegationWait: (targets) => runtime.beginDelegationWait(targets),
      endDelegationWait: () => endDelegationWaitActivity(runtime.delegationSettlementHost),
    };
  }

  private subagentGuidance(
    definition: SubagentDefinition,
    instructions: ProjectInstructions | null | undefined = this.projectInstructions,
  ): string[] {
    return buildCoordinatorSubagentGuidance(this.delegationToolsBuilderHost, definition, instructions);
  }

  private runningDelegationIds(): Set<string> {
    return collectRunningDelegationIds(this.delegations);
  }

  private buildSubagentTool(): AgentTool {
    return buildCoordinatorSubagentTool(this.delegationToolsBuilderHost);
  }

  private scopeDelegateTools(
    tools: AgentTool[],
    definition: SubagentDefinition,
    mutationOwner: string,
    worktreeKeyOrApply?: string | ((instructions: ProjectInstructions | undefined) => void),
    applyInstructions?: (instructions: ProjectInstructions | undefined) => void,
    delegateCodemode?: {
      parentToolCallId: string;
      builtinToolNames: ReadonlySet<string>;
      emitDelegateEvent: (envelope: AgentEventEnvelope) => void;
    },
  ): AgentTool[] {
    return scopeCoordinatorDelegateTools(
      this.delegationToolsBuilderHost,
      tools,
      definition,
      mutationOwner,
      worktreeKeyOrApply,
      applyInstructions,
      delegateCodemode,
    );
  }

  private settleDelegation(record: DelegationRecord, result: SubagentRunResult): void {
    settleCoordinatorDelegation(this.delegationSettlementHost, record, result);
  }

  private publishDelegationSettlement(record: DelegationRecord): void {
    publishCoordinatorDelegationSettlement(this.delegationSettlementHost, record);
  }

  private runningDelegations(): DelegationRecord[] {
    return collectRunningDelegations(this.delegations);
  }

  private abortRunningDelegations(parentErrorInterrupted = false): void {
    abortActiveDelegations(this.delegations, parentErrorInterrupted);
  }

  private abortDelegationsFromPreviousTurns(): void {
    abortStaleDelegations(this.delegations, this.turnEpoch);
  }

  private terminateParentTurn(): void {
    this.turnHadError = true;
    this.acceptingSteering = false;
    this.steeringWaitAbort?.abort();
    this.retainPendingSteering();
    this.abortRunningDelegations(!this.runCancelled && !this.disposed);
    this.delegations.waitTargets = undefined;
    this.clearAgentActivity();
  }

  private keepTurnOpenForDelegates(): boolean {
    return shouldKeepTurnOpenForDelegates(this.delegationSettlementHost);
  }

  private noteDelegationActivity(record: DelegationRecord, envelope: AgentEventEnvelope): void {
    noteCoordinatorDelegationActivity(this.delegationSettlementHost, record, envelope);
  }

  private beginDelegationWait(targets: DelegationRecord[]): void {
    beginCoordinatorDelegationWait(this.delegationSettlementHost, targets);
  }

  private async resumeAfterDelegations(): Promise<void> {
    await resumeCoordinatorAfterDelegations(this.delegationSettlementHost);
  }

  private buildSubagentWaitTool(): AgentTool {
    return buildCoordinatorSubagentWaitTool(this.delegationToolsBuilderHost);
  }

  private buildSubagentListTool(): AgentTool {
    return buildCoordinatorSubagentListTool(this.delegations, this.delegationChains);
  }

  private buildSubagentStopTool(): AgentTool {
    return buildCoordinatorSubagentStopTool((ids) => this.stopSubagents(ids));
  }

  /** Shared cancellation path for TaskStop and explicit desktop controls. */
  async stopSubagents(ids: string[] = []) {
    return stopCoordinatorSubagents(this.delegations, ids);
  }

  private selectedMcpTools(input: string | RuntimePrompt): string[] {
    return selectSchedulerMcpTools(this.toolSchedulerHost, input);
  }

  private activateDeferredTools(names: readonly string[]): string[] {
    return activateSchedulerDeferredTools(this.toolSchedulerHost, names);
  }

  private findDeferredTools(query: string): string[] {
    return searchDeferredTools(this.toolSchedulerHost, query);
  }

  private resetDeferredToolsForPrompt(): void {
    resetSchedulerDeferredToolsForPrompt(this.toolSchedulerHost);
  }

  private restoreDeferredToolsFromContext(): void {
    restoreSchedulerDeferredToolsFromContext(this.toolSchedulerHost);
  }

  private buildSubmitTool(kind: ProposalKind): AgentTool {
    return buildSubmitTool(kind, this.proposalToolContext);
  }

  private normalizeAskQuestions(params: unknown): AskToolQuestion[] | undefined {
    return normalizeSchedulerAskQuestions(this.toolSchedulerHost, params);
  }

  private waitForAskTool(request: AskToolRequest, signal?: AbortSignal): Promise<Array<string[] | null>> {
    return waitForSchedulerAskTool(this.toolSchedulerHost, request, signal);
  }

  resolveAskTool(resolution: AskToolResolution): { ok: boolean } {
    return resolveSchedulerAskTool(this.toolSchedulerHost, resolution);
  }

  private resolvePendingAskTools(): void {
    resolveSchedulerPendingAskTools(this.toolSchedulerHost);
  }

  private pathLockKey(toolCallId: string, params: unknown): string {
    return buildPathLockKey(this.toolSchedulerHost, toolCallId, params);
  }

  private async waitForBatchWritableDelegations(toolCallId: string, signal?: AbortSignal): Promise<void> {
    await awaitBatchWritableDelegations(this.toolSchedulerHost, toolCallId, signal);
  }

  private async preparePathToolCall(
    context: BeforeToolCallContext,
    apply?: (instructions: ProjectInstructions | undefined) => void,
    builtinToolNames?: ReadonlySet<string>,
  ): Promise<void> {
    await prepareSchedulerPathToolCall(this.toolSchedulerHost, context, apply, builtinToolNames);
  }

  private async loadPathInstructions(
    toolName: string,
    params: unknown,
    apply?: (instructions: ProjectInstructions | undefined) => void,
  ): Promise<void> {
    await resolvePathInstructions(this.toolSchedulerHost, toolName, params, apply);
  }

  private applyProjectInstructions(resolved: ProjectInstructions | undefined): void {
    applySchedulerProjectInstructions(this.toolSchedulerHost, resolved);
  }

  private buildContextCompactionTool(): AgentTool {
    return {
      name: CONTEXT_COMPACTION_TOOL_NAME,
      label: "New Context",
      description: CONTEXT_COMPACTION_TOOL_DESCRIPTION,
      parameters: Type.Object({}),
      execute: async () => {
        this.pendingModelCompaction = true;
        return {
          content: [
            {
              type: "text",
              text: CONTEXT_COMPACTION_TOOL_REPLY[this.compactionStrategy],
            },
          ],
          details: { queued: true },
        };
      },
    };
  }

  private emit(
    event: AgentEventEnvelope["event"],
    turnId?: string,
    ts = Date.now(),
    extra?: { nestedParentToolCallId?: string },
  ) {
    if (this.disposed) return;
    this.onEvent({
      sessionId: this.sessionId,
      turnId: turnId ?? this.turnId,
      ts,
      ...(extra?.nestedParentToolCallId
        ? { nestedParentToolCallId: extra.nestedParentToolCallId }
        : {}),
      event,
    });
  }

  private setAgentActivity(activity: AgentActivity): void {
    if (agentActivityEqual(this.agentActivity, activity)) return;
    this.agentActivity = activity;
    this.emit({ type: "status", status: this.getStatus() });
  }

  private get providerRecoveryHost(): RuntimeProviderRecoveryHost {
    const runtime = this;
    return {
      get sessionId() { return runtime.sessionId; },
      get agent() { return runtime.agent; },
      get providerTransportHealth() { return runtime.providerTransportHealth; },
      get mutationFailureCounts() { return runtime.mutationFailureCounts; },
      get mutationRecoveryGraces() { return runtime.mutationRecoveryGraces; },
      getDisposed: () => runtime.disposed,
      getInfiniteProviderRetry: () => runtime.infiniteProviderRetry,
      getProviderResponseStatus: () => runtime.providerResponseStatus,
      getProviderRetryHeaders: () => runtime.providerRetryHeaders,
      getProviderFetchFailure: () => runtime.providerFetchFailure,
      setProviderFetchFailure: (v) => { runtime.providerFetchFailure = v; },
      setProviderRetryHeaders: (v) => { runtime.providerRetryHeaders = v; },
      getProviderRequestMessages: () => runtime.providerRequestMessages,
      getProviderRequestBytes: () => runtime.providerRequestBytes,
      getActiveCompaction: () => runtime.activeCompaction,
      getProviderTransientRetryAttempt: () => runtime.providerTransientRetryAttempt,
      setProviderTransientRetryAttempt: (v) => { runtime.providerTransientRetryAttempt = v; },
      getProviderRateLimitRetryAttempt: () => runtime.providerRateLimitRetryAttempt,
      setProviderRateLimitRetryAttempt: (v) => { runtime.providerRateLimitRetryAttempt = v; },
      getActiveProviderRetryAttempt: () => runtime.activeProviderRetryAttempt,
      setActiveProviderRetryAttempt: (v) => { runtime.activeProviderRetryAttempt = v; },
      setProviderRetryInProgress: (v) => { runtime.providerRetryInProgress = v; },
      setSuppressProviderRetryRunEnd: (v) => { runtime.suppressProviderRetryRunEnd = v; },
      setProviderRetryAbort: (v) => { runtime.providerRetryAbort = v; },
      getPendingProviderRetry: () => runtime.pendingProviderRetry,
      setPendingProviderRetry: (v) => { runtime.pendingProviderRetry = v; },
      getPendingOverflow: () => runtime.pendingOverflow,
      setPendingOverflow: (v) => { runtime.pendingOverflow = v; },
      setOverflowRecoveryAttempted: (v) => { runtime.overflowRecoveryAttempted = v; },
      setOverflowRecoveryInProgress: (v) => { runtime.overflowRecoveryInProgress = v; },
      setSuppressOverflowRunEnd: (v) => { runtime.suppressOverflowRunEnd = v; },
      getPendingSilentTurnRerun: () => runtime.pendingSilentTurnRerun,
      setPendingSilentTurnRerun: (v) => { runtime.pendingSilentTurnRerun = v; },
      setSilentTurnRerunAttempted: (v) => { runtime.silentTurnRerunAttempted = v; },
      setSilentTurnRerunInProgress: (v) => { runtime.silentTurnRerunInProgress = v; },
      setSuppressSilentTurnRunEnd: (v) => { runtime.suppressSilentTurnRunEnd = v; },
      getPendingProgressTurnRerun: () => runtime.pendingProgressTurnRerun,
      setPendingProgressTurnRerun: (v) => { runtime.pendingProgressTurnRerun = v; },
      setProgressTurnRerunAttempted: (v) => { runtime.progressTurnRerunAttempted = v; },
      setProgressTurnRerunInProgress: (v) => { runtime.progressTurnRerunInProgress = v; },
      setSuppressProgressTurnRunEnd: (v) => { runtime.suppressProgressTurnRunEnd = v; },
      setAllowSilentCompletion: (v) => { runtime.allowSilentCompletion = v; },
      getProviderRetryAbort: () => runtime.providerRetryAbort,
      setPendingMutationTermination: (v) => { runtime.pendingMutationTermination = v; },
      getCompactionAborted: () => runtime.compactionAborted,
      setTurnHadError: (v) => { runtime.turnHadError = v; },
      setRequestStartedAt: (ts) => { runtime.requestStartedAt = ts; },
      setAgentMessages: (messages) => runtime.setAgentMessages(messages),
      agentSystemPromptContent: () => runtime.agentSystemPromptContent(),
      setAgentSystemPrompt: (prompt) => runtime.setAgentSystemPrompt(prompt),
      setAgentActivity: (activity) => runtime.setAgentActivity(activity),
      emit: (event, turnId) => runtime.emit(event, turnId),
      runCompaction: (reason, allowFallback, phase) => runtime.runCompaction(reason, allowFallback, phase),
      terminateParentTurn: () => runtime.terminateParentTurn(),
      finalizeCurrentAssistant: (status, error) => runtime.finalizeCurrentAssistant(status, error),
      waitForIdleAndSteering: () => runtime.waitForIdleAndSteering(),
    };
  }

  private retryActivityError(
    error: ReturnType<typeof classifyAgentError>,
  ): AgentActivityError {
    return buildRetryActivityError(error, this.providerResponseStatus);
  }

  private clearAgentActivity(): void {
    if (!this.agentActivity) return;
    this.agentActivity = undefined;
    this.emit({ type: "status", status: this.getStatus() });
  }

  private claimProviderRetry(
    error: ReturnType<typeof classifyAgentError>,
    phase: "request" | "stream",
  ): number | undefined {
    return claimRuntimeProviderRetry(this.providerRecoveryHost, error, phase);
  }

  private providerErrorWithDiagnostics(
    error: ReturnType<typeof classifyAgentError>,
    phase: "request" | "stream",
    providerWaitMs?: number,
    streamMs?: number,
  ): ReturnType<typeof classifyAgentError> {
    return enrichProviderErrorWithDiagnostics(this.providerRecoveryHost, error, phase, providerWaitMs, streamMs);
  }

  private recoverProviderTransport(failure: ProviderFetchFailure): void {
    recoverRuntimeProviderTransport(this.providerRecoveryHost, failure);
  }

  private clearMutationRecovery(owner: string): void {
    clearRuntimeMutationRecovery(this.providerRecoveryHost, owner);
  }

  private resetRunRecoveryState(): void {
    resetRuntimeRunRecoveryState(this.providerRecoveryHost);
  }

  private async retryPendingProviderFailure(): Promise<void> {
    await retryRuntimePendingProviderFailure(this.providerRecoveryHost);
  }

  private async rerunSilentTurn(): Promise<void> {
    await rerunRuntimeSilentTurn(this.providerRecoveryHost);
  }

  private async runPendingRecoveries(): Promise<boolean> {
    return runRuntimePendingRecoveries(this.providerRecoveryHost);
  }

  private async rerunProgressOnlyTurn(): Promise<void> {
    await rerunRuntimeProgressOnlyTurn(this.providerRecoveryHost);
  }

  private cleanupActiveToolProgress(): void {
    for (const cleanup of [...this.activeToolProgressCleanups]) cleanup(false);
    this.activeToolProgressCleanups.clear();
  }

  private cachedCompactionHost?: RuntimeCompactionHost;
  private get compactionHost(): RuntimeCompactionHost {
    if (this.cachedCompactionHost) return this.cachedCompactionHost;
    const runtime = this;
    this.cachedCompactionHost = {
      get sessionId() { return runtime.sessionId; },
      get turnId() { return runtime.turnId; },
      get host() { return runtime.host; },
      get agent() { return runtime.agent; },
      get models() { return runtime.models; },
      get model() { return runtime.model; },
      get provider() { return runtime.provider; },
      get thinkingLevel() { return runtime.thinkingLevel; },
      get systemJournal() { return runtime.systemJournal; },
      get fullEntries() { return runtime.fullEntries; },
      get contextCalibration() { return runtime.contextCalibration; },
      get compactionStrategy() { return runtime.compactionStrategy; },
      get cacheWarmer() { return runtime.cacheWarmer; },
      get cacheTracker() { return runtime.cacheTracker; },
      get reasoningDropTracker() { return runtime.reasoningDropTracker; },
      get extensionRunner() { return runtime.extensionRunner; },
      get onDiagnostic() { return runtime.onDiagnostic; },
      get disposed() { return runtime.disposed; }, set disposed(v) { runtime.disposed = v; },
      get runCancelled() { return runtime.runCancelled; }, set runCancelled(v) { runtime.runCancelled = v; },
      get activeCompaction() { return runtime.activeCompaction; }, set activeCompaction(v) { runtime.activeCompaction = v; },
      get compactionEnabled() { return runtime.compactionEnabled; }, set compactionEnabled(v) { runtime.compactionEnabled = v; },
      get compactionAbort() { return runtime.compactionAbort; }, set compactionAbort(v) { runtime.compactionAbort = v; },
      get compactionInProgress() { return runtime.compactionInProgress; }, set compactionInProgress(v) { runtime.compactionInProgress = v; },
      get compactionAborted() { return runtime.compactionAborted; }, set compactionAborted(v) { runtime.compactionAborted = v; },
      get pendingModelCompaction() { return runtime.pendingModelCompaction; }, set pendingModelCompaction(v) { runtime.pendingModelCompaction = v; },
      get contextReminderClaimed() { return runtime.contextReminderClaimed; }, set contextReminderClaimed(v) { runtime.contextReminderClaimed = v; },
      get contextFallbackReminderClaimed() { return runtime.contextFallbackReminderClaimed; }, set contextFallbackReminderClaimed(v) { runtime.contextFallbackReminderClaimed = v; },
      get inFlightContextEstimate() { return runtime.inFlightContextEstimate; }, set inFlightContextEstimate(v) { runtime.inFlightContextEstimate = v; },
      get compactionRequestShape() { return runtime.compactionRequestShape; }, set compactionRequestShape(v) { runtime.compactionRequestShape = v; },
      get compactionShapeLogged() { return runtime.compactionShapeLogged; }, set compactionShapeLogged(v) { runtime.compactionShapeLogged = v; },
      get compactionDiagnosticBudget() { return runtime.compactionDiagnosticBudget; }, set compactionDiagnosticBudget(v) { runtime.compactionDiagnosticBudget = v; },
      get cacheContextRevision() { return runtime.cacheContextRevision; }, set cacheContextRevision(v) { runtime.cacheContextRevision = v; },
      get pendingTransformReasoningDrops() { return runtime.pendingTransformReasoningDrops; },
      set pendingTransformReasoningDrops(v) { runtime.pendingTransformReasoningDrops = v; },
      get agentActivity() { return runtime.agentActivity; },
      set agentActivity(v) { runtime.agentActivity = v; },
      setAgentActivity: (activity) => runtime.setAgentActivity(activity),
      clearAgentActivity: () => runtime.clearAgentActivity(),
      setAgentMessages: (messages) => runtime.setAgentMessages(messages),
      setAgentTools: (tools) => runtime.setAgentTools(tools),
      activeTools: () => runtime.activeTools(),
      declaredTools: () => runtime.declaredTools(),
      rebuildToolCatalog: () => runtime.rebuildToolCatalog(),
      entriesWithCompaction: (checkpoint) => runtime.entriesWithCompaction(checkpoint),
      emit: (event, turnId) => runtime.emit(event, turnId),
      contextBudget: (messages) => runtime.contextBudget(messages),
      recordContextCalibration: (usage, unusable) => runtime.recordContextCalibration(usage, unusable),
      automaticCompactionNeeded: (additionalMessages) => runtime.automaticCompactionNeeded(additionalMessages),
      automaticCompactionWouldExceedHardLimit: (additionalMessages) => runtime.automaticCompactionWouldExceedHardLimit(additionalMessages),
      retainedUserMessageBudget: (budget) => runtime.retainedUserMessageBudget(budget),
      prepareCompactionInput: (entries, budget, retainedUserTokens, retentionMode) =>
        runtime.prepareCompactionInput(entries, budget, retainedUserTokens, retentionMode),
      codexShapedPreparation: (preparation, retainedUserTokens, retentionMode) =>
        runtime.codexShapedPreparation(preparation, retainedUserTokens, retentionMode),
      rebuiltAgentContext: () => runtime.rebuiltAgentContext(),
      withContextBudgetReminder: (context, budget) => runtime.withContextBudgetReminder(context, budget),
      claimContextBudgetReminder: (remaining, budget) => runtime.claimContextBudgetReminder(remaining, budget),
      runCompaction: (reason, willRetry, retentionMode) => runtime.runCompaction(reason, willRetry, retentionMode),
      emitCompactionFailure: (reason, tokensBefore, message) =>
        runtime.emitCompactionFailure(reason, tokensBefore, message),
      emitCompactionDiagnostic: (kind, requestId, data) =>
        runtime.emitCompactionDiagnostic(kind, requestId, data),
      emitCompactionFailureDiagnostic: (requestId, reason, tokensBefore, error, extra) =>
        runtime.emitCompactionFailureDiagnostic(requestId, reason, tokensBefore, error, extra),
      reasoningReplayIdentity: () => runtime.reasoningReplayIdentity(),
      liveSessionContext: (checkpoint) => runtime.liveSessionContext(checkpoint),
      retainedReasoningForCheckpoint: (preparation) => runtime.retainedReasoningForCheckpoint(preparation),
      checkpointDetails: (preparation) => runtime.checkpointDetails(preparation),
      createCheckpoint: (preparation, throughMessageId, summary, usage, details) =>
        runtime.createCheckpoint(preparation, throughMessageId, summary, usage, details),
      checkpointDetailsWithGeneration: (details) => runtime.checkpointDetailsWithGeneration(details),
      createFallbackCheckpoint: (preparation, throughMessageId, maxSummaryChars, retentionMode, budget, failureReason) =>
        runtime.createFallbackCheckpoint(preparation, throughMessageId, maxSummaryChars, retentionMode, budget, failureReason),
      fallbackRetainedTail: (preparation, budget, maxSummaryChars, retentionMode) =>
        runtime.fallbackRetainedTail(preparation, budget, maxSummaryChars, retentionMode),
      prepareFallbackCompactionInput: (entries, budget, retentionMode) =>
        runtime.prepareFallbackCompactionInput(entries, budget, retentionMode),
      summaryInputLimit: (budget) => runtime.summaryInputLimit(budget),
      compactionSummaryWouldExceedBudget: (preparation, budget) =>
        runtime.compactionSummaryWouldExceedBudget(preparation, budget),
      fitSummaryInputToBudget: (preparation, budget) =>
        runtime.fitSummaryInputToBudget(preparation, budget),
      planSummaryRequests: (preparation, budget) =>
        runtime.planSummaryRequests(preparation, budget),
      persistCheckpoint: (checkpoint, reason, willRetry, mustFitSafeBudget, fallback) =>
        runtime.persistCheckpoint(checkpoint, reason, willRetry, mustFitSafeBudget, fallback),
      fallbackPreparation: (entries, budget, preparation, retentionMode) =>
        runtime.fallbackPreparation(entries, budget, preparation, retentionMode),
      recoverCompactionFailure: (entries, budget, reason, willRetry, preparation, failureMessage, retentionMode, failureReason) =>
        runtime.recoverCompactionFailure(entries, budget, reason, willRetry, preparation, failureMessage, retentionMode, failureReason),
      generateCompaction: (preparation, signal) => runtime.generateCompaction(preparation, signal),
      generateChunkedCompaction: (preparation, chunks, signal) =>
        runtime.generateChunkedCompaction(preparation, chunks, signal),
      buildCheckpoint: (signal, retentionMode) => runtime.buildCheckpoint(signal, retentionMode),
      buildRolloverCheckpoint: (entries, budget, preparation) =>
        runtime.buildRolloverCheckpoint(entries, budget, preparation),
      installCheckpoint: (build, reason, willRetry, retentionMode) =>
        runtime.installCheckpoint(build, reason, willRetry, retentionMode),
      performCompaction: (reason, willRetry, retentionMode) =>
        runtime.performCompaction(reason, willRetry, retentionMode),
    };
    return this.cachedCompactionHost;
  }

  setCompactionSettings(settings?: ContextCompactionSettings): void {
    applyCompactionSettings(this.compactionHost, settings);
  }

  private contextBudget(messages: AgentMessage[]): ContextBudget {
    return computeContextBudget(this.compactionHost, messages);
  }

  private recordContextCalibration(usage: MessageUsage | undefined, unusable: boolean): void {
    saveContextCalibration(this.compactionHost, usage, unusable);
  }

  private automaticCompactionNeeded(additionalMessages: AgentMessage[] = []): boolean {
    return isAutomaticCompactionNeeded(this.compactionHost, additionalMessages);
  }

  private automaticCompactionWouldExceedHardLimit(additionalMessages: AgentMessage[] = []): boolean {
    return wouldAutomaticCompactionExceedHardLimit(this.compactionHost, additionalMessages);
  }

  private retainedUserMessageBudget(budget: ContextBudget): number {
    return computeRetainedUserMessageBudgetForHost(this.compactionHost, budget);
  }

  private prepareCompactionInput(entries: Entry[], budget: ContextBudget, retainedUserTokens?: number, retentionMode?: CompactionRetentionMode) {
    return buildCompactionInput(this.compactionHost, entries, budget, retainedUserTokens, retentionMode);
  }

  private codexShapedPreparation(preparation: CompactionPreparation, retainedUserTokens: number, retentionMode: CompactionRetentionMode): ShapedPreparation {
    return buildCodexShapedPreparation(this.compactionHost, preparation, retainedUserTokens, retentionMode);
  }

  private rebuiltAgentContext(): AgentContext {
    return buildRebuiltAgentContext(this.compactionHost);
  }

  private async prepareNextTurn(turn: PrepareNextTurnContext, signal?: AbortSignal): Promise<AgentLoopTurnUpdate> {
    return prepareNextCompactionTurn(this.compactionHost, turn, signal);
  }

  private withContextBudgetReminder(context: AgentContext, budget: ContextBudget): AgentContext {
    return appendContextBudgetReminder(this.compactionHost, context, budget);
  }

  private claimContextBudgetReminder(remaining: number, budget: ContextBudget): string | undefined {
    return claimCompactionBudgetReminder(this.compactionHost, remaining, budget);
  }

  private async runCompaction(reason: ContextCompactionReason, willRetry: boolean, retentionMode: CompactionRetentionMode = "completed_turn"): Promise<boolean> {
    return runCompactionPass(this.compactionHost, reason, willRetry, retentionMode);
  }

  private emitCompactionFailure(reason: ContextCompactionReason, tokensBefore: number | undefined, message: string): void {
    sendCompactionFailure(this.compactionHost, reason, tokensBefore, message);
  }

  private emitCompactionDiagnostic(kind: AgentRuntimeDiagnostic["kind"], requestId: string, data: Record<string, unknown>): void {
    sendCompactionDiagnostic(this.compactionHost, kind, requestId, data);
  }

  private emitCompactionFailureDiagnostic(requestId: string, reason: CompactionFailureReason, tokensBefore: number | undefined, error: unknown, extra: Record<string, unknown> = {}): void {
    sendCompactionFailureDiagnostic(this.compactionHost, requestId, reason, tokensBefore, error, extra);
  }

  private reasoningReplayIdentity(): ReasoningReplayIdentity {
    return getReasoningReplayIdentity(this.compactionHost);
  }

  private liveSessionContext(checkpoint: ContextCompactionRecord | undefined = this.activeCompaction) {
    return buildLiveSessionContext(this.compactionHost, checkpoint);
  }

  private retainedReasoningForCheckpoint(preparation: ShapedPreparation) {
    return getRetainedReasoningForCheckpoint(this.compactionHost, preparation);
  }

  private checkpointDetails(preparation: ShapedPreparation) {
    return buildCheckpointDetails(this.compactionHost, preparation);
  }

  private createCheckpoint(preparation: ShapedPreparation, throughMessageId: string, summary: string, usage?: Usage, details?: unknown): ContextCompactionRecord {
    return createCompactionCheckpoint(this.compactionHost, preparation, throughMessageId, summary, usage, details);
  }

  private checkpointDetailsWithGeneration(details: unknown): unknown {
    return addGenerationToCheckpointDetails(this.compactionHost, details);
  }

  private createFallbackCheckpoint(preparation: ShapedPreparation, throughMessageId: string, maxSummaryChars: number, retentionMode: CompactionRetentionMode, budget: ContextBudget, failureReason: CompactionFailureReason): ContextCompactionRecord {
    return createCompactionFallbackCheckpoint(this.compactionHost, preparation, throughMessageId, maxSummaryChars, retentionMode, budget, failureReason);
  }

  private fallbackRetainedTail(preparation: ShapedPreparation, budget: ContextBudget, maxSummaryChars: number, retentionMode: CompactionRetentionMode): AgentMessage[] {
    return selectFallbackRetainedTail(this.compactionHost, preparation, budget, maxSummaryChars, retentionMode);
  }

  private prepareFallbackCompactionInput(entries: Entry[], budget: ContextBudget, retentionMode?: CompactionRetentionMode) {
    return buildFallbackCompactionInput(this.compactionHost, entries, budget, retentionMode);
  }

  private summaryInputLimit(budget: { hardLimit: number; requestHeadroom: number }): number {
    return computeSummaryInputLimit(this.compactionHost, budget);
  }

  private compactionSummaryWouldExceedBudget(preparation: ShapedPreparation, budget: { hardLimit: number; requestHeadroom: number }): boolean {
    return doesCompactionSummaryExceedBudget(this.compactionHost, preparation, budget);
  }

  private fitSummaryInputToBudget(preparation: ShapedPreparation, budget: { hardLimit: number; requestHeadroom: number }): ShapedPreparation | undefined {
    return fitCompactionSummaryInput(this.compactionHost, preparation, budget);
  }

  private planSummaryRequests(preparation: ShapedPreparation, budget: { hardLimit: number; requestHeadroom: number }) {
    return countSummaryRequests(this.compactionHost, preparation, budget);
  }

  private async persistCheckpoint(checkpoint: ContextCompactionRecord, reason: ContextCompactionReason, willRetry: boolean, mustFitSafeBudget: boolean, fallback?: ContextCompactionFallback): Promise<CheckpointPersistResult> {
    return persistCompactionCheckpoint(this.compactionHost, checkpoint, reason, willRetry, mustFitSafeBudget, fallback);
  }

  private fallbackPreparation(entries: Entry[], budget: ContextBudget, preparation?: ShapedPreparation, retentionMode?: CompactionRetentionMode): ShapedPreparation | undefined {
    return buildFallbackPreparation(this.compactionHost, entries, budget, preparation, retentionMode);
  }

  private async recoverCompactionFailure(entries: Entry[], budget: ContextBudget, reason: ContextCompactionReason, willRetry: boolean, preparation: ShapedPreparation | undefined, failureMessage: string, retentionMode: CompactionRetentionMode, failureReason?: CompactionFailureReason): Promise<boolean> {
    return recoverFailedCompaction(this.compactionHost, entries, budget, reason, willRetry, preparation, failureMessage, retentionMode, failureReason);
  }

  private async generateCompaction(preparation: ShapedPreparation, signal: AbortSignal) {
    return generateCompactionSummary(this.compactionHost, preparation, signal);
  }

  private async generateChunkedCompaction(preparation: ShapedPreparation, chunks: AgentMessage[][], signal: AbortSignal) {
    return generateChunkedCompactionSummary(this.compactionHost, preparation, chunks, signal);
  }

  private async buildCheckpoint(signal: AbortSignal, retentionMode: CompactionRetentionMode): Promise<CheckpointBuild> {
    return buildCompactionCheckpoint(this.compactionHost, signal, retentionMode);
  }

  private buildRolloverCheckpoint(entries: Entry[], budget: ContextBudget, preparation: ShapedPreparation): CheckpointBuild {
    return buildCompactionRolloverCheckpoint(this.compactionHost, entries, budget, preparation);
  }

  private async installCheckpoint(build: CheckpointBuildSuccess, reason: ContextCompactionReason, willRetry: boolean, retentionMode: CompactionRetentionMode): Promise<boolean> {
    return installCompactionCheckpoint(this.compactionHost, build, reason, willRetry, retentionMode);
  }

  private async performCompaction(reason: ContextCompactionReason, willRetry: boolean, retentionMode: CompactionRetentionMode): Promise<boolean> {
    return executeCompaction(this.compactionHost, reason, willRetry, retentionMode);
  }

  async compactManually(): Promise<void> {
    await runManualCompaction(this.compactionHost);
  }

  private applyHostedSearch(message: AssistantMessage): void {
    applyHostedSearchToAssistant(this.sessionHistoryHost, message);
  }

  private get agentEventsHost(): RuntimeAgentEventsHost {
    const runtime = this;
    return {
      get sessionId() { return runtime.sessionId; },
      get turnId() { return runtime.turnId; },
      get agent() { return runtime.agent; },
      get model() { return runtime.model; },
      get provider() { return runtime.provider; },
      get delegations() { return runtime.delegations; },
      get cacheWarmer() { return runtime.cacheWarmer; },
      get cacheTracker() { return runtime.cacheTracker; },
      get reasoningDropTracker() { return runtime.reasoningDropTracker; },
      get activeToolCalls() { return runtime.activeToolCalls; },
      get failedHostToolCalls() { return runtime.failedHostToolCalls; },
      get terminatingToolCalls() { return runtime.terminatingToolCalls; },
      get pendingSteering() { return runtime.pendingSteering; },
      get onDiagnostic() { return runtime.onDiagnostic; },
      get compactionEnabled() { return runtime.compactionEnabled; },
      get autonomousExecution() { return runtime.autonomousExecution; },
      set autonomousExecution(v) { runtime.autonomousExecution = v; },
      get disposed() { return runtime.disposed; },
      get runCancelled() { return runtime.runCancelled; },
      get currentAssistant() { return runtime.currentAssistant; },
      set currentAssistant(v) { runtime.currentAssistant = v; },
      get agentActivity() { return runtime.agentActivity; },
      set agentActivity(v) { runtime.agentActivity = v; },
      get requestStartedAt() { return runtime.requestStartedAt; },
      set requestStartedAt(v) { runtime.requestStartedAt = v; },
      get streamStartedAt() { return runtime.streamStartedAt; },
      set streamStartedAt(v) { runtime.streamStartedAt = v; },
      get providerResponseStatus() { return runtime.providerResponseStatus; },
      set providerResponseStatus(v) { runtime.providerResponseStatus = v; },
      get providerRetryHeaders() { return runtime.providerRetryHeaders; },
      set providerRetryHeaders(v) { runtime.providerRetryHeaders = v; },
      get providerTransientRetryAttempt() { return runtime.providerTransientRetryAttempt; },
      set providerTransientRetryAttempt(v) { runtime.providerTransientRetryAttempt = v; },
      get providerRateLimitRetryAttempt() { return runtime.providerRateLimitRetryAttempt; },
      set providerRateLimitRetryAttempt(v) { runtime.providerRateLimitRetryAttempt = v; },
      get activeProviderRetryAttempt() { return runtime.activeProviderRetryAttempt; },
      set activeProviderRetryAttempt(v) { runtime.activeProviderRetryAttempt = v; },
      get providerRetryInProgress() { return runtime.providerRetryInProgress; },
      set providerRetryInProgress(v) { runtime.providerRetryInProgress = v; },
      get suppressProviderRetryRunEnd() { return runtime.suppressProviderRetryRunEnd; },
      set suppressProviderRetryRunEnd(v) { runtime.suppressProviderRetryRunEnd = v; },
      get pendingProviderRetry() { return runtime.pendingProviderRetry; },
      set pendingProviderRetry(v) { runtime.pendingProviderRetry = v; },
      get pendingOverflow() { return runtime.pendingOverflow; },
      set pendingOverflow(v) { runtime.pendingOverflow = v; },
      get overflowRecoveryAttempted() { return runtime.overflowRecoveryAttempted; },
      set overflowRecoveryAttempted(v) { runtime.overflowRecoveryAttempted = v; },
      get overflowRecoveryInProgress() { return runtime.overflowRecoveryInProgress; },
      set overflowRecoveryInProgress(v) { runtime.overflowRecoveryInProgress = v; },
      get suppressOverflowRunEnd() { return runtime.suppressOverflowRunEnd; },
      set suppressOverflowRunEnd(v) { runtime.suppressOverflowRunEnd = v; },
      get pendingSilentTurnRerun() { return runtime.pendingSilentTurnRerun; },
      set pendingSilentTurnRerun(v) { runtime.pendingSilentTurnRerun = v; },
      get silentTurnRerunAttempted() { return runtime.silentTurnRerunAttempted; },
      set silentTurnRerunAttempted(v) { runtime.silentTurnRerunAttempted = v; },
      get allowSilentCompletion() { return runtime.allowSilentCompletion; },
      set allowSilentCompletion(v) { runtime.allowSilentCompletion = v; },
      get silentTurnRerunInProgress() { return runtime.silentTurnRerunInProgress; },
      set silentTurnRerunInProgress(v) { runtime.silentTurnRerunInProgress = v; },
      get suppressSilentTurnRunEnd() { return runtime.suppressSilentTurnRunEnd; },
      set suppressSilentTurnRunEnd(v) { runtime.suppressSilentTurnRunEnd = v; },
      get pendingProgressTurnRerun() { return runtime.pendingProgressTurnRerun; },
      set pendingProgressTurnRerun(v) { runtime.pendingProgressTurnRerun = v; },
      get progressTurnRerunAttempted() { return runtime.progressTurnRerunAttempted; },
      set progressTurnRerunAttempted(v) { runtime.progressTurnRerunAttempted = v; },
      get progressTurnRerunInProgress() { return runtime.progressTurnRerunInProgress; },
      set progressTurnRerunInProgress(v) { runtime.progressTurnRerunInProgress = v; },
      get suppressProgressTurnRunEnd() { return runtime.suppressProgressTurnRunEnd; },
      set suppressProgressTurnRunEnd(v) { runtime.suppressProgressTurnRunEnd = v; },
      get pendingUserMessageId() { return runtime.pendingUserMessageId; },
      set pendingUserMessageId(v) { runtime.pendingUserMessageId = v; },
      get acceptingSteering() { return runtime.acceptingSteering; },
      set acceptingSteering(v) { runtime.acceptingSteering = v; },
      get steeringContinuation() { return runtime.steeringContinuation; },
      set steeringContinuation(v) { runtime.steeringContinuation = v; },
      get turnHadError() { return runtime.turnHadError; },
      set turnHadError(v) { runtime.turnHadError = v; },
      get lastPromptTokens() { return runtime.lastPromptTokens; },
      set lastPromptTokens(v) { runtime.lastPromptTokens = v; },
      get lastCacheTtlMs() { return runtime.lastCacheTtlMs; },
      set lastCacheTtlMs(v) { runtime.lastCacheTtlMs = v; },
      get turnSubagentUsage() { return runtime.turnSubagentUsage; },
      set turnSubagentUsage(v) { runtime.turnSubagentUsage = v; },
      get pendingTransformReasoningDrops() { return runtime.pendingTransformReasoningDrops; },
      set pendingTransformReasoningDrops(v) { runtime.pendingTransformReasoningDrops = v; },
      get pendingMutationTermination() { return runtime.pendingMutationTermination; },
      set pendingMutationTermination(v) { runtime.pendingMutationTermination = v; },
      forwardAgentEventToExtensions: (event) => runtime.forwardAgentEventToExtensions(event),
      applyHostedSearch: (message) => runtime.applyHostedSearch(message),
      appendLiveEntry: (id, message) => runtime.appendLiveEntry(id, message),
      activateDeferredTools: (names) => runtime.activateDeferredTools(names),
      activeTools: () => runtime.activeTools(),
      setAgentTools: (tools) => runtime.setAgentTools(tools),
      setAgentMessages: (messages) => runtime.setAgentMessages(messages),
      setAgentActivity: (activity) => runtime.setAgentActivity(activity),
      clearAgentActivity: () => runtime.clearAgentActivity(),
      recordContextCalibration: (usage, unusable) => runtime.recordContextCalibration(usage, unusable),
      claimProviderRetry: (error, phase) => runtime.claimProviderRetry(error, phase),
      providerErrorWithDiagnostics: (error, phase, providerWaitMs, streamMs) =>
        runtime.providerErrorWithDiagnostics(error, phase, providerWaitMs, streamMs),
      keepTurnOpenForDelegates: () => runtime.keepTurnOpenForDelegates(),
      retainPendingSteering: () => runtime.retainPendingSteering(),
      terminateParentTurn: () => runtime.terminateParentTurn(),
      publishDelegationSettlement: (record) => runtime.publishDelegationSettlement(record),
      reportMutationTermination: () => runtime.reportMutationTermination(),
      finalizeCurrentAssistant: (status, error) =>
        runtime.finalizeCurrentAssistant(status, error),
      emit: (event, turnId, timestamp) => runtime.emit(event, turnId, timestamp),
    };
  }

  private async handleAgentEvent(event: AgentEvent) {
    await processRuntimeAgentEvent(this.agentEventsHost, event);
  }

  private reportMutationTermination(): void {
    reportRuntimeMutationTermination(this.agentEventsHost);
  }

  private finalizeCurrentAssistant(
    status: "error" | "aborted",
    error?: ReturnType<typeof classifyAgentError>,
  ): void {
    finalizeRuntimeAssistant(this.agentEventsHost, status, error);
  }

  private keepPreflightUserMessage(incomingUserMessage: AgentMessage): void {
    const userMessageId = this.pendingUserMessageId || randomUUID();
    this.pendingUserMessageId = undefined;
    this.appendLiveEntry(userMessageId, incomingUserMessage);
    this.setAgentMessages(this.liveSessionContext().messages);
  }
  private failCurrentPreflight(
    error: ReturnType<typeof classifyAgentError>,
  ): void {
    this.terminateParentTurn();
    this.finalizeCurrentAssistant("error", error);
    this.emit({ type: "error", error });
  }

  private failBeforeProviderRequest(
    incomingUserMessage: AgentMessage,
    error: ReturnType<typeof classifyAgentError>,
  ): void {
    this.keepPreflightUserMessage(incomingUserMessage);
    this.failCurrentPreflight(error);
  }

  /**
   * Start execution for a host-approved plan without creating a visible user
   * turn. pi-agent-core needs a user message before `continue()`, so the
   * instruction is appended only to this runtime's in-memory context. Main
   * never receives a user event for it and therefore cannot persist or render
   * it as a transcript row.
   */
  async executeApprovedPlan(
    execution: PlanExecution,
    durableTurnId: string,
  ): Promise<{ turnId: string }> {
    if (this.disposed) throw new Error("runtime disposed");
    this.assertNotRunning();
    this.retainPendingSteering();
    if (execution.sessionId !== this.sessionId) {
      throw Object.assign(new Error("approved plan belongs to another session"), {
        errorCode: "PLAN_EXECUTION_NOT_FOUND",
      });
    }
    if (!durableTurnId.trim()) {
      throw Object.assign(new Error("execution turn id required"), {
        errorCode: "TURN_NOT_FOUND",
      });
    }
    return this.trackTurnOperation(durableTurnId, () =>
      this.executeApprovedPlanTurn(execution, durableTurnId),
    );
  }

  private async executeApprovedPlanTurn(
    execution: PlanExecution,
    durableTurnId: string,
  ): Promise<{ turnId: string }> {
    // Keep every new user turn small. A capability loaded for the preceding
    // turn can be searched again when the new task actually needs it.
    this.subagentOverrideProviders = {};
    this.resetDeferredToolsForPrompt();
    // Claims are message-scoped: a later prompt must observe edited or newly
    // created instruction files instead of reusing a previous chain.
    this.pathInstructionClaims.clear();
    this.cacheContextRevision += 1;
    this.cacheWarmer.cancel("new turn started");
    invalidateSpeculativeCompaction(this.compactionHost, "new_turn");
    this.turnId = durableTurnId;
    this.acceptingSteering = true;
    this.pendingUserMessageId = undefined;
    this.gracefulStopRequested = false;
    this.runCancelled = false;
    this.resetRunRecoveryState();
    this.turnEpoch += 1;
    this.abortDelegationsFromPreviousTurns();
    this.currentAssistant = undefined;
    this.requestStartedAt = Date.now();
    this.setMode("agent");
    this.autonomousExecution = true;

    const kind = execution.kind === "goal" ? "goal" : "plan";
    const instruction =
      kind === "goal"
        ? [
            "The user approved the goal contract below. Reach that goal now, autonomously.",
            `Use the host-created goal artifact at the workspace-relative path: ${execution.artifact.relativePath}`,
            `Approved goal title: ${execution.title}`,
            `Approval question: ${execution.question}`,
            "Treat the following Markdown as the exact approved contract. Do not renegotiate it, replace it with a new contract, or ask for approval again.",
            "<approved-goal-markdown>",
            execution.plan,
            "</approved-goal-markdown>",
            "Choose your own approach with the normal Agent tools. Then verify every acceptance criterion yourself, running the checks the contract names rather than assuming they pass.",
            "Keep working while a criterion is still unmet and you have an untried approach. Stop early only if a boundary in the contract blocks you or a criterion cannot be verified; say which one and why.",
            "Finish with a report that walks the acceptance criteria one by one, each marked met or unmet with the evidence you observed.",
          ].join("\n")
        : [
            "Execute the approved implementation plan now.",
            `Use the host-created plan artifact at the workspace-relative path: ${execution.artifact.relativePath}`,
            `Approved plan title: ${execution.title}`,
            `Approval question: ${execution.question}`,
            "Treat the following Markdown as the exact approved snapshot. Do not replace it with a new plan or ask for approval again.",
            "<approved-plan-markdown>",
            execution.plan,
            "</approved-plan-markdown>",
            "Implement the approved plan with the normal Agent tools, then report the result.",
          ].join("\n");
    const internalId = `approved-${kind}:${execution.id}`;
    const internalMessage: AgentMessage = {
      role: "user",
      content: instruction,
      timestamp: Date.now(),
    };
    this.appendLiveEntry(internalId, internalMessage);
    this.setAgentActivity({ phase: "starting", since: Date.now() });
    this.setAgentMessages(this.liveSessionContext().messages);
    if (this.automaticCompactionNeeded()) {
      const compacted = await this.runCompaction(
        "threshold",
        false,
        "active_turn",
      );
      if (!compacted) {
        if (this.compactionAborted) {
          this.terminateParentTurn();
          this.finalizeCurrentAssistant("aborted");
          return { turnId: this.turnId };
        }
        if (this.automaticCompactionWouldExceedHardLimit()) {
          this.failCurrentPreflight({
            code: "CONTEXT_COMPACTION_FAILED",
            message:
              "Automatic context compaction failed before approved plan execution",
            retriable: false,
          });
          return { turnId: this.turnId };
        }
      }
    }
    if (this.automaticCompactionWouldExceedHardLimit()) {
      this.failCurrentPreflight({
        code: "CONTEXT_TOO_LARGE",
        message:
          "The approved plan still exceeds the safe model context budget after compaction",
        retriable: false,
      });
      return { turnId: this.turnId };
    }
    await this.agent.continue();
    await this.waitForIdleAndSteering();
    // Same recovery contract as a user prompt: a plan execution that overflows,
    // hits a retriable stream failure, or comes back silent must not end as a
    // run with no end events at all.
    if (!(await this.runPendingRecoveries())) return { turnId: this.turnId };
    if (this.turnHadError) {
      this.terminateParentTurn();
      return { turnId: this.turnId };
    }
    await this.resumeAfterDelegations();
    return { turnId: this.turnId };
  }

  async prompt(
    input: string | RuntimePrompt,
    userMessageId?: string,
    durableTurnId?: string,
  ): Promise<{ turnId: string }> {
    if (this.disposed) throw new Error("runtime disposed");
    this.assertNotRunning();
    const turnId = durableTurnId?.trim() || randomUUID();
    return this.trackTurnOperation(turnId, () =>
      this.promptTurn(input, userMessageId, turnId),
    );
  }

  private async promptTurn(
    input: string | RuntimePrompt,
    userMessageId: string | undefined,
    durableTurnId: string,
  ): Promise<{ turnId: string }> {
    const selectedTools = this.selectedMcpTools(input);
    const modelInput = typeof input !== "string" && input.sessionMessage
      ? { ...input, text: formatSessionMessage(input.text, input.sessionMessage), sessionMessage: undefined }
      : input;
    this.retainPendingSteering();
    this.cacheContextRevision += 1;
    this.cacheWarmer.cancel("new turn started");
    invalidateSpeculativeCompaction(this.compactionHost, "new_turn");
    const nextTurnId = durableTurnId;
    this.turnId = nextTurnId;
    this.acceptingSteering = true;
    this.gracefulStopRequested = false;
    this.runCancelled = false;
    this.turnSubagentUsage = undefined;
    // Capabilities and path-scoped instruction claims belong to one prompt.
    this.subagentOverrideProviders = {};
    this.resetDeferredToolsForPrompt();
    if (selectedTools.length) {
      this.activateDeferredTools(selectedTools);
      this.setAgentTools(this.activeTools());
    }
    this.pathInstructionClaims.clear();
    this.pendingUserMessageId = userMessageId;
    this.resetRunRecoveryState();
    this.autonomousExecution = false;
    const recovered = recoverMalformedToolCalls(this.agent.state.messages);
    if (recovered !== this.agent.state.messages) this.setAgentMessages(recovered);
    // Main resolves this provenance from the Host ledger. Never infer it from
    // prompt text, model output, extension content, or restored history.
    const origin = typeof input === "string" ? undefined : input.sessionMessage;
    this.allowSilentCompletion = origin?.kind === "completion" &&
      origin.targetSessionId === this.sessionId &&
      Boolean(origin.messageId?.trim() && origin.replyToMessageId?.trim());
    this.turnEpoch += 1;
    this.abortDelegationsFromPreviousTurns();
    this.requestStartedAt = Date.now();
    this.setAgentActivity({ phase: "starting", since: Date.now() });
    try {
      const content = promptContent(modelInput);
      const incomingUserMessage: AgentMessage = {
        role: "user",
        content,
        timestamp: Date.now(),
      };
      if (this.automaticCompactionNeeded([incomingUserMessage])) {
        const compacted = await this.runCompaction("threshold", false);
        if (!compacted) {
          if (this.compactionAborted) {
            // Stop landed during the pre-flight checkpoint. Keep the user's
            // message in context and end the turn as aborted, the same way a
            // stop during the provider request ends it (the catch below).
            this.keepPreflightUserMessage(incomingUserMessage);
            throw turnAbortedError("Turn aborted while compacting context");
          }
          // A soft-trigger summary failure is recoverable while the hard
          // provider budget still has room; retain the hard guard below.
          if (this.automaticCompactionWouldExceedHardLimit([incomingUserMessage])) {
            this.failBeforeProviderRequest(incomingUserMessage, {
              code: "CONTEXT_COMPACTION_FAILED",
              message: "Automatic context compaction failed before the model request",
              retriable: false,
            });
            return { turnId: this.turnId };
          }
        } else if (this.automaticCompactionWouldExceedHardLimit([incomingUserMessage])) {
          this.failBeforeProviderRequest(incomingUserMessage, {
            code: "CONTEXT_TOO_LARGE",
            message:
              "The pending prompt still exceeds the safe model context budget after compaction",
            retriable: false,
          });
          return { turnId: this.turnId };
        }
      }
      if (
        !this.compactionEnabled &&
        this.automaticCompactionWouldExceedHardLimit([incomingUserMessage])
      ) {
        this.failBeforeProviderRequest(incomingUserMessage, {
          code: "CONTEXT_TOO_LARGE",
          message:
            "The pending prompt exceeds the safe model context budget while automatic compaction is disabled",
          retriable: false,
        });
        return { turnId: this.turnId };
      }
      await this.extensionBeforeAgentStart(modelInput);
      if (this.runCancelled || this.disposed) {
        this.keepPreflightUserMessage(incomingUserMessage);
        throw turnAbortedError("Turn aborted during extension hooks");
      }
      if (typeof modelInput === "string") {
        await this.agent.prompt(modelInput);
      } else {
        // pi's `(text, images)` form appends every image after the text; the
        // message form keeps an inline image block where the user placed it,
        // which is the same content `promptContent` already built above.
        await this.agent.prompt(incomingUserMessage);
      }
      await this.waitForIdleAndSteering();
      void this.extensionRunner?.emit("agent_settled", { type: "agent_settled" });

      if (!(await this.runPendingRecoveries())) return { turnId: this.turnId };
      if (this.turnHadError) {
        this.terminateParentTurn();
        return { turnId: this.turnId };
      }
      await this.resumeAfterDelegations();
    } catch (err) {
      const classifiedError = classifyAgentError(err);
      const diagnosticError =
        classifiedError.code === "TURN_ABORTED"
          ? classifiedError
          : this.providerErrorWithDiagnostics(
              classifiedError,
              "request",
              this.requestStartedAt !== undefined
                ? Math.max(0, Date.now() - this.requestStartedAt)
                : undefined,
            );
      this.terminateParentTurn();
      this.finalizeCurrentAssistant(
        classifiedError.code === "TURN_ABORTED" ? "aborted" : "error",
        classifiedError.code === "TURN_ABORTED" ? undefined : diagnosticError,
      );
      if (classifiedError.code === "TURN_ABORTED") throw err;
      throw Object.assign(new Error(diagnosticError.message), diagnosticError);
    }
    return { turnId: this.turnId };
  }

  private async extensionBeforeAgentStart(input: string | RuntimePrompt): Promise<void> {
    await runExtensionBeforeAgentStart(this.extensionBridgeHost, input);
  }

  private withExtensionProviderHooks(
    options: SimpleStreamOptions,
    model: Model<Api>,
  ): SimpleStreamOptions {
    return applyExtensionProviderHooks(this.extensionBridgeHost, options, model);
  }

  private assertNotRunning(): void {
    if (!this.getStatus().isRunning) return;
    throw Object.assign(new Error("session already has an active turn"), {
      rpcCode: -32000,
      errorCode: "AGENT_BUSY",
    });
  }

  /** Resolve attachments against the configuration of the running turn. */
  steeringContext(expectedTurnId: string): { projectPath?: string; supportsVision: boolean } {
    if (
      this.disposed || !this.acceptingSteering || this.runCancelled ||
      this.turnHadError || !this.getStatus().isRunning ||
      !expectedTurnId || expectedTurnId !== this.turnId ||
      this.planningState === "awaiting_approval"
    ) {
      throw Object.assign(new Error("The target turn is no longer accepting input"), {
        errorCode: "TURN_NOT_FOUND",
      });
    }
    return { projectPath: this.projectPath, supportsVision: this.model.input.includes("image") };
  }

  steer(input: RuntimePrompt, expectedTurnId: string, message: UiMessage): { accepted: boolean; turnId: string } {
    this.steeringContext(expectedTurnId);
    const queued: AgentMessage = { role: "user", content: promptContent(input), timestamp: Date.now() };
    const toolNames = this.selectedMcpTools(input);
    this.pendingSteering.set(queued, { id: message.id, toolNames });
    this.agent.steer(queued);
    this.steeringWaitAbort?.abort();
    // Main persists this echo through the same outbox as assistant messages.
    this.emit({ type: "message_start", message });
    this.emit({
      type: "message_end", message,
      ...(this.currentAssistant?.status === "streaming"
        ? { precedingAssistant: { ...this.currentAssistant } } : {}),
    });
    return { accepted: true, turnId: this.turnId! };
  }

  private retainPendingSteering(): void {
    this.agent.clearSteeringQueue();
    for (const [message, pending] of this.pendingSteering) {
      if (!this.agent.state.messages.includes(message)) this.setAgentMessages([...this.agent.state.messages, message]);
      this.appendLiveEntry(pending.id, message);
    }
    this.pendingSteering.clear();

  }
  private async waitForIdleAndSteering(): Promise<void> {
    await this.agent.waitForIdle();
    if (!this.acceptingSteering || this.runCancelled || this.turnHadError) {
      this.retainPendingSteering();
      return;
    }
    // Recovery owns the next request when the previous response failed. Its
    // continuation will consume steering after repairing the context/backoff.
    if (this.suppressOverflowRunEnd || this.suppressProviderRetryRunEnd ||
        this.suppressSilentTurnRunEnd || this.suppressProgressTurnRunEnd) return;
    while (this.pendingSteering.size && this.acceptingSteering && !this.runCancelled && !this.turnHadError) {
      this.steeringContinuation = true;
      try {
        await this.agent.continue();
        await this.agent.waitForIdle();
        // The steering continuation may itself finish with a recoverable
        // provider/silent/overflow/progress failure. Let runPendingRecoveries
        // repair that assistant tail before another steering continuation.
        if (
          this.suppressOverflowRunEnd ||
          this.suppressProviderRetryRunEnd ||
          this.suppressSilentTurnRunEnd ||
          this.suppressProgressTurnRunEnd
        ) return;
      } finally {
        this.steeringContinuation = false;
      }
    }
  }

  async abort(): Promise<void> {
    const turnId = this.turnId;
    const settlement = turnId
      ? this.activeTurnSettlements.get(turnId)
      : undefined;
    this.acceptingSteering = false;
    this.gracefulStopRequested = false;
    this.runCancelled = true;
    this.cacheContextRevision += 1;
    this.cacheWarmer.cancel("aborted");
    invalidateSpeculativeCompaction(this.compactionHost, "aborted");
    this.steeringWaitAbort?.abort();
    this.extensionRunner?.cancelPending();
    this.resolvePendingAskTools();
    this.abortRunningDelegations();
    this.turnSubagentUsage = undefined;
    this.agent.abort();
    this.providerRetryAbort?.abort();
    if (this.compactionInProgress) this.compactionAborted = true;
    this.compactionAbort?.abort();
    // `agent.abort()` normally fires the signal each in-flight tool was handed,
    // and the tool executor reacts to that. When the signal does not reach a
    // tool, the executor keeps awaiting `tools.execute`, the turn never
    // settles, and this method never returns. The renderer awaits this RPC
    // before it clears the "processing" state, so one unyielding tool pinned
    // the whole session until it finished on its own (#1767). Drive the tools
    // from here as well, so a stop always releases them.
    for (const abortTool of [...this.activeToolAborts]) abortTool();
    await settlement;
    if (this.hostTaskLeases) {
      const completions = this.runningDelegations().map((record) => record.completion);
      if (completions.length > 0) {
        let abortWaitTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.allSettled(completions),
            new Promise<void>((resolve) => {
              abortWaitTimer = setTimeout(resolve, 5_000);
            }),
          ]);
        } finally {
          if (abortWaitTimer !== undefined) clearTimeout(abortWaitTimer);
        }
      }
    }
  }

  private trackTurnOperation<T>(
    turnId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    let settle!: () => void;
    const settlement = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.activeTurnSettlements.set(turnId, settlement);
    let result: Promise<T>;
    try {
      result = operation();
    } catch (error) {
      if (this.activeTurnSettlements.get(turnId) === settlement) {
        this.activeTurnSettlements.delete(turnId);
      }
      settle();
      throw error;
    }
    return result.finally(() => {
      if (this.activeTurnSettlements.get(turnId) === settlement) {
        this.activeTurnSettlements.delete(turnId);
      }
      settle();
    });
  }

  /** Ask pi-agent-core to stop after the current assistant/tool turn. */
  requestGracefulStop(): { requested: boolean } {
    if (this.disposed || !this.agent.state.isStreaming) {
      return { requested: false };
    }
    this.acceptingSteering = false;
    this.gracefulStopRequested = true;
    return { requested: true };
  }

  getStatus(): AgentStatus {
    return {
      sessionId: this.sessionId,
      isRunning:
        this.agent.state.isStreaming ||
        this.compactionInProgress ||
        this.agentActivity !== undefined ||
        (!this.turnHadError && !this.runCancelled && this.runningDelegations().length > 0),
      currentTurnId: this.turnId,
      modelId: this.provider.modelId,
      pendingToolConfirmations: 0,
      planningState: this.planningState,
      ...(this.pendingPlanId ? { pendingPlanId: this.pendingPlanId } : {}),
      ...(this.agentActivity ? { activity: this.agentActivity } : {}),
      ...(this.cacheWarmingMode !== "off" || this.cacheWarmer.status.warmCount > 0
        ? { cacheWarming: this.cacheWarmer.status }
        : {}),
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const runner = this.extensionRunner;
    this.extensionRunner = undefined;
    const closingExtensions = runner?.dispose();
    this.cacheContextRevision += 1;
    this.cacheWarmer.cancel("disposed");
    disposeSpeculativeCompaction(this.compactionHost);
    this.acceptingSteering = false;
    this.runCancelled = true;
    this.steeringWaitAbort?.abort();
    this.resolvePendingAskTools();
    this.abortRunningDelegations();
    this.delegations.waitTargets = undefined;
    this.pathInstructionClaims.clear();
    this.failedHostToolCalls.clear();
    this.mutationFailureCounts.clear();
    this.mutationRecoveryGraces.clear();
    this.mutationOwners.clear();
    this.delegations.clearCallTracking();
    this.pendingMutationTermination = undefined;
    this.terminatingToolCalls.clear();
    this.appendedDelegationRowIds.clear();
    this.gracefulStopRequested = false;
    this.hostCloseUnsubscribe?.();
    this.hostCloseUnsubscribe = undefined;
    this.agent.abort();
    this.providerRetryAbort?.abort();
    // agent.abort() can miss a tool still inside tools.execute. Same walk as abort().
    for (const abortTool of [...this.activeToolAborts]) abortTool();
    this.cleanupActiveToolProgress();
    if (this.compactionInProgress) this.compactionAborted = true;
    this.compactionAbort?.abort();
    this.streamSink.dispose();
    await closingExtensions;
  }
}
