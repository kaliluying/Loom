import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { DEFAULT_COMPUTER_USE_FORBIDDEN_CATEGORIES, IPC } from "@loom/shared";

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

test("registerComputerUseIpc enforces privacy URL allowlist, handles openExternal rejection, and skips openExternal off darwin", async () => {
  const file = new URL("../electron/main/ipc-computer-use.ts", import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const mod = { exports: {} };
  const openedFallback = [];
  new Function("require", "exports", "module", outputText)(
    (id) => {
      if (id === "electron") {
        return { shell: { openExternal: async (url) => { openedFallback.push(url); } } };
      }
      if (id === "@loom/shared") {
        return { DEFAULT_COMPUTER_USE_FORBIDDEN_CATEGORIES, IPC };
      }
      throw new Error(`unexpected dependency: ${id}`);
    },
    mod.exports,
    mod,
  );
  const { registerComputerUseIpc } = mod.exports;

  function setupHarness({ platform, grantResult, openExternal }) {
    const handlers = new Map();
    const rpcCalls = [];
    registerComputerUseIpc({
      registrar: {
        handle: (channel, fn) => handlers.set(channel, fn),
        handleWithEvent: (channel, fn) => handlers.set(channel, fn),
        assertMainWindowSender: () => {},
      },
      getClient: () => ({
        executeDesktopRpc: async (method, params) => {
          rpcCalls.push({ method, params });
          if (method === "computerUse.requestGrant") return grantResult;
          if (method === "computerUse.getStatus") {
            return {
              supported: platform === "darwin",
              platform,
              accessibility: false,
              screenRecording: false,
              helperPath: "/fake/LoomComputerUse",
              helperAvailable: true,
              grants: [],
              forbiddenCategories: [],
            };
          }
          return {};
        },
      }),
      platform,
      openExternal,
    });
    return { handlers, rpcCalls };
  }

  // 1. Missing Accessibility opens Privacy_Accessibility and sends openSettings: false to Host.
  const openedAx = [];
  const axHarness = setupHarness({
    platform: "darwin",
    grantResult: { prompted: true, accessibility: false, screenRecording: false },
    openExternal: async (url) => { openedAx.push(url); },
  });
  const axRes = await axHarness.handlers.get(IPC.invoke.computerUseRequestGrant)();
  assert.deepEqual(axHarness.rpcCalls, [
    { method: "computerUse.requestGrant", params: { openSettings: false } },
  ]);
  assert.deepEqual(openedAx, [
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  ]);
  assert.equal(axRes.openedSettings, true);
  assert.equal(axRes.settingsPane, "accessibility");

  // 2. Missing only Screen Recording opens Privacy_ScreenCapture.
  const openedSc = [];
  const scHarness = setupHarness({
    platform: "darwin",
    grantResult: { prompted: true, accessibility: true, screenRecording: false },
    openExternal: async (url) => { openedSc.push(url); },
  });
  const scRes = await scHarness.handlers.get(IPC.invoke.computerUseRequestGrant)();
  assert.deepEqual(openedSc, [
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  ]);
  assert.equal(scRes.openedSettings, true);
  assert.equal(scRes.settingsPane, "screenRecording");

  // 3. openExternal rejection returns openedSettings: false with error instead of throwing.
  const failHarness = setupHarness({
    platform: "darwin",
    grantResult: { prompted: true, accessibility: false, screenRecording: true },
    openExternal: async () => { throw new Error("openExternal blocked"); },
  });
  const failRes = await failHarness.handlers.get(IPC.invoke.computerUseRequestGrant)();
  assert.equal(failRes.openedSettings, false);
  assert.equal(failRes.settingsPane, "accessibility");
  assert.equal(failRes.error, "openExternal blocked");

  // 4. Non-darwin skips openExternal entirely and forwards refresh flag on getStatus.
  const openedLinux = [];
  const linuxHarness = setupHarness({
    platform: "linux",
    grantResult: { prompted: false, accessibility: false, screenRecording: false },
    openExternal: async (url) => { openedLinux.push(url); },
  });
  const linuxRes = await linuxHarness.handlers.get(IPC.invoke.computerUseRequestGrant)();
  assert.deepEqual(openedLinux, []);
  assert.equal(linuxRes.openedSettings, undefined);

  const statusRes = await linuxHarness.handlers.get(IPC.invoke.computerUseGetStatus)({
    sessionId: "s-1",
    refresh: true,
  });
  assert.deepEqual(linuxHarness.rpcCalls.at(-1), {
    method: "computerUse.getStatus",
    params: { sessionId: "s-1", refresh: true },
  });
  assert.equal(statusRes.forbiddenCategories.length, 4);
  assert.deepEqual(openedFallback, []);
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
  assert.match(hostModule, /readComputerUseBundleId/);
  assert.match(turnModule, /"computerUse\.listApps"/);
  assert.match(turnModule, /"computerUse\.grantBundle"/);
  assert.match(turnModule, /"computerUse\.revokeGrant"/);
  assert.match(turnModule, /isForbiddenComputerTarget/);
  assert.match(turnModule, /readComputerUseBundleId/);
  assert.match(turnModule, /grantId:\s*grant\.id/);
});

test("registerComputerUseIpc supports manual grantBundle and listApps with normalization", async () => {
  const file = new URL("../electron/main/ipc-computer-use.ts", import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const mod = { exports: {} };
  const shared = await import("@loom/shared");
  new Function("require", "exports", "module", outputText)(
    (id) => {
      if (id === "electron") return { shell: { openExternal: async () => {} } };
      if (id === "@loom/shared") return shared;
      throw new Error(`unexpected dependency: ${id}`);
    },
    mod.exports,
    mod,
  );
  const { registerComputerUseIpc } = mod.exports;
  const handlers = new Map();
  const rpcCalls = [];
  registerComputerUseIpc({
    registrar: {
      handle: (channel, fn) => handlers.set(channel, fn),
      handleWithEvent: (channel, fn) => handlers.set(channel, fn),
      assertMainWindowSender: () => {},
    },
    getClient: () => ({
      executeDesktopRpc: async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === "computerUse.listApps") {
          return { apps: [{ name: "Shadowrocket", bundleId: "com.liguangming.shadowrocket", pid: 1234 }] };
        }
        if (method === "computerUse.grantBundle") {
          return { id: "grant-1", bundleId: params.bundleId, capability: params.capability, grantedAt: 1 };
        }
        return {};
      },
    }),
    platform: "darwin",
    openExternal: async () => {},
  });

  const apps = await handlers.get(IPC.invoke.computerUseListApps)();
  assert.equal(apps.apps.length, 1);
  assert.equal(apps.apps[0].bundleId, "com.liguangming.shadowrocket");

  const grant = await handlers.get(IPC.invoke.computerUseGrantBundle)({
    bundleId: "  COM.Liguangming.Shadowrocket  ",
    appName: "Shadowrocket",
  });
  assert.equal(grant.bundleId, "com.liguangming.shadowrocket");
  assert.deepEqual(rpcCalls.at(-1), {
    method: "computerUse.grantBundle",
    params: {
      bundleId: "com.liguangming.shadowrocket",
      capability: "computer.act",
      appName: "Shadowrocket",
    },
  });

  await assert.rejects(
    () => handlers.get(IPC.invoke.computerUseGrantBundle)({ bundleId: "   " }),
    /bundleId is required/i,
  );
});

