import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const protocol = await readFile(
  new URL("../../../packages/shared/src/protocol.ts", import.meta.url),
  "utf8",
);
const sharedTypes = await readFile(
  new URL("../../../packages/shared/src/computer-use.ts", import.meta.url),
  "utf8",
);
const ipcModule = await readFile(
  new URL("../electron/main/ipc-computer-use.ts", import.meta.url),
  "utf8",
);
const ipcRegister = await readFile(
  new URL("../electron/main/ipc/register.ts", import.meta.url),
  "utf8",
);
const hostRuntime = await readFile(
  new URL("../electron/main/runtime/host.ts", import.meta.url),
  "utf8",
);
const apiClient = await readFile(
  new URL("../src/lib/computer-use-api.ts", import.meta.url),
  "utf8",
);
const activityHook = await readFile(
  new URL("../src/hooks/useComputerUseActivity.ts", import.meta.url),
  "utf8",
);
const banner = await readFile(
  new URL("../src/components/ComputerUseBanner.tsx", import.meta.url),
  "utf8",
);
const settingsPanel = await readFile(
  new URL("../src/components/settings/ComputerUseSettingsPanel.tsx", import.meta.url),
  "utf8",
);
const settingsPage = await readFile(
  new URL("../src/features/settings/SettingsPage.tsx", import.meta.url),
  "utf8",
);
const settingsSearch = await readFile(
  new URL("../src/lib/settings-search.ts", import.meta.url),
  "utf8",
);
const appShell = await readFile(
  new URL("../src/features/app/AppShell.tsx", import.meta.url),
  "utf8",
);
const i18nEn = await readFile(
  new URL("../../../packages/i18n/src/locales/en/index.ts", import.meta.url),
  "utf8",
);
const i18nZh = await readFile(
  new URL("../../../packages/i18n/src/locales/zh-CN/index.ts", import.meta.url),
  "utf8",
);

/* -------------------------------------------------------------------------- */
/* Pure behavioral replica tests matching useComputerUseActivity & IPC module */
/* -------------------------------------------------------------------------- */

function reduceActivity(state, event) {
  if (!event.sessionId) return state;
  if (!event.active) {
    if (!(event.sessionId in state)) return state;
    const next = { ...state };
    delete next[event.sessionId];
    return next;
  }
  return { ...state, [event.sessionId]: event };
}

function selectActiveActivity(state, activeSessionId) {
  if (activeSessionId && state[activeSessionId]?.active) {
    return state[activeSessionId];
  }
  const activeEntries = Object.values(state).filter((entry) => entry.active);
  if (activeEntries.length === 0) return null;
  activeEntries.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  return activeEntries[0] ?? null;
}

test("shared protocol exposes exact Computer Use IPC channels in whitelist", () => {
  assert.match(protocol, /computerUseGetStatus:\s*"computerUse:getStatus"/);
  assert.match(protocol, /computerUseRequestGrant:\s*"computerUse:requestGrant"/);
  assert.match(protocol, /computerUseRevokeGrant:\s*"computerUse:revokeGrant"/);
  assert.match(protocol, /computerUseAbortActive:\s*"computerUse:abortActive"/);
  assert.match(protocol, /computerUseActivity:\s*"computerUse:activity"/);
  assert.match(sharedTypes, /DEFAULT_COMPUTER_USE_FORBIDDEN_CATEGORIES/);
  assert.match(sharedTypes, /category:\s*"privacy",\s*count:\s*9/);
  assert.match(sharedTypes, /category:\s*"auth",\s*count:\s*4/);
  assert.match(sharedTypes, /category:\s*"passwordManagers",\s*count:\s*12/);
  assert.match(sharedTypes, /category:\s*"osChrome",\s*count:\s*8/);
});

