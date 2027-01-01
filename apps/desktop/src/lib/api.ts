import { projectPlanHistory } from "./plan-history";
import {
  isToolArtifactReadInput,
  isToolArtifactReadResult,
  type ToolArtifactReadInput,
  type ToolArtifactReadResult,
} from "@loom/shared";
import type {
  ScheduledTaskRun,
  ActivationScope,
  AgentCapabilityMove,
  AgentCapabilityQuery,
  AgentEventEnvelope,
  AgentCompactRequest,
  AgentCompactResponse,
  AgentPromptRequest,
  AgentSteerRequest,
  UiMessage,
  MessageRevisionSummary,
  AgentPromptResponse,
  AgentStopResponse,
  AgentStopSubagentsRequest,
  AgentStopSubagentsResponse,
  AgentQueueChangedEvent,
  AgentQueuePushRequest,
  QueuedTurnSummary,
  AgentStatus,
  AskToolResolution,
  PendingInteractiveRequests,
  AgentInstructionFile,
  AppSettings,
  CommandShellCatalog,
  AppVersionInfo,
  BrowserAction,
  BrowserState,
  CommandItem,
  ComposerCommand,
  ComposerPasteFile,
  ComposerPastedFile,
  FsChatRefResolveResult,
  FsEntry,
  FsImageDataUrlResult,
  FsIndexResult,
  FsReadResult,
  HostHealth,
  HostStatusEvent,
  MarketSource,
  McpCatalogEntry,
  SkillCatalogEntry,
  ModelInfo,
  McpServerInput,
  McpServerRecord,
  McpServerStatus,
  McpOAuthLoginEvent,
  OnboardingState,
  OAuthLoginEvent,
  OAuthRespondInput,
  OAuthStartResult,
  OAuthVendor,
  PluginSummary,
  PluginPermissionReview,
  PluginSettingDefinition,
  PluginServiceStatus,
  PluginProviderCatalogMeta,
  PluginViewMeta,
  PluginScenicThemesDestinationMeta,
  PluginTheme,
  MarketPluginSummary,
  MarketPluginDetail,
  PluginInstallResult,
  PluginInstallProgress,
  PluginReviewPage,
  PluginReviewQuery,
  PluginReviewSummary,
  PluginReviewTicker,
  ProjectRecord,
  ProjectGroupRecord,
  ProjectMemory,
  ProjectMemoryEntry,
  ProjectWorkspace,
  ScheduledTask,
  ProviderCreateInput,
  ProviderPublic,
  ProviderReorderInput,
  ProviderUpdateInput,
  Result,
  SessionDetail,
  SessionSearchPage,
  SessionSearchContext,
  SessionSearchContextRequest,
  SessionSummary,
  CreatedSessionWorktree,
  WorktreeMergeOutcome,
  WorktreeMergePreview,
  WorktreePendingWork,
  WorktreeSyncOutcome,
  WorktreeBehindCounts,
  WorktreeProbeResult,
  WorktreeSetupLog,
  SessionCollaborationSummary,
  TraySessionPreferences,
  ToolPermissionResolution,
  BuiltinSkillRecord,
  UserSkillInput,
  UserSkillRecord,
  UserSubagentInput,
  UserSubagentRecord,
  SubagentDefinition,
  WorkspaceDiff,
  AppMenuCommand,
  AppNotification,
  NativeMenuAction,
  WorkPanelTabMenuAction,
  WorkPanelTabMenuRequest,
  NotificationListResult,
  ReviewRollbackResult,
  PlanProposal,
  PlanResolveRequest,
  PlanResolutionResult,
  PlanningStateEvent,
  PlansPendingResult,
  WindowControlAction,
  CloseBehavior,
  LifecycleDialogChoice,
  LifecycleDialogKind,
  LifecycleDialogRequest,
  TrustedExtensionStatusEvent,
  TrustedExtensionUiPrompt,
  TrustedExtensionUiPromptResponse,
  SessionTodoSnapshot,
  StorageInfo,
} from "@loom/shared";
import {
  defaultCommandShellForPlatform,
  IPC,
  isCacheWarmingMode,
  isCommandShellId,
  isPromptCacheRetention,
  normalizeCacheWarmingMode,
  normalizePromptCacheRetention,
  normalizeLargePasteThreshold,
  normalizeMode,
  normalizeNetworkProxy,
  normalizeNetworkPolicy,
  resolveFontScale,
  resolveShowCacheDiagnostics,
  normalizeChatContentMaxWidth,
  validateNetworkPolicy,
  validateNetworkProxy,
  validateSpeechSettings,
} from "@loom/shared";

declare global {
  interface Window {
    loom?: {
      invoke: <T = unknown>(channel: string, ...args: unknown[]) => Promise<Result<T>>;
      on: (channel: string, listener: (...args: unknown[]) => void) => () => void;
      channels: typeof IPC;
      platform: NodeJS.Platform;
      /** Authoritative OS locale passed from the main process at window creation. */
      locale?: string;
      /** Resolve a native dropped File to its source path. */
      getDroppedFilePath?: (file: File) => string | null;
    };
  }
}

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  if (!window.loom?.invoke) {
    throw new Error("loom preload bridge unavailable");
  }
  const result = await window.loom.invoke<T>(channel, ...args);
  if (!result.ok) {
    const error = new Error(result.error.message) as Error & {
      code?: string;
      details?: unknown;
    };
    error.code = result.error.code;
    error.details = result.error.details;
    throw error;
  }
  return result.data;
}

/** One chat-started background command reported by the Node Host. */
export type BackgroundTaskSummary = {
  id: string;
  sessionId: string;
  command: string;
  commandShellId: string;
  state: "running" | "exited" | "failed" | "stopped";
  elapsedMs: number;
  exitCode?: number;
};

export type BackgroundTasksListResult = {
  tasks: BackgroundTaskSummary[];
  version: number;
};

export type BackgroundTaskOutput = {
  id: string;
  state: "running" | "exited" | "failed" | "stopped";
  exitCode?: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
};

/** `session.create` input: summary fields plus the isolation switch. */
export type CreateSessionInput = Partial<SessionSummary> & {
  /** Run the session in its own git worktree (ADR 0329). */
  isolated?: boolean;
};

function normalizeSession(session: SessionSummary): SessionSummary {
  return {
    ...session,
    source: session.source ?? "desktop",
    mode: normalizeMode((session as { mode?: unknown }).mode),
  };
}

function normalizeSessionDetail(detail: SessionDetail | null): SessionDetail | null {
  return detail
    ? {
        ...detail,
        messages: projectPlanHistory(detail.messages, detail.planHistory ?? [], detail.id),
        mode: normalizeMode((detail as { mode?: unknown }).mode),
      }
    : null;
}

export type SessionHistoryReadOptions = {
  /** Center a bounded read on this stable ID and retain its original text. */
  messageAround?: string;
  /** Return the newest page ending before this zero-based message offset. */
  messageBefore?: number;
  /** Maximum number of messages in the returned page. */
  messageLimit?: number;
  /** Maximum characters per displayed message/value field. */
  contentLimit?: number;
};

type TranscriptDisplayMode = NonNullable<AppSettings["transcriptDisplayMode"]>;

function isTranscriptDisplayModeValue(value: unknown): value is TranscriptDisplayMode {
  return value === "flat" || value === "command-first" || value === "fully-folded";
}

export function normalizeSettings(settings: AppSettings): AppSettings {
  return {
    ...settings,
    sidebarRunningIndicators: settings.sidebarRunningIndicators !== false,
    sidebarRunningBadge: settings.sidebarRunningBadge !== false,
    sidebarRunningRail: settings.sidebarRunningRail === true,
    keepCommandsExpanded: settings.keepCommandsExpanded !== false,
    transcriptDisplayMode: isTranscriptDisplayModeValue(settings.transcriptDisplayMode)
      ? settings.transcriptDisplayMode
      : "fully-folded",
    defaultMode: normalizeMode((settings as { defaultMode?: unknown }).defaultMode),
    infiniteProviderRetry:
      (settings as { infiniteProviderRetry?: unknown }).infiniteProviderRetry === true,
    cacheWarmingMode: normalizeCacheWarmingMode(
      (settings as { cacheWarmingMode?: unknown }).cacheWarmingMode,
    ),
    cacheRetention: normalizePromptCacheRetention(
      (settings as { cacheRetention?: unknown }).cacheRetention,
    ),
    showCacheDiagnostics: resolveShowCacheDiagnostics(
      settings as { showCacheDiagnostics?: unknown },
    ),
    defaultCommandShell: isCommandShellId(
      (settings as { defaultCommandShell?: unknown }).defaultCommandShell,
    )
      ? (settings as { defaultCommandShell: AppSettings["defaultCommandShell"] })
          .defaultCommandShell
      : defaultCommandShellForPlatform(window.loom?.platform ?? ""),
    largePasteThreshold: normalizeLargePasteThreshold(
      (settings as { largePasteThreshold?: unknown }).largePasteThreshold,
    ),
    fontScale: resolveFontScale(settings),
    networkProxy: normalizeNetworkProxy(
      (settings as { networkProxy?: unknown }).networkProxy,
    ),
    networkPolicy: normalizeNetworkPolicy(
      (settings as { networkPolicy?: unknown }).networkPolicy,
    ),
  };
}

