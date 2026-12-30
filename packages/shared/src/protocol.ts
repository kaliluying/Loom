export const PROTOCOL_VERSION = 11 as const;
export const SCHEMA_VERSION = 16 as const;
export const APP_ID = "net.aiuo.loom";
export const APP_NAME = "loom";
export const APP_VERSION = "0.1.0";

export const APP_MENU_COMMANDS = [
  "newTask",
  "openProject",
  "openSettings",
  "openSearch",
  "openCommandPalette",
  "toggleSidebar",
  "openHelp",
  "openLogs",
] as const;

export type AppMenuCommand = (typeof APP_MENU_COMMANDS)[number];

export const NATIVE_MENU_ACTIONS = [
  "undo",
  "redo",
  "cut",
  "copy",
  "paste",
  "selectAll",
  "reload",
  "zoomIn",
  "zoomOut",
  "resetZoom",
  "toggleFullScreen",
  "minimize",
  "toggleMaximize",
  "close",
  "restoreMainWindow",
  "toggleMainWindow",
] as const;

export type NativeMenuAction = (typeof NATIVE_MENU_ACTIONS)[number];

export type WorkPanelTabMenuAction = "closeTab" | "closeOtherTabs" | "closeAllTabs";
export type WorkPanelTabMenuRequest = {
  closeTabLabel: string;
  closeOtherTabsLabel: string;
  closeAllTabsLabel: string;
  canCloseOthers: boolean;
  x: number;
  y: number;
};

export const WINDOW_CONTROL_ACTIONS = [
  "getState",
  "minimize",
  "toggleMaximize",
  "close",
] as const;

export type WindowControlAction = (typeof WINDOW_CONTROL_ACTIONS)[number];