test("ipc-computer-use registers all four channels once, validates inputs, and wires real Local Host RPCs", () => {
  assert.match(ipcModule, /registrar\.handle\(IPC\.invoke\.computerUseGetStatus/);
  assert.match(ipcModule, /registrar\.handle\(IPC\.invoke\.computerUseRequestGrant/);
  assert.match(ipcModule, /registrar\.handle\(IPC\.invoke\.computerUseRevokeGrant/);
  assert.match(ipcModule, /registrar\.handle\(IPC\.invoke\.computerUseAbortActive/);
  assert.match(ipcModule, /emitComputerUseActivity/);
  assert.match(ipcModule, /IPC\.event\.computerUseActivity/);
  assert.match(ipcModule, /bundleId is required/);
  assert.match(ipcModule, /helper_unavailable/);
  assert.match(ipcModule, /abortSessionTurn/);
  assert.doesNotMatch(ipcModule, /degradedComputerUseStatus/);
  assert.doesNotMatch(ipcModule, /isUnavailableHostError/);
  assert.equal((ipcRegister.match(/registerComputerUseIpc\(/g) ?? []).length, 1);
  assert.match(ipcRegister, /getClient:\s*\(\) => getHostAgentTurn\(\)\?\.getClient\(\) \?\? null/);
  assert.match(ipcRegister, /turn\.abort\(\{\s*sessionId\s*\}\)/);
  assert.match(hostRuntime, /IPC\.event\.computerUseActivity/);
  assert.match(hostRuntime, /onComputerUseActivity:\s*\(event\) => sendToRenderer\(IPC\.event\.computerUseActivity,\s*event\)/);
});

test("ipc-computer-use forwards to CU-2 Local Host executeDesktopRpc names", async () => {
  assert.match(ipcModule, /executeDesktopRpc<ComputerUseStatus>\(\s*"computerUse\.getStatus"/);
  assert.match(ipcModule, /executeDesktopRpc<ComputerUseGrantResult>\(\s*"computerUse\.requestGrant"/);
  assert.match(ipcModule, /executeDesktopRpc<ComputerUseRevokeResult>\(\s*"computerUse\.revokeGrant"/);
  assert.match(ipcModule, /executeDesktopRpc<ComputerUseAbortResult>\(\s*"computerUse\.abortActive"/);
});

test("activity reducer transitions active true -> false and isolates multiple sessions", () => {
  let state = {};
  state = reduceActivity(state, {
    active: true,
    sessionId: "s-1",
    appName: "Finder",
    toolName: "ComputerClick",
    startedAt: 100,
  });
  assert.equal(selectActiveActivity(state, "s-1")?.appName, "Finder");

  state = reduceActivity(state, {
    active: true,
    sessionId: "s-2",
    appName: "Notes",
    toolName: "ComputerTypeText",
    startedAt: 200,
  });
  // Active session preference: viewing s-1 shows s-1; viewing s-3 falls back to latest (s-2).
  assert.equal(selectActiveActivity(state, "s-1")?.appName, "Finder");
  assert.equal(selectActiveActivity(state, "s-2")?.appName, "Notes");
  assert.equal(selectActiveActivity(state, "s-3")?.appName, "Notes");

  // Stopping s-2 must NOT clear s-1.
  state = reduceActivity(state, { active: false, sessionId: "s-2" });
  assert.equal(selectActiveActivity(state, "s-1")?.appName, "Finder");
  assert.equal(selectActiveActivity(state, "s-2")?.appName, "Finder");

  // Stopping s-1 clears everything.
  state = reduceActivity(state, { active: false, sessionId: "s-1" });
  assert.equal(selectActiveActivity(state, "s-1"), null);
});

test("live banner stays hidden when inactive, calls abortActive, and stays <= 300 LOC", () => {
  const loc = banner.split(/\r?\n/).length;
  assert.ok(loc <= 300, `ComputerUseBanner.tsx is ${loc} LOC (expected <= 300)`);
  assert.match(banner, /if \(!activity\?\.active\)\s*\{\s*return null;/);
  assert.match(banner, /t\("computerUse\.banner\.controlling",\s*\{\s*appName,\s*toolName\s*\}\)/);
  assert.match(banner, /onClick=\{\(\) => void abortActive\(\)\}/);
  assert.match(banner, /t\("computerUse\.banner\.abort"\)/);
  assert.match(activityHook, /client\.abortActive\(\{\s*sessionId:\s*targetSessionId\s*\}\)/);
  assert.match(activityHook, /reduceComputerUseActivity/);
  assert.match(apiClient, /IPC\.invoke\.computerUseAbortActive/);
  assert.match(apiClient, /IPC\.event\.computerUseActivity/);
  assert.match(appShell, /<ComputerUseBanner activeSessionId=\{activeSessionId\} \/>/);
});

test("settings panel uses shared primitives, covers diagnostics/grants/blocklist, and stays <= 450 LOC", () => {
  const loc = settingsPanel.split(/\r?\n/).length;
  assert.ok(loc <= 450, `ComputerUseSettingsPanel.tsx is ${loc} LOC (expected <= 450)`);
  assert.match(settingsPanel, /<SettingsCard/);
  assert.match(settingsPanel, /<SettingsRow/);
  assert.match(settingsPanel, /<Badge/);
  assert.match(settingsPanel, /<Button/);
  assert.match(settingsPanel, /client\.getStatus\(/);
  assert.match(settingsPanel, /client\.requestGrant\(\)/);
  assert.match(settingsPanel, /client\.revokeGrant\(\{/);
  assert.match(settingsPanel, /role="alert"/);
  assert.match(settingsPanel, /role="status"/);
  assert.match(settingsPanel, /computerUse\.settings\.unsupportedHint/);
  assert.match(settingsPanel, /computerUse\.settings\.accessibility/);
  assert.match(settingsPanel, /computerUse\.settings\.screenRecording/);
  assert.match(settingsPanel, /computerUse\.settings\.forbiddenNotice/);
  assert.match(settingsPanel, /computerUse\.settings\.grantOpenedAccessibility/);
  assert.match(settingsPanel, /computerUse\.settings\.grantReady/);
  assert.match(settingsPanel, /computerUse\.settings\.helperIdentityHint/);
  assert.match(settingsPanel, /refresh:\s*true/);
  assert.match(settingsPage, /computerUse:\s*<IconMonitor/);
  assert.match(settingsPage, /tab === "computerUse" && <ComputerUseSettingsPanel \/>/);
  assert.match(settingsSearch, /id:\s*"computerUse"/);
});

test("ipc-computer-use opens macOS System Settings privacy pane when grant permissions are still missing", () => {
  assert.match(ipcModule, /Privacy_Accessibility/);
  assert.match(ipcModule, /Privacy_ScreenCapture/);
  assert.match(ipcModule, /openedSettings/);
  assert.match(ipcModule, /settingsPane/);
  assert.match(ipcModule, /shell\.openExternal/);
  assert.match(ipcModule, /refresh/);
});

test("i18n catalogs define matching English and Chinese Computer Use strings", () => {
  for (const catalog of [i18nEn, i18nZh]) {
    assert.match(catalog, /computerUse:\s*\{/);
    assert.match(catalog, /controlling:/);
    assert.match(catalog, /abort:/);
    assert.match(catalog, /diagnosticsTitle:/);
    assert.match(catalog, /grantsTitle:/);
    assert.match(catalog, /forbiddenTitle:/);
    assert.match(catalog, /unsupportedHint:/);
    assert.match(catalog, /passwordManagers:/);
  }
  assert.match(i18nZh, /一键中止/);
  assert.match(i18nZh, /不抢占当前焦点/);
  assert.match(i18nZh, /电脑控制/);
});

test("desktop runtime enforces per-bundle grants and never disables requireBundleGrant", async () => {
  const hostModule = await readFile(
    new URL("../electron/main/computer-use-host.ts", import.meta.url),
    "utf8",
  );
  const turnModule = await readFile(
    new URL("../electron/main/host-agent-turn.ts", import.meta.url),
    "utf8",
  );
  assert.match(hostModule, /requireBundleGrant:\s*true/);
  assert.doesNotMatch(hostModule, /requireBundleGrant:\s*false/);
  assert.match(turnModule, /"computerUse\.grantBundle"/);
  assert.match(turnModule, /"computerUse\.revokeGrant"/);
  assert.match(turnModule, /grantId:\s*grant\.id/);
});
