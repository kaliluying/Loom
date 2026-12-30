export type ComputerUseGrantEntry = {
  id: string;
  bundleId: string;
  appName?: string;
  capability: string;
  grantedAt: number;
};

export type ComputerUseForbiddenCategory = {
  category: string;
  count: number;
  examples: string[];
};

export type ComputerUseStatus = {
  supported: boolean;
  platform: string;
  accessibility: boolean;
  screenRecording: boolean;
  helperPath: string | null;
  helperAvailable: boolean;
  grants: ComputerUseGrantEntry[];
  forbiddenCategories: ComputerUseForbiddenCategory[];
};

export type ComputerUseGrantResult = {
  prompted: boolean;
  accessibility: boolean;
  screenRecording: boolean;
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

export type ComputerUseActivity = {
  active: boolean;
  sessionId: string;
  turnId?: string;
  toolName?: string;
  appName?: string;
  bundleId?: string;
  startedAt?: number;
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