export type LifecycleDialogKind = "quit-confirmation" | "close-behavior";
export type LifecycleDialogChoice = "cancel" | "confirm" | "tray" | "quit";
export type LifecycleDialogRequest = {
  requestId: string;
  kind: LifecycleDialogKind;
};
export type LifecycleDialogDismiss = { requestId: string };
export const IPC = {
  invoke: {
    storageGet: "loom/storage/get",
    storageChoose: "loom/storage/choose",
    storageMigrate: "loom/storage/migrate",
    storageClearCache: "loom/storage/clearCache",
    storageRemoveBackup: "loom/storage/removeBackup",
    appGetVersion: "loom/app/getVersion",
    appHealth: "loom/app/health",
    appGetOnboarding: "loom/app/getOnboarding",
    appDismissOnboarding: "loom/app/dismissOnboarding",
    /**
     * Quit the whole application through the ordered shutdown. Exposed for the
     * surfaces that own the window while the shell has no data yet — a stuck
     * startup must always be able to exit the app (issue #831).
     */
    appQuit: "loom/app/quit",
    /** Installed system font families, resolved by Electron main. */
    systemFontsList: "loom/app/systemFonts",
    notificationList: "loom/notification/list",
    notificationMarkRead: "loom/notification/markRead",
    notificationMarkAllRead: "loom/notification/markAllRead",
    notificationClear: "loom/notification/clear",
    notificationShowNative: "loom/notification/showNative",
    notificationSetViewingSession: "loom/notification/setViewingSession",
    agentPrompt: "loom/agent/prompt",
    agentSteer: "loom/agent/steer",
    speechTranscribe: "loom/speech/transcribe",
    speechSynthesize: "loom/speech/synthesize",
    speechGetStatus: "loom/speech/getStatus",
    voiceStart: "loom/voice/start",
    voiceStop: "loom/voice/stop",
    voiceCancel: "loom/voice/cancel",
    voiceGetState: "loom/voice/getState",
    voiceGetDevices: "loom/voice/getDevices",
    voiceGetModels: "loom/voice/getModels",
    voiceDownloadModel: "loom/voice/downloadModel",
    voiceDeleteModel: "loom/voice/deleteModel",
    voiceUpdateSettings: "loom/voice/updateSettings",
    voiceCheckPermission: "loom/voice/checkPermission",
    voiceRequestPermission: "loom/voice/requestPermission",
    agentCompact: "loom/agent/compact",
    agentAbort: "loom/agent/abort",
    agentStopSubagents: "loom/agent/stop-subagents",
    agentStop: "loom/agent/stop",
    agentQueuePush: "loom/agent/queue/push",
    agentQueueList: "loom/agent/queue/list",
    agentQueueRemove: "loom/agent/queue/remove",
    agentQueuePrioritize: "loom/agent/queue/prioritize",
    agentQueueReorder: "loom/agent/queue/reorder",
    agentGetStatus: "loom/agent/getStatus",
    agentInstructionsGet: "loom/agent/instructions/get",
    agentInstructionsSave: "loom/agent/instructions/save",
    sessionList: "loom/session/list",
    sessionCreate: "loom/session/create",
    sessionFork: "loom/session/fork",
    sessionMoveProject: "loom/session/moveProject",
    sessionSearch: "loom/session/search",
    sessionSearchContext: "loom/session/searchContext",
    sessionGet: "loom/session/get",
    sessionCollaboration: "loom/session/collaboration",
    /** Validate and select a durable session from a reviewed host operation. */
    sessionOpen: "loom/session/open",
    sessionDelete: "loom/session/delete",
    /** Isolated sessions in git worktrees (ADR 0329). */
    worktreeProbe: "loom/worktree/probe",
    worktreePreview: "loom/worktree/preview",
    worktreeMerge: "loom/worktree/merge",
    worktreePendingWork: "loom/worktree/pendingWork",
    /** "Sync from project": project commits the session lacks, and the sync. */
    worktreeBehind: "loom/worktree/behind",
    worktreeSync: "loom/worktree/sync",
    /** Behind counts of every isolated session, for the sidebar marker. */
    worktreeBehindAll: "loom/worktree/behindAll",
    worktreeSetupLog: "loom/worktree/setupLog",
    /** Opens the worktree folder in the OS file manager; no path is returned. */
    worktreeReveal: "loom/worktree/reveal",
    worktreeSetupCommandGet: "loom/worktree/setupCommand/get",
    worktreeSetupCommandSet: "loom/worktree/setupCommand/set",
    sessionRename: "loom/session/rename",
    /** Deterministic first-prompt title for a session that is still untitled. */
    sessionDeriveTitle: "loom/session/deriveTitle",
    sessionConfigure: "loom/session/configure",
    sessionDeleteMessage: "loom/session/deleteMessage",
    sessionRetractPendingPrompt: "loom/session/retractPendingPrompt",
    sessionReplaceMessages: "loom/session/replaceMessages",
    sessionSaveRevision: "loom/session/saveRevision",
    sessionListRevisions: "loom/session/listRevisions",
    sessionActivateRevision: "loom/session/activateRevision",
    sessionGetScratchPath: "loom/session/getScratchPath",
    sessionOpenScratchPath: "loom/session/openScratchPath",
    projectOpenFolder: "loom/project/openFolder",
    settingsGet: "loom/settings/get",
    settingsSet: "loom/settings/set",
    backgroundTasksList: "loom/backgroundTasks/list",
    backgroundTasksOutput: "loom/backgroundTasks/output",
    backgroundTasksStop: "loom/backgroundTasks/stop",
    computerUseGetStatus: "computerUse:getStatus",
    computerUseRequestGrant: "computerUse:requestGrant",
    computerUseGrantBundle: "computerUse:grantBundle",
    computerUseListApps: "computerUse:listApps",
    computerUseRevokeGrant: "computerUse:revokeGrant",
    computerUseAbortActive: "computerUse:abortActive",
    networkProxyTest: "loom/network/testProxy",
    commandShellList: "loom/commandShell/list",
    secretsSet: "loom/secrets/set",
    secretsDelete: "loom/secrets/delete",
    secretsHas: "loom/secrets/has",
    projectOpen: "loom/project/open",
    projectPickFolders: "loom/project/pickFolders",
    projectMemoryGet: "loom/project/memory/get",
    projectMemorySave: "loom/project/memory/save",
    projectGroupList: "loom/project-group/list",
    projectGroupCreate: "loom/project-group/create",
    projectGroupRename: "loom/project-group/rename",
    projectGroupUpdate: "loom/project-group/update",
    projectGroupMemoryGet: "loom/project-group/memory/get",
    projectGroupMemorySave: "loom/project-group/memory/save",
    projectGroupInstructionsGet: "loom/project-group/instructions/get",
    projectGroupInstructionsSave: "loom/project-group/instructions/save",
    projectClone: "loom/project/clone",
    projectCloneCheckout: "loom/project/cloneCheckout",
    projectGet: "loom/project/get",
    projectList: "loom/project/list",
    projectSet: "loom/project/set",
    projectClear: "loom/project/clear",
    projectRemove: "loom/project/remove",
    scheduledList: "loom/scheduled/list",
    scheduledCreate: "loom/scheduled/create",
    scheduledUpdate: "loom/scheduled/update",
    scheduledDelete: "loom/scheduled/delete",
    scheduledRun: "loom/scheduled/run",
    scheduledExecute: "loom/scheduled/execute",
    scheduledListRuns: "loom/scheduled/listRuns",
    toolResolvePermission: "loom/tool/resolvePermission",
    toolReadArtifact: "loom/tool/readArtifact",
    todosGet: "loom/todos/get",
    askToolResolve: "loom/agent/askTool/resolve",
    plansPending: "loom/plans/pending",
    pendingInteractive: "loom/agent/pendingInteractive",
    plansResolve: "loom/plans/resolve",
    providersList: "loom/providers/list",
    providersReorder: "loom/providers/reorder",
    providersCreate: "loom/providers/create",
    providersUpdate: "loom/providers/update",
    providersDelete: "loom/providers/delete",
    /**
     * Set or clear one provider's API key. Separate from `providersUpdate`
     * because a plugin-declared row refuses a generic update while still
     * needing the credential its declaration asks for.
     */
    providersSetSecret: "loom/providers/setSecret",
    providersTest: "loom/providers/testConnection",
    providersListModels: "loom/providers/listModels",
    /**
     * Look one model id up in the local models.dev snapshot.
     *
     * `providersListModels` cannot answer this: it describes a saved or
     * reached provider's catalogue, and a hand-typed custom id exists nowhere
     * yet when the settings picker needs its published limits. This is a
     * snapshot read — no provider network access and no host call — so the
     * picker can seed a custom row without probing an endpoint that does not
     * know the id.
     */
    providersLookupModel: "loom/providers/lookupModel",
    providersRefreshModelCatalog: "loom/providers/refreshModelCatalog",
    providersModelCatalogStatus: "loom/providers/modelCatalogStatus",
    providersOauthVendors: "loom/providers/oauth/vendors",
    providersOauthStart: "loom/providers/oauth/start",
    providersOauthRespond: "loom/providers/oauth/respond",
    providersOauthCancel: "loom/providers/oauth/cancel",
    providersOauthDelete: "loom/providers/oauth/delete",
    pluginList: "loom/plugin/list",
    /** A renderer slot component asking its own plugin for one JSON answer. */
    pluginRendererCall: "loom/plugin/rendererCall",
    /** Invoke a declared, user-facing Composer transform action. */
    pluginComposerTransform: "loom/plugin/composerTransform",
    /** Plugin-contributed agent extensions (D387/D388, ADR 0214). */
    pluginImportExtension: "loom/plugin/importExtension",
    extensionsCommandRun: "loom/extensions/commands/run",
    extensionsUiRespond: "loom/extensions/ui/respond",
    pluginLoadDev: "loom/plugin/loadDev",
    /**
     * The answer to a development plugin's permission review. Loading a folder
     * is a two-step: `pluginLoadDev` returns the declaration, and this commits
     * the permissions the user accepted.
     */
    pluginLoadDevConfirm: "loom/plugin/loadDevConfirm",
    pluginReload: "loom/plugin/reload",
    /** Commits a reviewed widening for an already-loaded development plugin. */
    pluginReloadConfirm: "loom/plugin/reloadConfirm",
    pluginCreateFromTemplate: "loom/plugin/createFromTemplate",
    pluginInstallFromPath: "loom/plugin/installFromPath",
    pluginInstallFromPackage: "loom/plugin/installFromPackage",
    pluginEnable: "loom/plugin/enable",
    pluginDisable: "loom/plugin/disable",
    pluginSetScope: "loom/plugin/setScope",
    pluginUninstall: "loom/plugin/uninstall",
    pluginSetAutoUpdate: "loom/plugin/setAutoUpdate",
    pluginSettingsGet: "loom/plugin/settings/get",
    pluginSettingsSet: "loom/plugin/settings/set",
    pluginOpenPanel: "loom/plugin/openPanel",
    pluginMigrationInvoke: "loom/plugin/migrationInvoke",
    pluginLauncherToggle: "loom/pluginLauncher/toggle",
    pluginLauncherDismiss: "loom/pluginLauncher/dismiss",
    pluginThemes: "loom/plugin/themes",
    pluginProviderCatalog: "loom/plugin/providerCatalog",
    pluginScenicThemesDestinations: "loom/plugin/scenicThemes/destinations",
    pluginScenicThemesSetBlur: "loom/plugin/scenicThemes/setBlur",
    pluginServices: "loom/plugin/services",
    pluginViews: "loom/plugin/views",
    pluginViewOpen: "loom/plugin/view/open",
    pluginViewClose: "loom/plugin/view/close",
    pluginViewSetBounds: "loom/plugin/view/setBounds",
    pluginViewSetVisible: "loom/plugin/view/setVisible",
    /**
     * The session the user is looking at, pushed by the renderer. The shell owns
     * the selection; the main process owns turn identity, so the plugin
     * `session:activated` snapshot is assembled from both (spec 07-plugins/03).
     */
    pluginSessionActive: "loom/plugin/session/active",
    /**
     * The shell's answer to one composer suggestion (`pi.composer.suggest`):
     * whether it went on screen and, if not, why. The main process is waiting
     * on this invoke, so a suggestion's caller learns what happened to it.
     */
    pluginComposerSuggestionResult: "loom/plugin/composer/suggestionResult",
    mcpList: "loom/mcp/list",
    mcpUpsert: "loom/mcp/upsert",
    mcpRemove: "loom/mcp/remove",
    mcpSetEnabled: "loom/mcp/setEnabled",
    mcpSetScope: "loom/mcp/setScope",
    mcpTransfer: "loom/mcp/transfer",
    mcpTest: "loom/mcp/test",
    mcpOauthStart: "loom/mcp/oauth/start",
    mcpOauthCancel: "loom/mcp/oauth/cancel",
    mcpImport: "loom/mcp/import",
    mcpMarketSearch: "loom/mcp/market/search",
    skillList: "loom/skill/list",
    skillBuiltinList: "loom/skill/builtin/list",
    skillBuiltinSetEnabled: "loom/skill/builtin/setEnabled",
    skillCreate: "loom/skill/create",
    skillImport: "loom/skill/import",
    skillMarketSearch: "loom/skill/market/search",
    skillMarketFetch: "loom/skill/market/fetch",
    skillUpdate: "loom/skill/update",
    skillRemove: "loom/skill/remove",
    skillSetEnabled: "loom/skill/setEnabled",
    skillSetScope: "loom/skill/setScope",
    skillTransfer: "loom/skill/transfer",
    skillRead: "loom/skill/read",
    skillReveal: "loom/skill/reveal",
    subagentList: "loom/subagent/list",
    subagentCatalog: "loom/subagent/catalog",
    subagentCreate: "loom/subagent/create",
    subagentUpdate: "loom/subagent/update",
    subagentRead: "loom/subagent/read",
    subagentRemove: "loom/subagent/remove",
    subagentSetEnabled: "loom/subagent/setEnabled",
    subagentSetScope: "loom/subagent/setScope",
    subagentSetBuiltinEnabled: "loom/subagent/setBuiltinEnabled",
    subagentReveal: "loom/subagent/reveal",
    marketRefresh: "loom/market/refresh",
    marketSearch: "loom/market/search",
    marketGetDetail: "loom/market/getDetail",
    marketInstall: "loom/market/install",
    marketCheckUpdates: "loom/market/checkUpdates",
    marketApplyUpdates: "loom/market/applyUpdates",
    marketCancelInstall: "loom/market/cancelInstall",
    marketReviewSummaries: "loom/market/reviewSummaries",
    marketReviewTickers: "loom/market/reviewTickers",
    marketReviews: "loom/market/reviews",
    commandPaletteSearch: "loom/commandPalette/search",
    commandPaletteExecute: "loom/commandPalette/execute",
    logOpenFolder: "loom/log/openFolder",
    devtoolsToggle: "loom/devtools/toggle",
    startupTimingMark: "loom/diagnostics/startupTimingMark",
    startupTimingGet: "loom/diagnostics/startupTimingGet",
    composerPickFiles: "loom/composer/pickFiles",
    composerPickPhotos: "loom/composer/pickPhotos",
    composerImportFiles: "loom/composer/importFiles",
    composerPasteFiles: "loom/composer/pasteFiles",
    clipboardRecordPaste: "loom/clipboard/recordPaste",
    composerCommands: "loom/composer/commands",
    workspaceDiff: "loom/workspace/diff",
    workspaceReviewRollback: "loom/workspace/review/rollback",
    browserNavigate: "loom/browser/navigate",
    browserAction: "loom/browser/action",
    browserSetBounds: "loom/browser/setBounds",
    browserSetVisible: "loom/browser/setVisible",
    browserOpenExternal: "loom/browser/openExternal",
    browserGetState: "loom/browser/getState",
    browserGetPages: "loom/browser/getPages",
    fsList: "loom/fs/list",
    fsRead: "loom/fs/read",
    fsReadImageDataUrl: "loom/fs/readImageDataUrl",
    statsGetTokenUsageHistory: "loom/stats/getTokenUsageHistory",
    fsReveal: "loom/fs/reveal",
    fsOpen: "loom/fs/open",
    fsIndex: "loom/fs/index",
    fsSearch: "loom/fs/search",
    fsResolveRef: "loom/fs/resolveRef",
    windowSetWorkPanelReservation:
      "loom/window/setWorkPanelReservation",
    windowSetWorkPanelChatWidth: "loom/window/setWorkPanelChatWidth",
    windowSetBackgroundColor: "loom/window/setBackgroundColor",
    windowControl: "loom/window/control",
    closeBehaviorGet: "loom/window/closeBehavior/get",
    closeBehaviorSet: "loom/window/closeBehavior/set",
    lifecycleDialogReady: "loom/window/lifecycleDialog/ready",
    lifecycleDialogRespond: "loom/window/lifecycleDialog/respond",
    menuRendererReady: "loom/menu/rendererReady",
    workPanelTabMenu: "loom/workPanel/tabMenu",
    traySetSessionPreferences: "loom/tray/setSessionPreferences",
    nativeMenuAction: "loom/menu/nativeAction",
  },
  event: {
    pluginChanged: "loom/event/pluginChanged",
    /** Progress of an install or update, while it is still running. */
    pluginInstallProgress: "loom/plugin/event/installProgress",
    /** Host-originated app settings mutation (e.g. plugin `app.setTheme`). */
    settingsChanged: "loom/app/event/settingsChanged",
    /** A chat-started background task started, exited, or was stopped. */
    backgroundTasksChanged: "loom/backgroundTasks/event/changed",
    computerUseActivity: "computerUse:activity",
    extensionsUiPrompt: "loom/extensions/event/uiPrompt",
    extensionsStatus: "loom/extensions/event/status",
    pluginLauncherShown: "loom/pluginLauncher/event/shown",
    agentMessage: "loom/agent/event/message",
    agentQueueChanged: "loom/agent/event/queueChanged",
    hostStatus: "loom/app/event/hostStatus",
    toast: "loom/app/event/toast",
    /**
     * The first plaintext hop to an endpoint the user typed, sent once and only
     * until the shell records `networkPolicy.insecureNoticeAcknowledged`. The
     * shell owns the wording, because the address is not a secret and the copy
     * is localized.
     */
    insecureEndpointNotice: "loom/network/event/insecureEndpointNotice",
    browserState: "loom/browser/event/state",
    browserPreview: "loom/browser/event/preview",
    browserOpenFile: "loom/browser/event/openFile",
    /** A picked browser element, inserted into the visible composer by the shell. */
    browserElementPicked: "loom/browser/event/elementPicked",
    /**
     * A plugin asked the shell to show one of its own work-panel views
     * (`pi.ui.revealView`). The shell owns tabs, so it — not the plugin — decides
     * which session's panel takes the view.
     */
    pluginViewReveal: "loom/plugin/view/event/reveal",
    /**
     * One composer suggestion (`pi.composer.suggest`): an offer to show a
     * plugin's line in the placeholder layer, or the shell's order to drop what
     * it shows. The shell owns the composer, so it decides and answers over
     * `pluginComposerSuggestionResult`.
     */
    pluginComposerSuggestion: "loom/plugin/composer/event/suggestion",
    windowMaximized: "loom/window/event/maximized",
    windowFullScreen: "loom/window/event/fullscreen",
    windowWorkPanelResize: "loom/window/event/workPanelResize",
    lifecycleDialogRequest: "loom/window/event/lifecycleDialogRequest",
    lifecycleDialogDismiss: "loom/window/event/lifecycleDialogDismiss",
    menuCommand: "loom/menu/event/command",
    traySessionActivated: "loom/tray/event/sessionActivated",
    notificationChanged: "loom/notification/event/changed",
    sessionsChanged: "loom/session/event/changed",
    notificationActivated: "loom/notification/event/activated",
    notificationSound: "loom/notification/event/sound",
    plansChanged: "loom/plans/event/changed",
    todosChanged: "loom/todos/event/changed",
    providersOauth: "loom/providers/oauth/event",
    mcpOauth: "loom/mcp/oauth/event",
    voiceStateChanged: "loom/voice/event/stateChanged",
    voiceModelProgress: "loom/voice/event/modelProgress",
  },
} as const;

export const IPC_WHITELIST = new Set<string>([
  ...Object.values(IPC.invoke),
  ...Object.values(IPC.event),
]);