test("HostAgentTurn resolves pid -> bundleId in auto and ask modes and blocks forbidden targets before prompting", async () => {
  const file = new URL("../electron/main/host-agent-turn.ts", import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const shared = await import("@loom/shared");
  const policyFile = new URL("../electron/main/tool-permission-policy.ts", import.meta.url);
  const policyOut = ts.transpileModule(readFileSync(policyFile, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: policyFile.pathname,
  }).outputText;
  const policyMod = { exports: {} };
  new Function("require", "exports", "module", policyOut)(() => { throw new Error("unexpected"); }, policyMod.exports, policyMod);

  const mod = { exports: {} };
  new Function("require", "exports", "module", outputText)(
    (id) => {
      if (id === "node:crypto") return { randomUUID: () => "req-1" };
      if (id === "@loom/shared") return shared;
      if (id === "./local-host-agent.ts") return { LocalHostAgent: class {} };
      if (id === "./tool-permission-policy.ts") return policyMod.exports;
      if (id === "./coded-error.ts") return { errorCodeOf: () => "", errorDetailsOf: () => "" };
      if (id === "./local-host-client.ts") return { readHostSessionConfiguration: () => ({}) };
      throw new Error(`unexpected dependency: ${id}`);
    },
    mod.exports,
    mod,
  );
  const { HostAgentTurn } = mod.exports;

  const rpcCalls = [];
  const emitted = [];
  const turn = new HostAgentTurn({
    client: {
      getSession: async (id) => ({ id, projectRoot: "/tmp/p", permissionMode: "auto" }),
      getState: async () => undefined,
      getSettings: async () => ({ defaultPermissionMode: "auto" }),
      executeDesktopRpc: async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === "computerUse.resolveTargetBundle") {
          if (params.pid === 1234) {
            return { bundleId: "com.liguangming.shadowrocket", name: "Shadowrocket", forbidden: false };
          }
          if (params.pid === 426) {
            return { bundleId: "com.apple.dock", name: "Dock", forbidden: true };
          }
          if (params.pid === 432) {
            return { bundleId: "com.apple.finder", name: "Finder", forbidden: false };
          }
          return { bundleId: null, forbidden: false };
        }
        if (method === "computerUse.listApps") {
          return {
            apps: [{ name: "Shadowrocket", bundleId: "com.Liguangming.Shadowrocket", pid: 1234 }],
          };
        }
        if (method === "computerUse.grantBundle") {
          return { id: "g-auto-1", bundleId: params.bundleId, capability: params.capability, grantedAt: 1 };
        }
        return { revoked: true };
      },
    },
    agent: { dispose: async () => {} },
    emit: (event) => emitted.push(event),
  });

  // 1. auto mode + pid-only resolves bundleId, grants, and returns allow-once revoker.
  const release = await turn.confirmTool({
    toolName: "ComputerClick",
    sessionId: "s-1",
    turnId: "t-1",
    toolCallId: "tc-1",
    args: { pid: 1234, ref: "e7" },
    signal: new AbortController().signal,
    permissionScope: "auto",
  });
  assert.equal(typeof release, "function");
  assert.equal(emitted.length, 0, "auto mode must not emit permission prompt for non-forbidden app");
  assert.deepEqual(rpcCalls[0], { method: "computerUse.resolveTargetBundle", params: { pid: 1234 } });
  assert.deepEqual(rpcCalls[1], {
    method: "computerUse.grantBundle",
    params: {
      sessionId: "s-1",
      bundleId: "com.liguangming.shadowrocket",
      appName: "Shadowrocket",
      capability: "computer.act",
    },
  });
  await release();
  assert.deepEqual(rpcCalls[2], {
    method: "computerUse.revokeGrant",
    params: {
      bundleId: "com.liguangming.shadowrocket",
      capability: "computer.act",
      grantId: "g-auto-1",
    },
  });

  // 2. Forbidden target is hard-blocked before any prompt or grant even in auto mode.
  rpcCalls.length = 0;
  emitted.length = 0;
  await assert.rejects(
    () =>
      turn.confirmTool({
        toolName: "ComputerClick",
        sessionId: "s-1",
        turnId: "t-1",
        toolCallId: "tc-2",
        args: { bundleId: "COM.APPLE.SystemPreferences", x: 1, y: 1 },
        signal: new AbortController().signal,
        permissionScope: "auto",
      }),
    (err) => err?.errorCode === "forbidden_target",
  );
  assert.equal(emitted.length, 0);
  assert.equal(rpcCalls.length, 0);

  // 2b. BUG-4: dockPidOnly fails closed in HostAgentTurn.confirmTool() in both auto and ask modes.
  for (const mode of ["auto", "ask"]) {
    rpcCalls.length = 0;
    emitted.length = 0;
    await assert.rejects(
      () =>
        turn.confirmTool({
          toolName: "ComputerAppState",
          sessionId: "s-1",
          turnId: "t-dock",
          toolCallId: `tc-dock-${mode}`,
          args: { pid: 426 },
          signal: new AbortController().signal,
          permissionScope: mode,
        }),
      (err) => err?.code === 7 && (err?.errorCode === "unresolved_target" || err?.errorCode === "forbidden_target"),
    );
    assert.equal(emitted.length, 0, `${mode} mode must reject unknown/forbidden pid before prompting`);
  }

  // 2c. BUG-4: spoofed (bundleId, pid) pairs are rejected BEFORE prompting/granting in both auto and ask modes.
  for (const mode of ["auto", "ask"]) {
    rpcCalls.length = 0;
    emitted.length = 0;
    await assert.rejects(
      () =>
        turn.confirmTool({
          toolName: "ComputerClick",
          sessionId: "s-1",
          turnId: "t-spoof-finder",
          toolCallId: `tc-spoof-finder-${mode}`,
          args: { bundleId: "com.apple.calculator", pid: 432, x: 1, y: 1 },
          signal: new AbortController().signal,
          permissionScope: mode,
        }),
      (err) => err?.code === 3 && err?.errorCode === "invalid_arg",
    );
    assert.equal(emitted.length, 0, `${mode} mode must reject spoofed Finder pid before prompting`);
    assert.deepEqual(rpcCalls, [{ method: "computerUse.resolveTargetBundle", params: { pid: 432 } }]);

    rpcCalls.length = 0;
    emitted.length = 0;
    await assert.rejects(
      () =>
        turn.confirmTool({
          toolName: "ComputerClick",
          sessionId: "s-1",
          turnId: "t-spoof-dock",
          toolCallId: `tc-spoof-dock-${mode}`,
          args: { bundleId: "com.apple.calculator", pid: 426, x: 1, y: 1 },
          signal: new AbortController().signal,
          permissionScope: mode,
        }),
      (err) => err?.code === 7 && err?.errorCode === "forbidden_target",
    );
    assert.equal(emitted.length, 0, `${mode} mode must reject spoofed Dock pid before prompting`);
    assert.deepEqual(rpcCalls, [{ method: "computerUse.resolveTargetBundle", params: { pid: 426 } }]);
  }

  // 3. ask mode + pid-only emits prompt enriched with resolved bundleId & appName, allow-session persists grant.
  rpcCalls.length = 0;
  emitted.length = 0;
  const askPromise = turn.confirmTool({
    toolName: "ComputerTypeText",
    sessionId: "s-1",
    turnId: "t-2",
    toolCallId: "tc-3",
    args: { pid: 1234, text: "hi" },
    signal: new AbortController().signal,
    permissionScope: "ask",
  });
  await new Promise((res) => setTimeout(res, 10));
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].event.type, "tool_permission_request");
  assert.equal(emitted[0].event.request.argsPreview.bundleId, "com.liguangming.shadowrocket");
  assert.equal(emitted[0].event.request.argsPreview.appName, "Shadowrocket");
  turn.pending.get("req-1").settle("allow-session");
  const askRelease = await askPromise;
  assert.equal(askRelease, undefined, "allow-session grant must persist without auto-revoke");
  assert.deepEqual(rpcCalls.at(-1), {
    method: "computerUse.grantBundle",
    params: {
      sessionId: "s-1",
      bundleId: "com.liguangming.shadowrocket",
      appName: "Shadowrocket",
      capability: "computer.act",
    },
  });

  // 4. BUG-6: allow-session on ComputerClick/ComputerTypeText for the same bundleId covers other act tools,
  // but cross-app still prompts and ComputerGrant is not covered.
  emitted.length = 0;
  const sameAppDifferentTool = await turn.confirmTool({
    toolName: "ComputerPressKey",
    sessionId: "s-1",
    turnId: "t-3",
    toolCallId: "tc-4",
    args: { bundleId: "com.liguangming.shadowrocket", key: "return" },
    signal: new AbortController().signal,
    permissionScope: "ask",
  });
  assert.equal(sameAppDifferentTool, undefined);
  assert.equal(emitted.length, 0, "allow-session on same bundleId should cover other computer.act tools");

  const crossAppPromise = turn.confirmTool({
    toolName: "ComputerClick",
    sessionId: "s-1",
    turnId: "t-4",
    toolCallId: "tc-5",
    args: { bundleId: "com.apple.calculator", x: 1, y: 1 },
    signal: new AbortController().signal,
    permissionScope: "ask",
  });
  await new Promise((res) => setTimeout(res, 10));
  assert.equal(emitted.length, 1, "cross-app call must still prompt");
  turn.pending.get("req-1").settle("deny");
  await assert.rejects(() => crossAppPromise, /permission denied/);
});

