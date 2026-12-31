export const COMPUTER_USE_BUNDLE_ID = "com.loom.computer-use";

export const COMPUTER_USE_OBSERVE_TOOLS = [
  "ComputerPermissions",
  "ComputerListApps",
  "ComputerAppState",
] as const;

export const COMPUTER_USE_ACT_TOOLS = [
  "ComputerLaunchApp",
  "ComputerClick",
  "ComputerSecondaryClick",
  "ComputerTypeText",
  "ComputerPressKey",
  "ComputerSetValue",
  "ComputerScroll",
  "ComputerDrag",
] as const;

export const COMPUTER_USE_SYSTEM_TOOLS = ["ComputerGrant"] as const;

export const COMPUTER_USE_ALL_TOOLS = [
  ...COMPUTER_USE_OBSERVE_TOOLS,
  ...COMPUTER_USE_ACT_TOOLS,
  ...COMPUTER_USE_SYSTEM_TOOLS,
] as const;

export type ComputerUseObserveToolName = (typeof COMPUTER_USE_OBSERVE_TOOLS)[number];
export type ComputerUseActToolName = (typeof COMPUTER_USE_ACT_TOOLS)[number];
export type ComputerUseSystemToolName = (typeof COMPUTER_USE_SYSTEM_TOOLS)[number];
export type ComputerUseToolName = (typeof COMPUTER_USE_ALL_TOOLS)[number];

export type ComputerUseCapabilityClass =
  | "computer.observe"
  | "computer.act"
  | "computer.system";

export type ComputerUseWireCommand =
  | "ping"
  | "permissions"
  | "grant"
  | "list_apps"
  | "launch_app"
  | "get_app_state"
  | "click"
  | "secondary_click"
  | "type_text"
  | "press_key"
  | "set_value"
  | "scroll"
  | "drag"
  | "shutdown";

export type ComputerUseErrorCode =
  | "invalid_arg"
  | "ax_not_granted"
  | "sc_not_granted"
  | "forbidden_target"
  | "app_not_found"
  | "element_not_found"
  | "ref_stale"
  | "action_unsupported"
  | "capture_busy"
  | "screen_locked"
  | "unsupported_platform"
  | "helper_unavailable"
  | "internal";

export const COMPUTER_USE_TOOL_TO_COMMAND: Readonly<Record<ComputerUseToolName, ComputerUseWireCommand>> = {
  ComputerPermissions: "permissions",
  ComputerListApps: "list_apps",
  ComputerAppState: "get_app_state",
  ComputerLaunchApp: "launch_app",
  ComputerClick: "click",
  ComputerSecondaryClick: "secondary_click",
  ComputerTypeText: "type_text",
  ComputerPressKey: "press_key",
  ComputerSetValue: "set_value",
  ComputerScroll: "scroll",
  ComputerDrag: "drag",
  ComputerGrant: "grant",
};

export const COMPUTER_USE_TOOL_CAPABILITY: Readonly<Record<ComputerUseToolName, ComputerUseCapabilityClass>> = {
  ComputerPermissions: "computer.observe",
  ComputerListApps: "computer.observe",
  ComputerAppState: "computer.observe",
  ComputerLaunchApp: "computer.act",
  ComputerClick: "computer.act",
  ComputerSecondaryClick: "computer.act",
  ComputerTypeText: "computer.act",
  ComputerPressKey: "computer.act",
  ComputerSetValue: "computer.act",
  ComputerScroll: "computer.act",
  ComputerDrag: "computer.act",
  ComputerGrant: "computer.system",
};

const OBSERVE_SET = new Set<string>(COMPUTER_USE_OBSERVE_TOOLS);
const ACT_SET = new Set<string>(COMPUTER_USE_ACT_TOOLS);
const SYSTEM_SET = new Set<string>(COMPUTER_USE_SYSTEM_TOOLS);

