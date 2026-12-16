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