test("settings panel includes manual app grant form, clears stale runningApps, keeps input on failure, and ships CSS rules", async () => {
  const grantForm = await readFile(
    new URL("../src/components/settings/ComputerUseGrantForm.tsx", import.meta.url),
    "utf8",
  );
  const overlaysCss = await readFile(
    new URL("../src/styles/overlays.css", import.meta.url),
    "utf8",
  );
  assert.match(settingsPanel, /ComputerUseGrantForm/);
  assert.match(settingsPanel, /client\.grantBundle/);
  assert.match(settingsPanel, /setRunningApps\(\[\]\)/);
  assert.match(settingsPanel, /return false;/);
  assert.match(settingsPanel, /return true;/);
  assert.match(grantForm, /if \(ok !== false\)/);
  assert.match(overlaysCss, /\.cu-settings-grant-form\s*\{/);
  assert.match(overlaysCss, /\.cu-settings-select,\s*\.cu-settings-input\s*\{/);
  assert.match(apiClient, /IPC\.invoke\.computerUseGrantBundle/);
  assert.match(apiClient, /IPC\.invoke\.computerUseListApps/);
  for (const catalog of [i18nEn, i18nZh]) {
    assert.match(catalog, /addGrantTitle:/);
    assert.match(catalog, /addGrant:/);
    assert.match(catalog, /grantAdded:/);
  }
});
