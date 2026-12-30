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
  revokeGrant: "computerUse:revokeGrant",
  abortActive: "computerUse:abortActive",
  activity: "computerUse:activity",
} as const;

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

export type ComputerUseActivityEvent = {
  active: boolean;
  sessionId: string;
  turnId?: string;
  toolName?: string;
  appName?: string;
  bundleId?: string;
  startedAt?: number;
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
