import type { ComputerUseForbiddenCategorySummary } from "@loom/shared";
import { PermissionDeniedError } from "./errors.js";

const FORBIDDEN_GROUPS: ReadonlyArray<{
  category: string;
  bundles: readonly string[];
}> = [
  {
    category: "Privacy/Settings/TCC",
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
    category: "Login/Auth",
    bundles: [
      "com.apple.loginwindow",
      "com.apple.securityagent",
      "com.apple.passphraseagent",
      "com.apple.passwordbreachagent",
    ],
  },
  {
    category: "Password Managers",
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
    category: "OS Chrome/Screensaver",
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
  FORBIDDEN_GROUPS.flatMap((group) => group.bundles.map((id) => id.toLowerCase())),
);

export function isForbiddenComputerTarget(bundleId: string | null | undefined): boolean {
  if (typeof bundleId !== "string") return false;
  const normalized = bundleId.trim().toLowerCase();
  if (!normalized) return false;
  return FORBIDDEN_COMPUTER_USE_BUNDLES.has(normalized);
}

export function assertAllowedComputerTarget(bundleId: string | null | undefined): void {
  if (typeof bundleId !== "string") return;
  const normalized = bundleId.trim().toLowerCase();
  if (!normalized) return;
  if (FORBIDDEN_COMPUTER_USE_BUNDLES.has(normalized)) {
    throw Object.assign(
      new PermissionDeniedError(`forbidden_target: Computer Use cannot target blocked bundle ${normalized}`),
      { errorCode: "forbidden_target", bundleId: normalized },
    );
  }
}

export function getForbiddenTargetSummary(): ComputerUseForbiddenCategorySummary[] {
  return FORBIDDEN_GROUPS.map((group) => ({
    category: group.category,
    count: group.bundles.length,
    examples: group.bundles.slice(0, 3),
  }));
}
