export {
  AlreadyExistsError,
  FailedPreconditionError,
  HostServiceError,
  InvalidArgumentError,
  NotFoundError,
  PermissionDeniedError,
  ResourceExhaustedError,
  UnauthenticatedError,
  UnimplementedError,
} from "./errors.js";
export {
  canonicalJsonStringify,
  eventPayloadJsonStringify,
  parseStrictJson,
  pythonJsonStringify,
} from "./json.js";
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
  type UnaryRpcHandler,
} from "./rpc-registry.js";
export {
  isPlainRecord,
  msToIsoString,
  readBooleanField,
  readNumberField,
  readOptionalBooleanField,
  readOptionalNumberField,
  readOwnField,
  readStringArrayField,
  readStringField,
} from "./rpc-fields.js";
export {
  computeMessageSearchText,
  extractRawSearchText,
  migrateDatabaseToV21,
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
  ALLOWED_V21_TABLES,
  REQUIRED_POST_V2_TABLES,
  RETIRED_MIGRATION_TABLES,
  SCHEMA_VERSION,
  validateDatabaseSchema,
} from "./schema.js";
export { NodeHostStore } from "./store.js";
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
  mergeUsage,
  parseStoredJsonObject,
  parseStrictJsonObject,
  recordUsage,
  usageOperations,
  validateUsage,
  type JsonRecord,
  type TurnUsageCost,
} from "./turn-usage.js";
export {
  beginTurn,
  registerTurnsModule,
  type BeginTurnOptions,
} from "./turns.js";