function subscribe<T>(
  channel: string,
  listener: (payload: T) => void,
  transform?: (raw: unknown) => T | undefined,
): () => void {
  if (!window.loom?.on) return () => undefined;
  return window.loom.on(channel, (payload) => {
    if (!transform) {
      listener(payload as T);
      return;
    }
    const mapped = transform(payload);
    if (mapped !== undefined) listener(mapped);
  });
}

function invalidParam(message: string, errorCode = "INVALID_PARAMS"): never {
  throw Object.assign(new Error(message), { errorCode });
}

type ModelCatalogStatus = {
  loaded: boolean;
  source: "bundled" | "remote" | "empty";
  catalogPath: string;
  fetchedAt?: string;
  providerCount: number;
  modelCount: number;
  lastError?: string;
};

export function validateSettingsWrite(settings: AppSettings): AppSettings {
  const value = settings as Record<string, unknown>;
  const has = (key: string) => Object.prototype.hasOwnProperty.call(value, key);

  if (
    settings.thinkingDisplayMode !== undefined &&
    settings.thinkingDisplayMode !== "detailed" &&
    settings.thinkingDisplayMode !== "compact"
  ) {
    invalidParam("thinkingDisplayMode is invalid");
  }
  if (has("showThinking") && typeof value.showThinking !== "boolean") {
    invalidParam("showThinking is invalid");
  }
  if (has("transcriptDisplayMode") && !isTranscriptDisplayModeValue(value.transcriptDisplayMode)) {
    invalidParam("transcriptDisplayMode is invalid");
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "defaultCommandShell") &&
    !isCommandShellId(value.defaultCommandShell)
  ) {
    invalidParam("defaultCommandShell is invalid", "COMMAND_SHELL_INVALID");
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "largePasteThreshold") &&
    normalizeLargePasteThreshold(value.largePasteThreshold) !== value.largePasteThreshold
  ) {
    invalidParam("largePasteThreshold is invalid");
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "fontScale") &&
    resolveFontScale({ fontScale: value.fontScale }) !== value.fontScale
  ) {
    invalidParam("fontScale is invalid");
  }
  if (has("chatContentMaxWidth")) {
    const next = normalizeChatContentMaxWidth(value.chatContentMaxWidth);
    if (next === undefined || next !== value.chatContentMaxWidth) {
      invalidParam("chatContentMaxWidth is invalid");
    }
  }
  if (has("infiniteProviderRetry") && typeof value.infiniteProviderRetry !== "boolean") {
    invalidParam("infiniteProviderRetry is invalid");
  }
  if (has("cacheWarmingMode") && !isCacheWarmingMode(value.cacheWarmingMode)) {
    invalidParam("cacheWarmingMode is invalid");
  }
  if (has("cacheRetention") && !isPromptCacheRetention(value.cacheRetention)) {
    invalidParam("cacheRetention is invalid");
  }
  for (const key of [
    "showCacheDiagnostics", "smoothStreaming", "inlineVisualizations",
    "sidebarRunningIndicators", "sidebarRunningBadge", "sidebarRunningRail",
    "sidebarSessionTime", "macosWindowTranslucency", "keepCommandsExpanded",
  ] as const) {
    if (has(key) && typeof value[key] !== "boolean") {
      invalidParam(`${key} is invalid`);
    }
  }
  if (has("networkProxy")) {
    const proxy = validateNetworkProxy(value.networkProxy);
    if (!proxy.ok) invalidParam(proxy.error, "INVALID_ARGUMENT");
    value.networkProxy = proxy.value;
  }
  if (has("networkPolicy")) {
    const policy = validateNetworkPolicy(value.networkPolicy);
    if (!policy.ok) invalidParam(policy.error, "INVALID_ARGUMENT");
    value.networkPolicy = policy.value;
  }
  if (has("speech")) {
    settings.speech = validateSpeechSettings(value.speech);
  }
  return settings;
}

function normalizePlanProposal(proposal: PlanProposal): PlanProposal {
  return { ...proposal };
}

function normalizePendingPlans(result: PlansPendingResult): PlansPendingResult {
  return {
    ...result,
    plans: result.plans.map(normalizePlanProposal),
  };
}

function normalizePlansChangedEvent(value: unknown): PlanningStateEvent {
  const raw = (value ?? {}) as PlanningStateEvent & {
    execution?: {
      id?: unknown;
      proposalId?: unknown;
      state?: unknown;
    };
  };
  const execution = raw.execution;
  if (!execution) return raw;
  const executionState =
    execution.state === "queued" ||
    execution.state === "running" ||
    execution.state === "completed" ||
    execution.state === "interrupted"
      ? execution.state
      : undefined;
  return {
    ...raw,
    ...(raw.proposalId || typeof execution.proposalId !== "string"
      ? {}
      : { proposalId: execution.proposalId }),
    ...(raw.executionId || typeof execution.id !== "string"
      ? {}
      : { executionId: execution.id }),
    ...(raw.executionState || !executionState
      ? {}
      : { executionState }),
  };
}