export function isComputerUseTool(name: string): name is ComputerUseToolName {
  return OBSERVE_SET.has(name) || ACT_SET.has(name) || SYSTEM_SET.has(name);
}

export function isComputerUseObserveTool(name: string): name is ComputerUseObserveToolName {
  return OBSERVE_SET.has(name);
}

export function isComputerUseActTool(name: string): name is ComputerUseActToolName {
  return ACT_SET.has(name);
}

export function isComputerUseSystemTool(name: string): name is ComputerUseSystemToolName {
  return SYSTEM_SET.has(name);
}

export const COMPUTER_USE_IPC = {
  getStatus: "computerUse:getStatus",
  requestGrant: "computerUse:requestGrant",
  grantBundle: "computerUse:grantBundle",
  listApps: "computerUse:listApps",
  revokeGrant: "computerUse:revokeGrant",
  abortActive: "computerUse:abortActive",
  activity: "computerUse:activity",
} as const;

export type ComputerUseRunningApp = {
  name: string;
  bundleId: string;
  pid: number;
  hidden?: boolean;
  windowCount?: number;
};

export type ComputerUseListAppsResult = {
  apps: ComputerUseRunningApp[];
};

export type ComputerUseGrantBundleInput = {
  bundleId: string;
  appName?: string;
  capability?: ComputerUseCapabilityClass;
  sessionId?: string;
};

/**
 * Normalize a Computer Use bundleId to lowercase trimmed form.
 */
