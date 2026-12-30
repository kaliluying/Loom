export {
  AlreadyExistsError,
  CancelledError,
  DeadlineExceededError,
  FailedPreconditionError,
  HostServiceError,
  InvalidArgumentError,
  NotFoundError,
  PermissionDeniedError,
  ResourceExhaustedError,
  UnauthenticatedError,
  UnimplementedError,
  UnavailableError,
} from "./errors.js";
export {
  canonicalJsonStringify,
  clonePlainRecord,
  compactJsonStringify,
  eventPayloadJsonStringify,
  parseStoredJsonObject,
  parseStrictJson,
  parseStrictJsonObject,
  pythonJsonStringify,
  sortJsonValue,
  tryParseJson,
  type JsonRecord,
} from "./json.js";
export {
  canonicalDataDir,
  ensureParentDirsWithinRoot,
  isRealDirectory,
  isRegularNonSymlinkDir,
  isStrictlyWithinDir,
  isWithinDir,
  lstatOrNull,
  readRegularFileNoFollow,
  sha256Hex,
  writeFileAtomicNoFollow,
  writeRegularFileNoFollow,
} from "./path-safety.js";
export {
  assertPrivateDirectory,
  assertSupportedPlatform,
  prepareUnixSocketEndpoint,
} from "./locks.js";
export { runNodeHostCli } from "./bootstrap.js";
export {
  HOST_VERSION,
  PROTOCOL_VERSION,
  createHostControlGrpcServer,
  type HostControlServerOptions,
  type RunningGrpcServer,
} from "./grpc-server.js";
export { DEFAULT_HOST_CONTROL_MODULES } from "./default-modules.js";
export {
  admitBrowserAction,
  executeNetwork,
  registerNetworkBrowserModule,
} from "./network-browser.js";
export {
  classifyDnsAnswers,
  isGlobalAddress,
  isLoopbackAddress,
} from "./network-address.js";
export {
  admitMcpTool,
  deleteMcpServer,
  getMcpServer,
  listMcpServers,
  registerMcpModule,
  setMcpServer,
  type ProtoDeleteMcpServerResponse,
  type ProtoMcpAdmissionResponse,
  type ProtoMcpServerRecord,
  type ProtoMcpServerResponse,
  type ProtoMcpServersResponse,
} from "./mcp.js";
export {
  deleteCredential,
  deleteSecret,
  getCredential,
  getSecret,
  hasSecret,
  listCredentials,
  registerCredentialsModule,
  resolveCredential,
  setCredential,
  setSecret,
  type ProtoCredentialRecord,
  type ProtoCredentialResponse,
  type ProtoCredentialsResponse,
  type ProtoDeleteCredentialResponse,
  type ProtoResolveCredentialResponse,
  type ProtoSecretResponse,
} from "./credentials.js";
export {
  NodeSecretStore,
  PROVIDER_SECRET_CLEANUP_NS,
  secretRefForCredential,
  secretRefForProvider,
  secretRefForProviderOauth,
} from "./secrets.js";
export {
  HostControlRegistry,
  writeStreamChunkWithTimeout,
  type DesktopRpcContext,
  type DesktopRpcHandler,
  type HostControlModule,
  type ServerStreamRpcHandler,
  type ToolRpcHandler,
  type UnaryRpcHandler,
} from "./rpc-registry.js";
export {
  firstTruthyString,
  isPlainRecord,
  msToIsoString,
  readBooleanField,
  readNonEmptyStringField,
  readNumberField,
  readOptionalBooleanField,
  readOptionalNumberField,
  readOptionalStringField,
  readOwnField,
  readStringArrayField,
  readStringField,
} from "./rpc-fields.js";
export {
  computeMessageSearchText,
  extractRawSearchText,
  migrateDatabaseToV22,
  migrateDatabaseToV23,
  resolvePathStrictFalse,
  sweepOrphanedArtifacts,
} from "./migrations.js";
export {
  startNodeHostServer,
  validateBootstrapToken,
  type NodeHostServerOptions,
  type RunningNodeHost,
} from "./runtime.js";
export {
  ALLOWED_V22_TABLES,
  REQUIRED_POST_V2_TABLES,
  RETIRED_MIGRATION_TABLES,
  SCHEMA_VERSION,
  validateDatabaseSchema,
} from "./schema.js";
export { NodeHostStore } from "./store.js";
export {
  DEFAULT_RING_CAPACITY,
  DEFAULT_SUBSCRIBER_QUEUE_CAPACITY,
  EventPushSubscription,
  HostEventBus,
  isCriticalHostEvent,
  type EventSubscriptionOptions,
} from "./event-ring.js";
export {
  backgroundTaskOutput,
  listBackgroundTasks,
  startBackgroundTask,
  stopAllBackgroundTasks,
  stopBackgroundTask,
  withStoppedSessionBackgroundTasks,
} from "./background-tasks.js";
export {
  createProjectGroup,
  getProjectGroupContext,
  getProjectGroupInstructions,
  getProjectGroupMemory,
  getProjectMemoryByPath,
  listProjectGroups,
  projectGroupForPath,
  registerProjectGroupsModule,
  removeProjectsByPath,
  renameProjectGroup,
  replaceProjectGroupSessionRoots,
  setProjectGroupInstructions,
  setProjectGroupMemory,
  setProjectMemoryByPath,
  updateProjectGroup,
  type ProjectGroupContextRecord,
  type ProjectMemoryEntry,
  type ProjectMemoryRecord,
  type ProtoProjectGroup,
  type ProtoProjectGroupRoot,
  type RemoveProjectsResult,
} from "./project-groups.js";
export {
  createSession,
  ensureActiveSession,
  getSession,
  getSnapshot,
  listSessions,
  renameSession,
  type ProtoSession,
  type ProtoSnapshot,
} from "./sessions.js";
export {
  archiveSession,
  deleteSession,
  moveSessionProject,
  registerSessionLifecycleModule,
  restoreSession,
  searchSessions,
  type DeleteSessionMode,
  type DeleteSessionResult,
  type SearchSessionsResult,
  type SessionMessageMatch,
  type SessionSearchHit,
} from "./session-lifecycle.js";
export {
  clearNotifications,
  deleteState,
  emitHostNotification,
  getSettings,
  getState,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  registerSettingsNotificationsModule,
  setSettings,
  updateState,
  type ProtoHostNotification,
  type ProtoNotificationRecord,
  type ProtoNotificationsList,
  type ProtoStateEntry,
} from "./settings-notifications.js";
export {
  boundModelIds,
  cacheProviderModels,
  configuredModels,
  deleteProviderModelCache,
  listProviderModels,
  pruneProviderModelCache,
  readProviderOrderRanks,
  readSavedProviderOrderList,
  sortByProviderOrder,
  writeProviderOrderList,
  type ProtoProviderModelsResponse,
} from "./provider-models.js";
export {
  forgetProviderSecretCleanup,
  isProviderSecretCleanupPending,
  queueProviderSecretCleanup,
  recoverProviderSecrets,
  resolveProviderSecret,
  rowToProtoProvider,
  stageProviderSecret,
  withProviderWrite,
  type ProtoProviderRecord,
  type ProtoProviderResponse,
  type ProtoResolveProviderSecretResponse,
} from "./provider-secrets.js";
export {
  syncPluginProviders,
  type PluginProviderDeclarationInput,
  type ProtoSyncPluginProvidersResponse,
} from "./plugin-providers.js";
export {
  createProvider,
  deleteProvider,
  getProvider,
  listProviders,
  registerProvidersModule,
  reorderProviders,
  setProviderSecret,
  updateProvider,
  type ProtoDeleteProviderResponse,
  type ProtoProvidersResponse,
  type ProtoReorderProvidersResponse,
} from "./providers.js";
export {
  markReviewRolledBack,
  registerReviewModule,
  rollbackReviewChange,
  type ReviewRollbackResult,
  type ReviewRollbackStatus,
} from "./review-rollback.js";
export {
  WORKTREE_BRANCH_NAMESPACE,
  WorktreeError,
  copyWorktreeIncludes,
  probeWorktree,
  probeWorktreeRepo,
  readWorktreeRow,
  sanitizedGitEnv,
  type GitResult,
  type WorktreeProbeInfo,
  type WorktreeProbeResult,
} from "./worktree-git.js";
export {
  WORKTREE_SETUP_LOG_LIMIT,
  cleanupDeletedSessionWorktree,
  closeWorktreeSetups,
  createWorktreeForSession,
  recoverOrphanedWorktrees,
  removeWorktreeRecord,
  startWorktreeSetup,
  type PendingWorktreeSetup,
} from "./worktrees.js";
export {
  getWorktreeBehind,
  getWorktreeBehindAll,
  getWorktreeLocation,
  getWorktreePendingWork,
  getWorktreeSetupCommand,
  getWorktreeSetupLog,
  mergeWorktree,
  previewWorktree,
  registerWorktreesModule,
  setWorktreeSetupCommand,
  syncWorktree,
  type WorktreeBehindAllResult,
  type WorktreeBehindResult,
  type WorktreeMergeResult,
  type WorktreePendingWork,
  type WorktreePreview,
  type WorktreePreviewCommit,
  type WorktreePreviewFile,
  type WorktreePreviewResult,
  type WorktreeSetupLogResult,
  type WorktreeSyncResult,
} from "./worktree-sync.js";
export {
  commitTurnResult,
  getTurn,
  type CommitTurnProposal,
} from "./turn-commit.js";
export {
  beginTurnDesktop,
  configureSession,
  endTurnCompat,
  registerTurnDesktopMethods,
  registerTurnDesktopModule,
  type EndTurnCompatOptions,
  type EndTurnCompatResult,
} from "./turn-desktop.js";
export {
  AbortedError,
  collaborationBindLocked,
  collaborationSettleLocked,
  formatTurnResultProto,
  generateLeaseToken,
  interruptTurnAndTasksLocked,
  mapTurnRow,
  nextTurnCreatedAtLocked,
  readTurnRow,
  TURN_LEASE_DURATION_MS,
  verifyTurnLease,
  verifyTurnLeaseLocked,
  type CommittedOutcome,
  type LeaseCheckOutcome,
  type ProtoTurnAdmission,
  type ProtoTurnResult,
  type TurnRow,
  type VerifyTurnLeaseInput,
} from "./turn-leases.js";
export {
  appendMessage,
  clearInflightIfMessage,
  findSessionMessageRow,
  isIsoTimestampWithZone,
  recoverInflightForTurnLocked,
  recoverInflightMessages,
  saveInflightMessage,
  upsertTurnMessage,
  validateTurnMessage,
  type AppendMessageResult,
} from "./turn-messages.js";
export {
  hasUsageOperations,
  mergeUsage,
  recordUsage,
  usageOperations,
  validateUsage,
  type TurnUsageCost,
} from "./turn-usage.js";
export {
  beginTurn,
  registerTurnsModule,
  type BeginTurnOptions,
} from "./turns.js";
export { registerTaskLeasesModule } from "./task-leases.js";
export { registerTaskCollaborationModule } from "./task-collaboration.js";
export { recoverPlanApprovals, claimPlanExecution, finishPlanExecution } from "./plan-state.js";
export { registerPlansModule } from "./plans.js";
export { registerScheduledRunsModule, recoverScheduledRuns } from "./scheduled-runs.js";
export {
  MAX_ARTIFACT_BYTES,
  MAX_ARTIFACT_CHUNK_BYTES,
  discardArtifact,
  publishArtifact,
  readArtifactRange,
  recordArtifact,
  type ArtifactMetadata,
} from "./artifacts.js";
export {
  DEFAULT_DISTILL_MIN_BYTES,
  DEFAULT_DISTILL_MIN_SAVINGS_RATIO,
  DISTILLER_DISABLE_ENV,
  appendDistillerArtifactFooter,
  detectCommandFamily,
  distillCliOutput,
  distillShellContent,
  formatDistillerFooter,
  isDistillerDisabledByEnv,
  type DistillArtifactRef,
  type DistillContentItem,
  type DistillResult,
  type DistillShellContentResult,
  type DistillerFamily,
  type DistillerOptions,
} from "./cli-output-distiller.js";
export { registerWorkspaceReadModule, MAX_READ_BYTES } from "./workspace-read.js";
export { registerCapabilityDocumentsModule } from "./capability-registration.js";
export {
  ComputerUseService,
  getComputerUseService,
  registerComputerUseModule,
  type ComputerUseServiceOptions,
} from "./computer-use.js";
export {
  ComputerUseClient,
  ComputerUseClientError,
  deriveComputerUseSocketPath,
  resolveComputerUseHelperPath,
  type ComputerUseClientOptions,
  type ComputerUseWireError,
  type ComputerUseWireResponse,
} from "./computer-use-client.js";
export {
  FORBIDDEN_COMPUTER_USE_BUNDLES,
  assertAllowedComputerTarget,
  getForbiddenTargetSummary,
  isForbiddenComputerTarget,
} from "./computer-use-forbidden.js";
export { admitPluginTool, registerPluginAdmissionModule, type ProtoPluginToolAdmission } from "./plugin-admission.js";
export {
  LOOM_RG_PATH_ENV,
  resolveRipgrepBinary,
  rewriteAsarPath,
  type ResolveRipgrepOptions,
  type RipgrepResolution,
  type RipgrepSource,
} from "./ripgrep.js";
export { registerWorkspaceSearchModule } from "./workspace-search.js";
export {
  buildRepoMap,
  disposeRepoMapIndex,
  getOrBuildRepoMapIndex,
  invalidateRepoMapIndex,
  searchSymbols,
} from "./repo-map-index.js";
export { detectLanguage, extractFileSymbols } from "./symbol-extractor.js";
export { clearWorkspaceEditRegisters, registerWorkspaceMutationModule } from "./workspace-mutations.js";