export const api = {
  readToolArtifact: async (input: ToolArtifactReadInput): Promise<ToolArtifactReadResult> => {
    if (!isToolArtifactReadInput(input)) throw new Error("Invalid artifact read request");
    const result = await invoke<unknown>(IPC.invoke.toolReadArtifact, input);
    if (!isToolArtifactReadResult(result, input)) throw new Error("Invalid artifact read response");
    return result;
  },
  getVersion: () => invoke<AppVersionInfo>(IPC.invoke.appGetVersion),
  health: () => invoke<HostHealth>(IPC.invoke.appHealth),
  getOnboarding: () => invoke<OnboardingState>(IPC.invoke.appGetOnboarding),
  dismissOnboarding: () => invoke(IPC.invoke.appDismissOnboarding),
  listNotifications: (input?: { unreadOnly?: boolean; limit?: number }) =>
    invoke<NotificationListResult>(IPC.invoke.notificationList, input ?? {}),
  markNotificationRead: (id: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.notificationMarkRead, { id }),
  markAllNotificationsRead: () =>
    invoke<{ ok: boolean }>(IPC.invoke.notificationMarkAllRead),
  clearNotifications: () =>
    invoke<{ ok: boolean }>(IPC.invoke.notificationClear),
  showNativeNotification: (input: {
    id: string;
    sessionId: string;
    kind: "task" | "interactive";
    title: string;
    body: string;
    /** Durable task timestamp used by Main to reject pre-dismissal replays. */
    createdAt?: string;
  }) => invoke<{ shown: boolean }>(IPC.invoke.notificationShowNative, input),
  setNotificationViewingSession: (sessionId: string | null) =>
    invoke<{ ok: boolean }>(IPC.invoke.notificationSetViewingSession, {
      sessionId,
    }),
  /**
   * Report the session on screen to the main process. Plugin
   * `pi.session.getActive()` and the `session:activated` event answer from it,
   * so the shell — not a plugin — is what decides which session is active.
   */
  setPluginActiveSession: (input: {
    sessionId: string | null;
    projectPath?: string | null;
    /** Renderer-side counter: a slower push must never undo a newer one. */
    seq?: number;
    /** Identifies the renderer load: a reload restarts the counter, and the
     * main-side high-water mark restarts with it (#1753). */
    bootId?: string;
  }) => invoke<{ ok: boolean }>(IPC.invoke.pluginSessionActive, input),
  listSessions: () =>
    invoke<{ sessions: SessionSummary[]; runningSessionIds?: string[] }>(IPC.invoke.sessionList).then((result) => ({
      ...result,
      sessions: result.sessions.map(normalizeSession),
    })),
  createSession: (input?: CreateSessionInput) =>
    invoke<{ session: SessionSummary; worktree?: CreatedSessionWorktree }>(
      IPC.invoke.sessionCreate,
      input ?? {},
    ).then((result) => ({ ...result, session: normalizeSession(result.session) })),
  /** Isolated sessions in git worktrees (ADR 0329). No call returns a path. */
  probeWorktree: (projectPath: string) =>
    invoke<WorktreeProbeResult>(IPC.invoke.worktreeProbe, { projectPath }),
  previewWorktreeMerge: (sessionId: string) =>
    invoke<WorktreeMergePreview>(IPC.invoke.worktreePreview, { sessionId }),
  mergeWorktree: (sessionId: string, previewToken: string) =>
    invoke<WorktreeMergeOutcome>(IPC.invoke.worktreeMerge, { sessionId, previewToken }),
  getWorktreeBehind: (sessionId: string) =>
    invoke<number>(IPC.invoke.worktreeBehind, { sessionId }),
  /** Project commits each isolated session lacks, keyed by session id. */
  getWorktreeBehindAll: () => invoke<WorktreeBehindCounts>(IPC.invoke.worktreeBehindAll),
  syncWorktree: (sessionId: string) =>
    invoke<WorktreeSyncOutcome>(IPC.invoke.worktreeSync, { sessionId }),
  getWorktreePendingWork: (sessionId: string) =>
    invoke<WorktreePendingWork>(IPC.invoke.worktreePendingWork, { sessionId }),
  getWorktreeSetupLog: (sessionId: string) =>
    invoke<WorktreeSetupLog>(IPC.invoke.worktreeSetupLog, { sessionId }),
  revealWorktree: (sessionId: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.worktreeReveal, { sessionId }),
  getWorktreeSetupCommand: (projectPath: string) =>
    invoke<{ command: string | null }>(IPC.invoke.worktreeSetupCommandGet, { projectPath }),
  setWorktreeSetupCommand: (projectPath: string, command: string | null) =>
    invoke<{ ok: boolean }>(IPC.invoke.worktreeSetupCommandSet, { projectPath, command }),
  forkSession: (sessionId: string, title?: string, throughMessageId?: string) =>
    invoke<{ session: SessionDetail }>(IPC.invoke.sessionFork, {
      sessionId,
      title,
      throughMessageId,
    }).then((result) => ({ ...result, session: normalizeSessionDetail(result.session)! })),
  searchSessions: (query: string, offset = 0) =>
    invoke<SessionSearchPage>(IPC.invoke.sessionSearch, { query, offset }),
  getSearchContext: (request: SessionSearchContextRequest) =>
    invoke<SessionSearchContext>(IPC.invoke.sessionSearchContext, request),
  getSession: (id: string, options?: SessionHistoryReadOptions) =>
    invoke<{ session: SessionDetail | null; liveMessages?: UiMessage[]; liveMessagePosition?: { turnId: string; sequence: number } }>(IPC.invoke.sessionGet, {
      id,
      ...(options ?? {}),
    }).then((result) => ({
      ...result,
      session: normalizeSessionDetail(result.session),
    })),
  getSessionCollaboration: (sessionId: string) =>
    invoke<SessionCollaborationSummary>(IPC.invoke.sessionCollaboration, { sessionId }),
  deleteSession: (id: string) => invoke(IPC.invoke.sessionDelete, id),
  getSessionScratchPath: (sessionId: string) =>
    invoke<{ path: string }>(IPC.invoke.sessionGetScratchPath, { sessionId }),
  openSessionScratchPath: (sessionId: string) =>
    invoke<{ ok: boolean; path: string }>(IPC.invoke.sessionOpenScratchPath, {
      sessionId,
    }),
  openProjectFolder: (path: string) =>
    invoke<{ ok: boolean; path: string }>(IPC.invoke.projectOpenFolder, path),
  renameSession: (id: string, title: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.sessionRename, id, title),
  /** Ask the host for a first-prompt title; it refuses a renamed session. */
  deriveSessionTitle: (id: string, title: string) =>
    invoke<{ updated: boolean }>(IPC.invoke.sessionDeriveTitle, id, title),
  moveSessionProject: (sessionId: string, projectPath: string) =>
    invoke<{ session: SessionSummary }>(IPC.invoke.sessionMoveProject, {
      sessionId,
      projectPath,
    }).then((result) => ({ ...result, session: normalizeSession(result.session) })),
  configureSession: (
    id: string,
    config: Pick<SessionSummary, "mode" | "providerId" | "modelId"> &
      Partial<Pick<SessionSummary, "thinkingLevel" | "permissionMode" | "fastMode">>,
  ) =>
    invoke<{ session: SessionSummary }>(
      IPC.invoke.sessionConfigure,
      id,
      config,
    ).then((result) => ({ ...result, session: normalizeSession(result.session) })),
  getSettings: () => invoke<AppSettings>(IPC.invoke.settingsGet).then(normalizeSettings),
  getStorageInfo: () => invoke<StorageInfo>(IPC.invoke.storageGet),
  chooseStorageDirectory: () => invoke<string | null>(IPC.invoke.storageChoose),
  migrateStorage: (input: { path: string; language: string }) =>
    invoke<void>(IPC.invoke.storageMigrate, input),
  clearStorageCache: (input: { language: string }) =>
    invoke<void>(IPC.invoke.storageClearCache, input),
  removeStorageBackup: (input: { language: string }) =>
    invoke<void>(IPC.invoke.storageRemoveBackup, input),
  setSettings: (settings: AppSettings) =>
    invoke(IPC.invoke.settingsSet, validateSettingsWrite(settings)),
  backgroundTasksList: () =>
    invoke<BackgroundTasksListResult>(IPC.invoke.backgroundTasksList),
  backgroundTasksOutput: (id: string) =>
    invoke<BackgroundTaskOutput>(IPC.invoke.backgroundTasksOutput, { id }),
  backgroundTasksStop: (id: string) =>
    invoke<{ ok: boolean; found: boolean }>(IPC.invoke.backgroundTasksStop, { id }),
  onBackgroundTasksChanged: (listener: (payload: { version?: number }) => void) =>
    subscribe(IPC.event.backgroundTasksChanged, listener, (p) => (p ?? {}) as { version?: number }),
  testNetworkProxy: (settings: unknown) =>
    invoke<{ ok: boolean; error?: string }>(IPC.invoke.networkProxyTest, settings),
  /** Installed system font families (Electron main, cached briefly). */
  listSystemFonts: () => invoke<string[]>(IPC.invoke.systemFontsList),
  listCommandShells: () =>
    invoke<CommandShellCatalog>(IPC.invoke.commandShellList),
  reorderProviders: (input: ProviderReorderInput) =>
    invoke<{ ok: boolean }>(IPC.invoke.providersReorder, input),
  listProviders: () =>
    invoke<{ providers: ProviderPublic[] }>(IPC.invoke.providersList),
  createProvider: (input: ProviderCreateInput) =>
    invoke<{ provider: ProviderPublic }>(IPC.invoke.providersCreate, input),
  updateProvider: (input: ProviderUpdateInput) =>
    invoke<{ provider: ProviderPublic | null }>(
      IPC.invoke.providersUpdate,
      input,
    ),
  deleteProvider: (id: string) => invoke(IPC.invoke.providersDelete, id),
  /**
   * Set or clear one provider's API key. The only write a plugin-declared row
   * accepts from the user path, since `updateProvider` refuses it.
   */
  setProviderSecret: (input: { id: string; secretValue?: string }) =>
    invoke<{ provider: ProviderPublic | null }>(
      IPC.invoke.providersSetSecret,
      input,
    ),
  testProvider: (id: string) => invoke(IPC.invoke.providersTest, id),
  /**
   * Discover models from the provider's own endpoint. Saved providers pass
   * providerId (stored secret is reused); the setup form may pass raw config
   * before the provider exists.
   *
   * `source` reports where the list came from: `remote` is the service's own
   * answer, `catalog` means the endpoint published nothing and models.dev was
   * `source` reports where the list came from: `remote` is the service's own
   * answer, `catalog` means the endpoint published nothing and models.dev was
   * used instead, `cache` is the local table, `fallback` is just the configured
   * model id.
   *
   * The resolution fields let the form show what the probe actually did:
   * `effectiveBaseUrl` is the address that answered (which may be a completed
   * candidate rather than the typed URL), `discoveryStyle` is how it was asked,
   * and `evidence` is the reason the candidate was chosen.
   */
  listProviderModels: (input: {
    providerId?: string;
    baseUrl?: string;
    apiKey?: string;
    apiStyle?: string;
    headers?: Record<string, string>;
    source?: "cache" | "refresh";
  }) =>
    invoke<{
      models: ModelInfo[];
      source: "cache" | "remote" | "catalog" | "fallback";
      error?: string;
      effectiveBaseUrl?: string;
      discoveryStyle?: string;
      apiStyleHint?: string;
      evidence?: string;
    }>(IPC.invoke.providersListModels, input),
  /**
   * Look one hand-typed model id up in the local models.dev snapshot.
   *
   * The discovered list only describes ids a service already serves, so this is
   * the only way a custom id reaches its published limits before the provider
   * is saved. Snapshot read only: no provider network access and no host call.
   * `info` is null when the catalog does not publish the id.
   */
  lookupProviderModel: (input: {
    modelId: string;
    baseUrl?: string;
    providerId?: string;
    vendorKey?: string;
  }) =>
    invoke<{ info: ModelInfo | null }>(IPC.invoke.providersLookupModel, input),
  /** Force-refresh models.dev for the running process; release snapshots are bundled. */
  refreshModelCatalog: () =>
    invoke<{ refreshed: boolean; status: ModelCatalogStatus }>(IPC.invoke.providersRefreshModelCatalog),
  /** models.dev snapshot status for the settings footer; performs no network I/O. */
  modelCatalogStatus: () =>
    invoke<{ status: ModelCatalogStatus }>(IPC.invoke.providersModelCatalogStatus),
  /** Vendor catalog plus every locally configured account for each vendor. */
  listOauthVendors: () =>
    invoke<{ vendors: OAuthVendor[] }>(IPC.invoke.providersOauthVendors),
  /** Begin a login; progress arrives through `onOauthLogin`. */
  startOauthLogin: (vendorId: string) =>
    invoke<OAuthStartResult>(IPC.invoke.providersOauthStart, vendorId),
  /** Answer a prompt; omitting the value cancels the login. */
  respondOauthLogin: (input: OAuthRespondInput) =>
    invoke<{ ok: boolean }>(IPC.invoke.providersOauthRespond, input),
  cancelOauthLogin: (loginId: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.providersOauthCancel, loginId),
  deleteOauthAccount: (providerId: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.providersOauthDelete, providerId),
  getProject: () =>
    invoke<{ workspace: ProjectWorkspace | null }>(IPC.invoke.projectGet),
  listProjects: () =>
    invoke<{ projects: ProjectRecord[] }>(IPC.invoke.projectList),
  listProjectGroups: () =>
    invoke<{ groups: ProjectGroupRecord[] }>(IPC.invoke.projectGroupList),
  createProjectGroup: (name: string, folders: string[]) =>
    invoke<{ group: ProjectGroupRecord }>(IPC.invoke.projectGroupCreate, { name, folders }),
  renameProjectGroup: (groupId: string, name: string) =>
    invoke<{ group: ProjectGroupRecord }>(IPC.invoke.projectGroupRename, { groupId, name }),
  // `primary` names the folder that becomes the group's primary root; the host
  // keeps the stored one when it is omitted.
  updateProjectGroup: (
    groupId: string,
    name: string,
    folders: string[],
    primary?: string,
  ) =>
    invoke<{ group: ProjectGroupRecord }>(IPC.invoke.projectGroupUpdate, {
      groupId,
      name,
      folders,
      ...(primary ? { primary } : {}),
    }),
  getProjectGroupMemory: (groupId: string) =>
    invoke<{ memory: ProjectMemory }>(IPC.invoke.projectGroupMemoryGet, { groupId }),
  saveProjectGroupMemory: (groupId: string, entries: ProjectMemory["entries"]) =>
    invoke<{ memory: ProjectMemory }>(IPC.invoke.projectGroupMemorySave, { groupId, entries }),
  getProjectGroupInstructions: (groupId: string) =>
    invoke<{ content: string }>(IPC.invoke.projectGroupInstructionsGet, { groupId }),
  saveProjectGroupInstructions: (groupId: string, content: string) =>
    invoke<{ content: string }>(IPC.invoke.projectGroupInstructionsSave, { groupId, content }),
  openProject: () =>
    invoke<{ workspace: ProjectWorkspace | null; canceled?: boolean }>(
      IPC.invoke.projectOpen,
    ),
  pickProjectFolders: () =>
    invoke<{ folders: string[]; canceled?: boolean }>(IPC.invoke.projectPickFolders),
  getProjectMemory: (projectPath: string) =>
    invoke<{ memory: ProjectMemory }>(IPC.invoke.projectMemoryGet, { projectPath }),
  saveProjectMemory: (projectPath: string, entries: ProjectMemoryEntry[]) =>
    invoke<{ memory: ProjectMemory }>(IPC.invoke.projectMemorySave, {
      projectPath,
      entries,
    }),
  cloneProject: (url: string) =>
    invoke<{ workspace: ProjectWorkspace | null; canceled?: boolean }>(
      IPC.invoke.projectClone,
      { url },
    ),
  cloneProjectInto: (url: string, parentPath: string) =>
    invoke<{ path: string; name: string }>(IPC.invoke.projectCloneCheckout, {
      url,
      parentPath,
    }),
  pickFiles: () =>
    invoke<{ token: string | null; canceled?: boolean }>(IPC.invoke.composerPickFiles),
  getDroppedFilePath: (file: File) =>
    window.loom?.getDroppedFilePath?.(file) ?? null,
  pickPhotos: () =>
    invoke<{ token: string | null; canceled?: boolean }>(IPC.invoke.composerPickPhotos),
  importFiles: (sessionId: string, token: string) =>
    invoke<{ files: ComposerPastedFile[] }>(IPC.invoke.composerImportFiles, {
      sessionId,
      token,
    }),
  pasteFiles: (sessionId: string, files: ComposerPasteFile[]) =>
    invoke<{ files: ComposerPastedFile[] }>(IPC.invoke.composerPasteFiles, {
      sessionId,
      files,
    }),
  recordClipboardPaste: (text: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.clipboardRecordPaste, { text }),
  clearProject: () => invoke(IPC.invoke.projectClear),
  removeProject: (path: string) =>
    invoke<{ removed: boolean; sessionsRemoved: number }>(
      IPC.invoke.projectRemove,
      { path },
    ),
  setProject: (path: string) =>
    invoke<{ workspace: ProjectWorkspace | null }>(IPC.invoke.projectSet, path),
  listScheduled: () =>
    invoke<{ tasks: ScheduledTask[] }>(IPC.invoke.scheduledList),
  createScheduled: (input: {
    title?: string;
    prompt: string;
    cadence?: ScheduledTask["cadence"];
    enabled?: boolean;
    schedule?: ScheduledTask["schedule"];
    workspacePath?: string;
    permissionMode?: ScheduledTask["permissionMode"];
    thinkingLevel?: ScheduledTask["thinkingLevel"] | null;
    providerId?: string | null;
    modelId?: string | null;
  }) => invoke<{ task: ScheduledTask }>(IPC.invoke.scheduledCreate, input),
  updateScheduled: (
    input: Omit<Partial<ScheduledTask>, "providerId" | "modelId" | "thinkingLevel"> & {
      id: string;
      thinkingLevel?: ScheduledTask["thinkingLevel"] | null;
      providerId?: string | null;
      modelId?: string | null;
    },
  ) =>
    invoke<{ task: ScheduledTask }>(IPC.invoke.scheduledUpdate, input),
  deleteScheduled: (id: string) => invoke(IPC.invoke.scheduledDelete, id),
  executeScheduled: (id: string) => invoke<{ sessionId: string }>(IPC.invoke.scheduledExecute, id),
  listScheduledRuns: (options: {
    taskId?: string;
    limit?: number;
    /** One newest run per task, for the task column's own outcomes. */
    latestPerTask?: boolean;
  } = {}) => invoke<{ runs: ScheduledTaskRun[] }>(IPC.invoke.scheduledListRuns, options),
  runScheduled: (id: string) =>
    invoke<{ sessionId: string; prompt: string; task: ScheduledTask }>(
      IPC.invoke.scheduledRun,
      id,
    ),
  replaceSessionMessages: (sessionId: string, messages: UiMessage[]) =>
    invoke(IPC.invoke.sessionReplaceMessages, { sessionId, messages }),
  deleteSessionMessage: (input: { sessionId: string; messageId: string }) =>
    invoke<{ ok: true; deleted: boolean; deletedCount: number }>(IPC.invoke.sessionDeleteMessage, input),
  retractPendingSessionPrompt: (input: {
    sessionId: string;
    userMessageId: string;
    turnId?: string;
  }) =>
    invoke<{ ok: true; retracted: boolean; removedCount: number; reason?: string }>(
      IPC.invoke.sessionRetractPendingPrompt, input,
    ),
  saveSessionRevision: (input: {
    sessionId: string;
    rootUserId: string;
    messages: UiMessage[];
    makeActive?: boolean;
  }) =>
    invoke<{ revision: MessageRevisionSummary }>(IPC.invoke.sessionSaveRevision, input),
  listSessionRevisions: (sessionId: string, rootUserId: string) =>
    invoke<{ revisions: MessageRevisionSummary[] }>(IPC.invoke.sessionListRevisions, {
      sessionId,
      rootUserId,
    }),
  activateSessionRevision: (input: {
    sessionId: string;
    rootUserId: string;
    revisionIndex: number;
    prefix?: UiMessage[];
    requireCanonicalPrefix?: boolean;
  }) =>
    invoke<{ messages: UiMessage[] }>(IPC.invoke.sessionActivateRevision, input),
  steer: (req: AgentSteerRequest) =>
    invoke<AgentPromptResponse>(IPC.invoke.agentSteer, req),
  prompt: (req: AgentPromptRequest) =>
    invoke<AgentPromptResponse>(IPC.invoke.agentPrompt, req),
  compact: (req: AgentCompactRequest) =>
    invoke<AgentCompactResponse>(IPC.invoke.agentCompact, req),
  abort: (sessionId: string) =>
    invoke(IPC.invoke.agentAbort, { sessionId }),
  stopSubagents: (req: AgentStopSubagentsRequest) =>
    invoke<AgentStopSubagentsResponse>(IPC.invoke.agentStopSubagents, req),
  stop: (sessionId: string, turnId?: string) =>
    invoke<AgentStopResponse>(IPC.invoke.agentStop, { sessionId, ...(turnId ? { turnId } : {}) }),
  queuePrompt: (req: AgentQueuePushRequest) =>
    invoke<QueuedTurnSummary>(IPC.invoke.agentQueuePush, req),
  listQueuedPrompts: (sessionId: string) =>
    invoke<{ entries: QueuedTurnSummary[] }>(IPC.invoke.agentQueueList, { sessionId }),
  removeQueuedPrompt: (turnId: string) =>
    invoke(IPC.invoke.agentQueueRemove, { turnId }),
  prioritizeQueuedPrompt: (turnId: string) =>
    invoke(IPC.invoke.agentQueuePrioritize, { turnId }),
  reorderQueuedPrompt: (turnId: string, direction: "up" | "down") =>
    invoke<{ moved: boolean }>(IPC.invoke.agentQueueReorder, { turnId, direction }),
  getStatus: (sessionId: string) =>
    invoke<{ status: AgentStatus }>(IPC.invoke.agentGetStatus, sessionId),
  getAgentInstructions: (projectPath?: string) =>
    invoke<{ global: AgentInstructionFile; project?: AgentInstructionFile }>(
      IPC.invoke.agentInstructionsGet,
      projectPath === undefined ? {} : { projectPath },
    ),
  saveAgentInstructions: (
    scope: AgentInstructionFile["scope"],
    content: string,
    projectPath?: string,
  ) =>
    invoke<{ file: AgentInstructionFile }>(IPC.invoke.agentInstructionsSave, {
      scope,
      content,
      ...(projectPath === undefined ? {} : { projectPath }),
    }),
  resolvePermission: (resolution: ToolPermissionResolution) =>
    invoke(IPC.invoke.toolResolvePermission, resolution),
  resolveAskTool: (resolution: AskToolResolution) =>
    invoke(IPC.invoke.askToolResolve, resolution),
  pendingInteractive: (sessionId: string) =>
    invoke<PendingInteractiveRequests>(IPC.invoke.pendingInteractive, { sessionId }),
  pendingPlans: (sessionId?: string) =>
    invoke<PlansPendingResult>(
      IPC.invoke.plansPending,
      sessionId ? { sessionId } : {},
    ).then(normalizePendingPlans),
  resolvePlan: (resolution: PlanResolveRequest) =>
    invoke<PlanResolutionResult>(IPC.invoke.plansResolve, resolution),
  listPlugins: () =>
    invoke<{ plugins: PluginSummary[] }>(IPC.invoke.pluginList),
  /** One renderer slot component asking its own plugin for one JSON answer. */
  pluginRendererCall: (pluginId: string, method: string, args?: unknown) =>
    invoke(IPC.invoke.pluginRendererCall, pluginId, method, args),
  /**
   * Picking a folder only reports what it declares; the load happens in
   * `confirmLoadDevPlugin` once the user has seen that.
   */
  loadDevPlugin: () =>
    invoke<{ canceled?: boolean; review?: PluginPermissionReview }>(
      IPC.invoke.pluginLoadDev,
    ),
  confirmLoadDevPlugin: (input: { path: string; grantedPermissions: string[] }) =>
    invoke(IPC.invoke.pluginLoadDevConfirm, input),
  /**
   * A manifest that asks for more than the current approval comes back as a
   * `review` instead of a reload, so the page asks before anything is granted.
   */
  reloadPlugin: (id: string) =>
    invoke<{ review?: PluginPermissionReview }>(IPC.invoke.pluginReload, id),
  confirmReloadPlugin: (input: { id: string; grantedPermissions: string[] }) =>
    invoke(IPC.invoke.pluginReloadConfirm, input),
  createPluginFromTemplate: (template: string) =>
    invoke<{
      canceled?: boolean;
      id?: string;
      name?: string;
      dir?: string;
      files?: string[];
      review?: PluginPermissionReview;
    }>(IPC.invoke.pluginCreateFromTemplate, { template }),
  installPluginFromPath: () => invoke(IPC.invoke.pluginInstallFromPath),
  installPluginFromPackage: () => invoke(IPC.invoke.pluginInstallFromPackage),
  enablePlugin: (id: string) => invoke(IPC.invoke.pluginEnable, id),
  disablePlugin: (id: string) => invoke(IPC.invoke.pluginDisable, id),
  uninstallPlugin: (id: string) => invoke(IPC.invoke.pluginUninstall, id),
  setPluginAutoUpdate: (id: string, enabled: boolean) =>
    invoke(IPC.invoke.pluginSetAutoUpdate, { id, enabled }),
  getPluginSettings: (id: string) =>
    invoke<{ settings: PluginSettingDefinition[] }>(IPC.invoke.pluginSettingsGet, id),
  runPluginComposerTransform: (input: {
    pluginId: string;
    id: string;
    text: string;
    modelKey?: string;
  }) => invoke<string>(IPC.invoke.pluginComposerTransform, input),
  setPluginSettings: (id: string, settings: Record<string, unknown>) =>
    invoke<{ settings: PluginSettingDefinition[] }>(IPC.invoke.pluginSettingsSet, {
      id,
      settings,
    }),
  /**
   * Where a plugin's contributions apply. Separate from enable/disable so
   * narrowing a plugin to two projects and then switching it off keeps the list.
   */
  setPluginScope: (id: string, scope: ActivationScope) =>
    invoke<{ plugin?: PluginSummary }>(IPC.invoke.pluginSetScope, { id, scope }),

  // --- MCP servers the user owns -------------------------------------------
  listMcpServers: (query?: AgentCapabilityQuery) =>
    invoke<{ servers: McpServerRecord[]; statuses: McpServerStatus[] }>(
      IPC.invoke.mcpList,
      query,
    ),
  /** Create or replace a server; the id decides which level-local file. */
  upsertMcpServer: (server: McpServerInput) =>
    invoke<{ server: McpServerRecord }>(IPC.invoke.mcpUpsert, server),
  removeMcpServer: (
    id: string,
    query?: Partial<AgentCapabilityQuery>,
  ) => invoke(IPC.invoke.mcpRemove, { id, ...query }),
  setMcpServerEnabled: (
    id: string,
    enabled: boolean,
    query?: Partial<AgentCapabilityQuery>,
  ) => invoke(IPC.invoke.mcpSetEnabled, { id, enabled, ...query }),
  setMcpServerScope: (id: string, scope: ActivationScope) =>
    invoke(IPC.invoke.mcpSetScope, { id, scope }),
  /**
   * Move one server to the other level. The document is moved, not copied, and
   * the response carries the id it ended up under: a destination that already
   * holds the same id or name renames the arriving server.
   */
  transferMcpServer: (move: AgentCapabilityMove) =>
    invoke<{ server: McpServerRecord }>(IPC.invoke.mcpTransfer, move),
  /** Force one handshake and report what happened, for the editor's test button. */
  testMcpServer: (id: string, query?: Partial<AgentCapabilityQuery>) =>
    invoke<{ status: McpServerStatus }>(IPC.invoke.mcpTest, { id, ...query }),
  /** Launch browser-based OAuth 2.1 authorization flow for an HTTP MCP server. */
  startMcpOAuth: (id: string, query?: Partial<AgentCapabilityQuery>) =>
    invoke<{ ok: boolean; loginId: string }>(IPC.invoke.mcpOauthStart, { id, ...query }),
  cancelMcpOAuth: (payload: { loginId?: string; id?: string }) =>
    invoke<{ ok: boolean }>(IPC.invoke.mcpOauthCancel, payload),
  /** Accept a pasted `mcpServers` block; bad entries are reported, not fatal. */
  importMcpServers: (text: string) =>
    invoke<{
      imported: McpServerRecord[];
      failed: Array<{ id: string; reason: string }>;
    }>(IPC.invoke.mcpImport, { text }),
  /** Query the configured market sources; `failedSources` names dead ones. */
  searchMcpMarketRegistry: (query: string, sources: MarketSource[], options?: { more?: boolean }) =>
    invoke<{ entries: McpCatalogEntry[]; failedSources?: string[]; exhausted?: boolean }>(
      IPC.invoke.mcpMarketSearch,
      { query, sources, ...options },
    ),

  // --- Skill market ----------------------------------------------------------
  searchSkillMarket: (query: string, sources: { id: string; name: string; url: string }[]) =>
    invoke<{
      entries: SkillCatalogEntry[];
      failedSources?: string[];
      /**
       * Why each named source failed, so the market can explain a policy/DNS
       * refusal instead of reporting every source as merely unreachable.
       */
      failureKinds?: Record<string, "policy" | "fake-ip" | "unresolved" | "network">;
      /**
       * The host, the address it resolved to, and the guard's own reason behind
       * each failed source. Without them the panel can say a source was refused
       * but not *what* was refused — and `198.18.0.1` is what tells a user their
       * proxy is in fake-IP mode. `route` adds which route the guard judged that
       * address on, so a fake-IP refusal on a direct route reads apart from one
       * on a proxied route (issue #419, ADR 0272).
       */
      failureDetails?: Record<
        string,
        { host?: string; address?: string; reason?: string; addressKind?: string; route?: string }
      >;
    }>(IPC.invoke.skillMarketSearch, { query, sources }),
  /** Fetch one catalog document (frontmatter split off) for preview/install. */
  fetchSkillMarketDocument: (entry: SkillCatalogEntry) =>
    invoke<{ name?: string; description?: string; body: string; resources?: Array<{ path: string; body: string }> }>(
      IPC.invoke.skillMarketFetch,
      { entry },
    ),

  // --- Skills the user owns -------------------------------------------------
  listBuiltinSkills: () =>
    invoke<{ builtins: BuiltinSkillRecord[] }>(IPC.invoke.skillBuiltinList),
  setBuiltinSkillEnabled: (id: string, enabled: boolean) =>
    invoke<{ id: string; enabled: boolean }>(IPC.invoke.skillBuiltinSetEnabled, { id, enabled }),
  listUserSkills: (query?: AgentCapabilityQuery) =>
    invoke<{ skills: UserSkillRecord[] }>(IPC.invoke.skillList, query),
  createUserSkill: (skill: UserSkillInput) =>
    invoke<{ skill: UserSkillRecord }>(IPC.invoke.skillCreate, skill),
  /**
   * Opens a native picker for one file or multiple skill folders.
   * Folder results report successful and failed imports independently.
   */
  importUserSkill: (
    query?: AgentCapabilityQuery & {
      sourceKind?: "file" | "dir";
      mode?: "copy" | "link";
    },
  ) => invoke<{
    canceled?: boolean;
    skill?: UserSkillRecord;
    imported?: UserSkillRecord[];
    failed?: Array<{ path: string; error: string }>;
  }>(IPC.invoke.skillImport, query),
  updateUserSkill: (id: string, skill: Omit<UserSkillInput, "id">) =>
    invoke<{ skill: UserSkillRecord }>(IPC.invoke.skillUpdate, { id, ...skill }),
  /** The record plus the document body, for the editor. */
  readUserSkill: (id: string, query?: Partial<AgentCapabilityQuery>) =>
    invoke<{ skill: UserSkillRecord | null; body?: string }>(IPC.invoke.skillRead, {
      id,
      ...query,
    }),
  removeUserSkill: (id: string, query?: Partial<AgentCapabilityQuery>) =>
    invoke(IPC.invoke.skillRemove, { id, ...query }),
  setUserSkillEnabled: (
    id: string,
    enabled: boolean,
    query?: Partial<AgentCapabilityQuery>,
  ) => invoke(IPC.invoke.skillSetEnabled, { id, enabled, ...query }),
  setUserSkillScope: (id: string, scope: ActivationScope) =>
    invoke(IPC.invoke.skillSetScope, { id, scope }),
  /**
   * Move one skill to the other level. The document is moved, not copied, and
   * the response carries the id it ended up under: a destination that already
   * holds the same id or display name renames the arriving skill.
   */
  transferUserSkill: (move: AgentCapabilityMove) =>
    invoke<{ skill: UserSkillRecord }>(IPC.invoke.skillTransfer, move),
  /**
   * Level and project must travel with the id: a project skill has no global
   * counterpart to fall back to, so resolving by id alone would miss it.
   */
  revealUserSkill: (id: string, query?: Partial<AgentCapabilityQuery>) =>
    invoke(IPC.invoke.skillReveal, { id, ...query }),

  // --- Subagents the user owns ----------------------------------------------
  listUserSubagents: (query?: Pick<AgentCapabilityQuery, "level">) =>
    invoke<{ subagents: UserSubagentRecord[] }>(IPC.invoke.subagentList, query),
  /**
   * What `Task` would offer right now, merged across the shipped builtins and
   * the registry. `builtins` keeps a switched-off default in the list, flagged
   * `enabled: false`, so Settings can still show that row and its switch.
   */
  subagentCatalog: () =>
    invoke<{
      subagents: SubagentDefinition[];
      builtins: Array<SubagentDefinition & { enabled: boolean }>;
      diagnostics: string[];
      projectPath: string | null;
    }>(IPC.invoke.subagentCatalog),
  createUserSubagent: (subagent: UserSubagentInput) =>
    invoke<{ subagent: UserSubagentRecord }>(IPC.invoke.subagentCreate, subagent),
  updateUserSubagent: (id: string, subagent: Omit<UserSubagentInput, "id">) =>
    invoke<{ subagent: UserSubagentRecord }>(IPC.invoke.subagentUpdate, {
      id,
      ...subagent,
    }),
  /** The record plus the document body, for the editor. */
  readUserSubagent: (id: string) =>
    invoke<{ subagent: UserSubagentRecord | null; body?: string }>(
      IPC.invoke.subagentRead,
      id,
    ),
  removeUserSubagent: (id: string) => invoke(IPC.invoke.subagentRemove, id),
  setUserSubagentEnabled: (id: string, enabled: boolean) =>
    invoke(IPC.invoke.subagentSetEnabled, { id, enabled }),
  /**
   * Turn one shipped default off, or back on. The id is the `Task` handle
   * (`explorer`), never a document id: a builtin has no file to switch.
   */
  setBuiltinSubagentEnabled: (id: string, enabled: boolean) =>
    invoke<{ id: string; enabled: boolean }>(IPC.invoke.subagentSetBuiltinEnabled, {
      id,
      enabled,
    }),
  setUserSubagentScope: (id: string, scope: ActivationScope) =>
    invoke(IPC.invoke.subagentSetScope, { id, scope }),
  /** Registry entries reveal by id; project documents pass their own path. */
  revealSubagent: (target: { id?: string; path?: string }) =>
    invoke(IPC.invoke.subagentReveal, target),
  openPluginPanel: (id: string) => invoke(IPC.invoke.pluginOpenPanel, id),
  invokeMigrationPlugin: <T = unknown>(
    channel: string,
    payload?: Record<string, unknown>,
  ) => invoke<T>(IPC.invoke.pluginMigrationInvoke, { channel, payload }),
  togglePluginLauncher: () => invoke(IPC.invoke.pluginLauncherToggle),
  dismissPluginLauncher: () => invoke(IPC.invoke.pluginLauncherDismiss),
  listPluginThemes: () => invoke<PluginTheme[]>(IPC.invoke.pluginThemes),
  listPluginProviderCatalog: () =>
    invoke<PluginProviderCatalogMeta[]>(IPC.invoke.pluginProviderCatalog),
  listPluginScenicThemesDestinations: () => invoke<PluginScenicThemesDestinationMeta[]>(IPC.invoke.pluginScenicThemesDestinations),
  setPluginScenicThemeBlur: (pluginId: string, themeId: string, blur: number) => invoke(IPC.invoke.pluginScenicThemesSetBlur, { pluginId, themeId, blur }),
  listPluginServices: () => invoke<PluginServiceStatus[]>(IPC.invoke.pluginServices),
  /**
   * Work panel views, already filtered by permission, activation scope, and
   * entry existence, with titles resolved for the active locale (ADR 0104).
   */
  listPluginViews: () => invoke<PluginViewMeta[]>(IPC.invoke.pluginViews),
  /** Create or reuse the view's web contents. Does not show it. */
  pluginViewOpen: (
    pluginId: string,
    viewId: string,
    extra?: { sessionId?: string; location?: string; tabId?: string },
  ) => invoke(IPC.invoke.pluginViewOpen, { pluginId, viewId, ...extra }),
  pluginViewClose: (pluginId: string, viewId: string, extra?: { sessionId: string; tabId?: string }) =>
    invoke(IPC.invoke.pluginViewClose, { pluginId, viewId, ...extra }),
  pluginViewSetBounds: (bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  }) => invoke(IPC.invoke.pluginViewSetBounds, bounds),
  pluginViewSetVisible: (
    pluginId: string,
    viewId: string,
    visible: boolean,
    sessionId?: string,
  ) =>
    invoke(IPC.invoke.pluginViewSetVisible, {
      pluginId,
      viewId,
      visible,
      sessionId,
    }),
  marketRefresh: (force = true) =>
    invoke<{
      providerId: string;
      name?: string;
      homepage?: string;
      updatedAt?: string;
      pluginCount: number;
      sourceUrl: string;
    }>(IPC.invoke.marketRefresh, { force }),
  marketSearch: (query = "", category = "") =>
    invoke<{
      plugins: MarketPluginSummary[];
      providerId: string;
      sourceUrl: string;
    }>(IPC.invoke.marketSearch, { query, category }),
  marketGetDetail: (id: string) =>
    invoke<{ plugin: MarketPluginDetail }>(IPC.invoke.marketGetDetail, id),
  marketInstall: (input: {
    id: string;
    version?: string;
    enable?: boolean;
    autoUpdate?: boolean;
    grantedPermissions?: string[];
  }) =>
    invoke<{ result: PluginInstallResult }>(IPC.invoke.marketInstall, input),
  marketCheckUpdates: (refreshRemote = true) =>
    invoke<{ updates: unknown[]; plugins: PluginSummary[] }>(
      IPC.invoke.marketCheckUpdates,
      { refreshRemote },
    ),
  marketApplyUpdates: (onlyAuto = true) =>
    invoke<{ results: PluginInstallResult[]; plugins: PluginSummary[] }>(
      IPC.invoke.marketApplyUpdates,
      { onlyAuto },
    ),
  /** Ask the running install to stop. Only a download can be interrupted. */
  marketCancelInstall: (id: string) =>
    invoke<{ cancelled: boolean; id: string }>(IPC.invoke.marketCancelInstall, { id }),
  /**
   * Public rating summaries for plugin ids, keyed by id. Anonymous read
   * through the host; an unreachable or older center rejects instead of
   * answering fabricated zeros, so callers show an unavailable state.
   */
  marketReviewSummaries: (pluginIds: string[]) =>
    invoke<{ summaries: Record<string, PluginReviewSummary> }>(
      IPC.invoke.marketReviewSummaries,
      { pluginIds },
    ).then((result) => result.summaries),
  /** One page of public reviews, its summary, and the trusted review URL. */
  marketReviews: (query: PluginReviewQuery) =>
    invoke<PluginReviewPage>(IPC.invoke.marketReviews, query),
  /**
   * The center's selected review line for plugin ids, keyed by id. Anonymous
   * read through the host, stable for a UTC day. An older center rejects; the
   * card then simply has no review line.
   */
  marketReviewTickers: (pluginIds: string[]) =>
    invoke<{ tickers: Record<string, PluginReviewTicker> }>(
      IPC.invoke.marketReviewTickers,
      { pluginIds },
    ).then((result) => result.tickers),
  /** Import a pi CLI extension file or directory as a development plugin (spec 16 §3). */
  importPiExtension: () =>
    invoke<
      | { canceled: true }
      | {
          canceled: false;
          id: string;
          path: string;
          entries: string[];
          dependencies:
            | { state: "skipped"; reason: "no-package-json" | "no-dependencies" }
            | { state: "installed" }
            | { state: "failed"; error: string; reason?: "npm-unavailable" };
        }
    >(IPC.invoke.pluginImportExtension),
  runExtensionCommand: (input: { sessionId: string; name: string; args: string }) =>
    invoke<{ ok: boolean }>(IPC.invoke.extensionsCommandRun, input),
  respondExtensionPrompt: (response: TrustedExtensionUiPromptResponse) =>
    invoke<{ ok: boolean }>(IPC.invoke.extensionsUiRespond, response),
  searchCommands: (query: string) =>
    invoke<{ commands: CommandItem[] }>(
      IPC.invoke.commandPaletteSearch,
      query,
    ),
  executeCommand: (commandId: string) =>
    invoke(IPC.invoke.commandPaletteExecute, commandId),
  openLogs: () => invoke(IPC.invoke.logOpenFolder),
  getStartupTiming: () => invoke<unknown>(IPC.invoke.startupTimingGet),
  /**
   * Quit the application. Used by the surfaces that own the window before the
   * shell has data; the main process runs the same ordered shutdown as the Quit
   * menu item, so the answer may never arrive — callers must not depend on it.
   */
  quitApp: () => invoke<{ ok: boolean }>(IPC.invoke.appQuit),
  /** Toggles the devtools console; rejects unless developer mode is on. */
  toggleDevTools: (open?: boolean) =>
    invoke<{ open: boolean }>(IPC.invoke.devtoolsToggle, { open }),
  workspaceDiff: (sessionId?: string) => invoke<WorkspaceDiff>(IPC.invoke.workspaceDiff, { ...(sessionId ? { sessionId } : {}) }),
  workspaceReviewRollback: (input: {
    sessionId: string;
    snapshotId: string;
  }) => invoke<ReviewRollbackResult>(IPC.invoke.workspaceReviewRollback, input),
  browserNavigate: (url: string, sessionId?: string) =>
    invoke<BrowserState>(IPC.invoke.browserNavigate, { url, sessionId }),
  browserAction: (action: BrowserAction) =>
    invoke(IPC.invoke.browserAction, { action }),
  browserSetBounds: (bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  }) => invoke(IPC.invoke.browserSetBounds, bounds),
  browserSetVisible: (visible: boolean) =>
    invoke(IPC.invoke.browserSetVisible, { visible }),
  browserOpenExternal: (url?: string) =>
    invoke(IPC.invoke.browserOpenExternal, url ? { url } : {}),
  browserGetState: () =>
    invoke<BrowserState | null>(IPC.invoke.browserGetState),
  browserGetPages: (sessionId: string) =>
    invoke<BrowserState[]>(IPC.invoke.browserGetPages, { sessionId }),
  fsList: (path?: string, sessionId?: string) =>
    invoke<{ entries: FsEntry[] }>(IPC.invoke.fsList, { path: path ?? "", ...(sessionId ? { sessionId } : {}) }),
  fsRead: (path: string, mimeType?: string, sessionId?: string) =>
    invoke<FsReadResult>(IPC.invoke.fsRead, {
      path,
      ...(mimeType ? { mimeType } : {}),
      ...(sessionId ? { sessionId } : {}),
    }),
  fsReadImageDataUrl: (ref: string, mimeType?: string, sessionId?: string) =>
    invoke<FsImageDataUrlResult>(IPC.invoke.fsReadImageDataUrl, {
      ref,
      ...(mimeType ? { mimeType } : {}),
      ...(sessionId ? { sessionId } : {}),
    }),
  fsReveal: (path: string, sessionId?: string) => invoke(IPC.invoke.fsReveal, { path, ...(sessionId ? { sessionId } : {}) }),
  fsOpen: (path: string, mimeType?: string, sessionId?: string) =>
    invoke(IPC.invoke.fsOpen, { path, mimeType, ...(sessionId ? { sessionId } : {}) }),
  fsIndex: (sessionId?: string) => invoke<FsIndexResult>(IPC.invoke.fsIndex, { ...(sessionId ? { sessionId } : {}) }),
  fsSearch: (sessionId: string | undefined, query: string) =>
    invoke<FsIndexResult>(IPC.invoke.fsSearch, { ...(sessionId ? { sessionId } : {}), query }),
  /**
   * Complete a file reference from chat text to a real file (D320 follow-up).
   * The main process owns the root order — project, session scratch,
   * attachments — because only it can see the scratch store.
   */
  fsResolveRef: (ref: string, sessionId?: string) =>
    invoke<FsChatRefResolveResult>(IPC.invoke.fsResolveRef, {
      ref,
      ...(sessionId ? { sessionId } : {}),
    }),
  composerCommands: () =>
    invoke<{ commands: ComposerCommand[] }>(IPC.invoke.composerCommands),
  setWorkPanelReservation: (width: number) =>
    invoke<{ requested: number; reserved: number }>(
      IPC.invoke.windowSetWorkPanelReservation,
      { width },
    ),
  setWorkPanelChatWidth: (width: number) =>
    invoke<{ requested: number; applied: number }>(
      IPC.invoke.windowSetWorkPanelChatWidth,
      { width },
    ),
  setWindowBackgroundColor: (theme: "light" | "dark", color?: string, cornerRadius?: number) =>
    invoke<{ applied: boolean; theme: "light" | "dark"; color?: string; cornerRadius?: number | null }>(
      IPC.invoke.windowSetBackgroundColor,
      { theme, color, cornerRadius },
    ),
  windowControl: (action: WindowControlAction) =>
    invoke<{ maximized: boolean; macosWindowTranslucency: boolean }>(
      IPC.invoke.windowControl,
      { action },
    ),
  getCloseBehavior: () =>
    invoke<{ behavior: CloseBehavior; supported: boolean }>(
      IPC.invoke.closeBehaviorGet,
    ),
  setCloseBehavior: (behavior: CloseBehavior) =>
    invoke<{ behavior: CloseBehavior }>(IPC.invoke.closeBehaviorSet, {
      behavior,
    }),
  markLifecycleDialogRendererReady: () =>
    invoke<{ ready: boolean }>(IPC.invoke.lifecycleDialogReady),
  respondLifecycleDialog: (requestId: string, choice: LifecycleDialogChoice) =>
    invoke<{ accepted: boolean }>(IPC.invoke.lifecycleDialogRespond, { requestId, choice }),
  onLifecycleDialogRequest: (listener: (request: LifecycleDialogRequest) => void) =>
    subscribe(IPC.event.lifecycleDialogRequest, listener, (payload) => {
      if (!payload || typeof payload !== "object") return undefined;
      const value = payload as Record<string, unknown>;
      if (
        typeof value.requestId !== "string" ||
        !value.requestId ||
        (value.kind !== "quit-confirmation" && value.kind !== "close-behavior")
      ) return undefined;
      return { requestId: value.requestId, kind: value.kind as LifecycleDialogKind };
    }),
  onLifecycleDialogDismiss: (listener: (requestId: string) => void) =>
    subscribe(IPC.event.lifecycleDialogDismiss, listener, (payload) => {
      if (!payload || typeof payload !== "object") return undefined;
      const requestId = (payload as Record<string, unknown>).requestId;
      return typeof requestId === "string" && requestId ? requestId : undefined;
    }),
  getTokenUsageHistory: (query?: { startDate?: number; endDate?: number; bucket?: "day" | "week" | "month" }) =>
    invoke<import("@loom/shared").TokenUsageHistoryResult>(IPC.invoke.statsGetTokenUsageHistory, query),
  menuRendererReady: () => invoke<{ ready: boolean }>(IPC.invoke.menuRendererReady),
  setTraySessionPreferences: (preferences: TraySessionPreferences) =>
    invoke<{ ok: boolean }>(IPC.invoke.traySetSessionPreferences, preferences),
  onTraySessionActivated: (listener: (sessionId: string | null) => void) =>
    subscribe(IPC.event.traySessionActivated, listener, (payload) => {
      const sessionId = (payload as { sessionId?: unknown })?.sessionId;
      return sessionId === null || (typeof sessionId === "string" && sessionId) ? sessionId : undefined;
    }),
  nativeMenuAction: (action: NativeMenuAction) =>
    invoke<{ maximized: boolean; fullScreen: boolean }>(IPC.invoke.nativeMenuAction, { action }),
  openWorkPanelTabMenu: (request: WorkPanelTabMenuRequest) =>
    invoke<WorkPanelTabMenuAction | null>(IPC.invoke.workPanelTabMenu, request),
  onWindowMaximized: (listener: (event: { maximized: boolean }) => void) =>
    subscribe(IPC.event.windowMaximized, listener),
  onWindowFullScreen: (listener: (event: { fullScreen: boolean }) => void) =>
    subscribe(IPC.event.windowFullScreen, listener),
  onWorkPanelResize: (listener: (event: { phase: "preview" | "commit"; panelWidth: number }) => void) =>
    subscribe(IPC.event.windowWorkPanelResize, listener),
  onMenuCommand: (listener: (command: AppMenuCommand) => void) =>
    subscribe(IPC.event.menuCommand, listener, (p) => (p as { command: AppMenuCommand }).command),
  onBrowserState: (listener: (state: BrowserState) => void) =>
    subscribe(IPC.event.browserState, listener),
  onBrowserElementPicked: (listener: (event: { sessionId: string; text: string }) => void) =>
    subscribe(IPC.event.browserElementPicked, listener, (payload) => {
      const event = payload as { sessionId?: unknown; text?: unknown };
      return typeof event?.sessionId === "string" && typeof event?.text === "string" && event.text.trim()
        ? { sessionId: event.sessionId, text: event.text }
        : undefined;
    }),
  onBrowserPreview: (
    listener: (event: { sessionId: string; path?: string; url?: string; tabId?: string; revealOnly?: boolean }) => void,
  ) => subscribe(IPC.event.browserPreview, listener),
  /**
   * A plugin asked to show one of its own views in a session's work panel
   * (`pi.ui.revealView`). The shell owns tabs, so it opens the tab for the
   * session the main process already validated as the active one.
   */
  onPluginViewReveal: (
    listener: (event: { pluginId: string; viewId: string; sessionId: string; location?: string }) => void,
  ) =>
    subscribe(IPC.event.pluginViewReveal, listener, (payload) => {
      const event = payload as { pluginId?: unknown; viewId?: unknown; sessionId?: unknown; location?: unknown };
      if (typeof event?.pluginId !== "string" || typeof event?.viewId !== "string" || typeof event?.sessionId !== "string") {
        return undefined;
      }
      return {
        pluginId: event.pluginId,
        viewId: event.viewId,
        sessionId: event.sessionId,
        ...(typeof event.location === "string" && event.location ? { location: event.location } : {}),
      };
    }),
  /**
   * A plugin offered one line for the composer, or the main process ordered
   * whatever is on screen dropped (`pi.composer.suggest`, ADR 0333).
   */
  onPluginComposerSuggestion: (
    listener: (
      event:
        | { kind: "offer"; requestId: string; pluginId: string; sessionId: string; turnId?: string; text: string; expiresAt: number }
        | { kind: "clear"; pluginId?: string; sessionId?: string },
    ) => void,
  ) =>
    subscribe(IPC.event.pluginComposerSuggestion, listener, (payload) => {
      const event = payload as Record<string, unknown>;
      if (event?.kind === "clear") {
        return {
          kind: "clear" as const,
          ...(typeof event.pluginId === "string" && event.pluginId ? { pluginId: event.pluginId } : {}),
          ...(typeof event.sessionId === "string" && event.sessionId ? { sessionId: event.sessionId } : {}),
        };
      }
      if (
        event?.kind !== "offer" ||
        typeof event.requestId !== "string" ||
        typeof event.pluginId !== "string" ||
        typeof event.sessionId !== "string" ||
        typeof event.text !== "string" ||
        typeof event.expiresAt !== "number"
      ) {
        return undefined;
      }
      return {
        kind: "offer" as const,
        requestId: event.requestId,
        pluginId: event.pluginId,
        sessionId: event.sessionId,
        ...(typeof event.turnId === "string" && event.turnId ? { turnId: event.turnId } : {}),
        text: event.text,
        expiresAt: event.expiresAt,
      };
    }),
  /** The shell's answer to one composer suggestion the main process is waiting on. */
  pluginComposerSuggestionResult: (input: { requestId: string; shown: boolean; reason?: string }) =>
    invoke<{ ok: boolean }>(IPC.invoke.pluginComposerSuggestionResult, input),
  onBrowserOpenFile: (listener: (event: { path: string }) => void) =>
    subscribe(IPC.event.browserOpenFile, listener, (p) => {
      const path = (p as { path?: unknown })?.path;
      return typeof path === "string" ? { path } : undefined;
    }),
  onAgentEvent: (listener: (event: AgentEventEnvelope) => void) =>
    subscribe(IPC.event.agentMessage, listener),
  onAgentQueueChanged: (listener: (event: AgentQueueChangedEvent) => void) =>
    subscribe(IPC.event.agentQueueChanged, listener),
  onPlansChanged: (listener: (event: PlanningStateEvent) => void) =>
    subscribe(IPC.event.plansChanged, listener, normalizePlansChangedEvent),
  getTodos: (sessionId: string) => invoke<SessionTodoSnapshot>(IPC.invoke.todosGet, { sessionId }),
  onTodosChanged: (listener: (snapshot: SessionTodoSnapshot) => void) =>
    subscribe(IPC.event.todosChanged, listener),
  onOauthLogin: (listener: (event: OAuthLoginEvent) => void) =>
    subscribe(IPC.event.providersOauth, listener),
  onMcpOAuth: (listener: (event: McpOAuthLoginEvent) => void) =>
    subscribe(IPC.event.mcpOauth, listener),
  onExtensionPrompt: (listener: (prompt: TrustedExtensionUiPrompt) => void) =>
    subscribe(IPC.event.extensionsUiPrompt, listener),
  onExtensionStatus: (listener: (event: TrustedExtensionStatusEvent) => void) =>
    subscribe(IPC.event.extensionsStatus, listener),
  onToast: (listener: (message: string) => void) =>
    subscribe(IPC.event.toast, listener, (p) => (p as { message: string }).message),
  onInsecureEndpointNotice: (listener: (payload: { host: string }) => void) =>
    subscribe(IPC.event.insecureEndpointNotice, listener),
  onHostStatus: (listener: (status: HostStatusEvent) => void) =>
    subscribe(IPC.event.hostStatus, listener),
  onNotificationChanged: (listener: (notification: AppNotification) => void) =>
    subscribe(IPC.event.notificationChanged, listener, (p) => (p as { notification: AppNotification }).notification),
  onNotificationSound: (listener: () => void) =>
    subscribe(IPC.event.notificationSound, () => listener()),
  onSessionsChanged: (
    listener: (event: { reason?: string; pluginId?: string; projectPath?: string | null; selectSessionId?: string }) => void,
  ) =>
    subscribe(IPC.event.sessionsChanged, listener, (p) => (p ?? {}) as { reason?: string; pluginId?: string; projectPath?: string | null; selectSessionId?: string }),
  onNotificationActivated: (listener: (event: { id: string; sessionId: string }) => void) =>
    subscribe(IPC.event.notificationActivated, listener),
  onPluginInstallProgress: (listener: (event: PluginInstallProgress) => void) =>
    subscribe(IPC.event.pluginInstallProgress, listener),
  onPluginChanged: (listener: (event: { reason?: string; pluginId?: string }) => void) =>
    subscribe(IPC.event.pluginChanged, listener, (p) => (p ?? {}) as { reason?: string; pluginId?: string }),
  onSettingsChanged: (listener: (patch: Record<string, unknown>) => void) =>
    subscribe(IPC.event.settingsChanged, listener, (p) => (p ?? {}) as Record<string, unknown>),
  onPluginLauncherShown: (listener: () => void) =>
    subscribe(IPC.event.pluginLauncherShown, () => listener()),
};