export function normalizeComputerUseBundleId(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

/**
 * Extract normalized target bundleId from tool arguments, supporting both
 * `bundleId` and legacy `bundle` alias fields.
 */
export function readComputerUseBundleId(args?: Record<string, unknown> | null): string {
  if (!args || typeof args !== "object") return "";
  return normalizeComputerUseBundleId(args.bundleId) || normalizeComputerUseBundleId(args.bundle);
}

/**
 * Extract a positive integer target pid from tool arguments, if present.
 */
export function readComputerUsePid(args?: Record<string, unknown> | null): number | null {
  if (!args || typeof args !== "object") return null;
  const raw = args.pid;
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : null;
}

export const COMPUTER_USE_FORBIDDEN_GROUPS: ReadonlyArray<{
  category: string;
  bundles: readonly string[];
}> = [
  {
    category: "privacy",
    bundles: [
      "com.apple.systempreferences",
      "com.apple.security.pluginkit",
      "com.apple.security-notification",
      "com.apple.preference.general",
      "com.apple.tccd",
      "com.apple.tcc.authorizationpromptservice",
      "com.apple.accessibility.universalaccessauthwarn",
      "com.apple.universalaccessauthwarn",
      "com.apple.security.keychain-circle-notification",
    ],
  },
  {
    category: "auth",
    bundles: [
      "com.apple.loginwindow",
      "com.apple.securityagent",
      "com.apple.passphraseagent",
      "com.apple.passwordbreachagent",
    ],
  },
  {
    category: "passwordManagers",
    bundles: [
      "com.apple.passwords",
      "com.apple.keychainaccess",
      "com.1password.1password",
      "com.agilebits.onepassword7",
      "com.agilebits.onepassword-osx",
      "com.bitwarden.desktop",
      "com.lastpass.lastpass",
      "com.dashlane.dashlanephonefinal",
      "com.dashlane.dashlane",
      "org.keepassxc.keepassxc",
      "me.proton.pass.electron",
      "in.sinew.enpass-desktop",
    ],
  },
  {
    category: "osChrome",
    bundles: [
      "com.apple.windowserver",
      "com.apple.dock",
      "com.apple.launchpad",
      "com.apple.notificationcenterui",
      "com.apple.controlcenter",
      "com.apple.spotlight",
      "com.apple.screensaver.engine",
      "com.apple.screensaverengine",
    ],
  },
];

/**
 * Case-insensitive exact-match hard blocklist of sensitive macOS targets.
 * Models and runtime settings can never bypass this set.
 */
export const FORBIDDEN_COMPUTER_USE_BUNDLES: ReadonlySet<string> = new Set(
  COMPUTER_USE_FORBIDDEN_GROUPS.flatMap((group) => group.bundles.map((id) => id.toLowerCase())),
);

export function isForbiddenComputerTarget(bundleId: string | null | undefined): boolean {
  const normalized = normalizeComputerUseBundleId(bundleId);
  if (!normalized) return false;
  return FORBIDDEN_COMPUTER_USE_BUNDLES.has(normalized);
}

export type ComputerUseGrantSummary = {
  id: string;
  bundleId: string;
  appName?: string;
  capability: string;
  grantedAt: number;
};

export type ComputerUseGrantEntry = ComputerUseGrantSummary;

export type ComputerUseForbiddenCategorySummary = {
  category: string;
  count: number;
  examples: string[];
};

export type ComputerUseForbiddenCategory = ComputerUseForbiddenCategorySummary;

export type ComputerUseStatus = {
  supported: boolean;
  platform: string;
  accessibility: boolean;
  screenRecording: boolean;
  helperPath: string | null;
  helperAvailable: boolean;
  grants: ComputerUseGrantSummary[];
  forbiddenCategories: ComputerUseForbiddenCategorySummary[];
};

export type ComputerUseSettingsPane = "accessibility" | "screenRecording";

export type ComputerUseStatusInput = {
  sessionId?: string;
  refresh?: boolean;
};

export type ComputerUseGrantResult = {
  prompted: boolean;
  accessibility: boolean;
  screenRecording: boolean;
  openedSettings?: boolean;
  settingsPane?: ComputerUseSettingsPane;
  error?: string;
};

export type ComputerUseRevokeInput = {
  bundleId: string;
  capability?: string;
};

export type ComputerUseRevokeResult = {
  revoked: boolean;
};

export type ComputerUseAbortInput = {
  sessionId?: string;
};

export type ComputerUseAbortResult = {
  aborted: boolean;
};

export type ComputerUseActivityPhase = "observe" | "act";

/** Keep the live control indicator visible briefly between rapid sequential actions. */
export const COMPUTER_USE_ACTIVITY_DWELL_MS = 1_800;

export type ComputerUseActivityEvent = {
  active: boolean;
  sessionId: string;
  turnId?: string;
  toolCallId?: string;
  phase?: ComputerUseActivityPhase;
  toolName?: string;
  appName?: string;
  bundleId?: string;
  startedAt?: number;
  aborted?: boolean;
  hudActive?: boolean;
};

export type ComputerUseActivity = ComputerUseActivityEvent;

export type ComputerUseScreenshotArtifact = {
  artifactId: string;
  mimeType: string;
  width: number;
  height: number;
  scaleFactor: number;
  size: number;
  sha256: string;
};

export type ComputerUseScreenshotError = {
  code: string;
  message: string;
};

/**
 * Default read-only summary of hard-blocked macOS targets matching the shared
 * Computer Use wire contract (§3). Used for transparent display in Settings
 * whenever the host has not yet returned its own list.
 */
export const DEFAULT_COMPUTER_USE_FORBIDDEN_CATEGORIES: ComputerUseForbiddenCategory[] = [
  {
    category: "privacy",
    count: 9,
    examples: [
      "com.apple.systempreferences",
      "com.apple.tccd",
      "com.apple.security.pluginkit",
    ],
  },
  {
    category: "auth",
    count: 4,
    examples: [
      "com.apple.loginwindow",
      "com.apple.securityagent",
      "com.apple.passphraseagent",
    ],
  },
  {
    category: "passwordManagers",
    count: 12,
    examples: [
      "com.apple.passwords",
      "com.apple.keychainaccess",
      "com.1password.1password",
    ],
  },
  {
    category: "osChrome",
    count: 8,
    examples: [
      "com.apple.windowserver",
      "com.apple.dock",
      "com.apple.controlcenter",
    ],
  },
];
