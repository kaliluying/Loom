/**
 * Panel bridge channel routing (`pluginBridge.invoke`) and browser-panel
 * method dispatch.
 */

import type { PluginActiveSession, PluginRevealViewInput } from "@loom/plugin-sdk";
import { apiError } from "./plugin-payloads.js";
import type { LoadedPlugin, PluginPanelBridgeContext } from "./plugin-runtime-types.js";

const PANEL_SKILL_CHANNELS = new Set([
  "skill.list",
  "skill.read",
  "skill.create",
  "skill.update",
  "skill.remove",
  "skill.setEnabled",
]);

export type PluginPanelHostApi = {
  ui: {
    showToast: (message: string, level?: "info" | "warn" | "error") => Promise<void>;
    notify: (input: { title: string; body?: string }) => Promise<void>;
    getNotificationPermission: () => Promise<unknown>;
    requestNotificationPermission: () => Promise<unknown>;
    showNativeNotification: (input: { title: string; body?: string }) => Promise<unknown>;
    closePanel: () => Promise<void>;
    revealView: (input?: PluginRevealViewInput) => Promise<void>;
  };
  fs: {
    readText: (pathFromRoot: string) => Promise<string>;
    stat: (pathFromRoot: string, grantId?: string) => Promise<unknown>;
    readRange: (
      pathFromRoot: string,
      byteOffset: number,
      length: number,
      grantId?: string,
    ) => Promise<unknown>;
    readPreview: (pathFromRoot: string) => Promise<unknown>;
    openDefault: (pathFromRoot: string) => Promise<void>;
    openInBrowser: (pathFromRoot: string) => Promise<void>;
    reveal: (pathFromRoot: string) => Promise<void>;
    writeText: (pathFromRoot: string, content: string) => Promise<void>;
    glob: (pattern: string) => Promise<unknown>;
    list: (pathFromRoot: string) => Promise<unknown>;
    requestDirectory: () => Promise<unknown>;
  };
  clipboard: {
    readText: () => Promise<string>;
    writeText: (text: string) => Promise<void>;
    getHistory: () => Promise<unknown>;
  };
  shell: {
    openExternal: (url: string) => Promise<void>;
  };
  net: {
    getCapabilities: () => Promise<unknown>;
    fetch: (input: {
      url: string;
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      timeoutMs?: number;
      redirect?: unknown;
    }) => Promise<unknown>;
  };
  plugin: {
    getSettings: () => Promise<Record<string, unknown>>;
  };
  app: {
    getAppearance: () => Promise<unknown>;
    setTheme: (themeId: string) => Promise<void>;
  };
  themes: {
    upsert: (input: {
      id: string;
      label: string;
      base: "light" | "dark";
      css: string;
    }) => Promise<void>;
    remove: (themeId: string) => Promise<void>;
    list: () => Promise<unknown>;
    setVariables: (themeId: string, values: Record<string, number | string>) => Promise<void>;
  };
  workspace: {
    get: () => Promise<unknown>;
  };
  browser: {
    navigate: (input?: { url?: string; path?: string }) => Promise<unknown>;
    action: (input: "back" | "forward" | "reload" | "stop" | { action?: string }) => void;
    setBounds: (hole: unknown) => unknown;
    setVisible: (input: boolean | { visible?: boolean }) => void;
    getState: () => unknown;
    openExternal: () => void;
    snapshot: () => Promise<unknown>;
    screenshot: (input?: { fullPage?: boolean }) => Promise<unknown>;
    click: (input: string | { uid?: string }) => Promise<void>;
    fill: (input: string | { uid?: string; text?: string }, textArg?: string) => Promise<void>;
    evaluate: (input: string | { expression?: string }) => Promise<unknown>;
    setElementPicker: (input: { armed?: boolean }) => Promise<void>;
    console: (input?: number | { limit?: number }) => unknown;
    cdp: (
      input: string | { method?: string; params?: unknown },
      paramsArg?: unknown,
    ) => Promise<unknown>;
  };
};

export type PluginPanelBridgeDeps = {
  getLoaded: (pluginId: string) => LoadedPlugin | undefined;
  sendToChild: (
    loaded: LoadedPlugin,
    message: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  assertPermission: (loaded: LoadedPlugin, perm: string) => void;
  dispatchHostCall: (loaded: LoadedPlugin, api: string, args: unknown[]) => Promise<unknown>;
  readActiveSession: (loaded: LoadedPlugin) => Promise<PluginActiveSession | null>;
  registerDroppedFile: (
    loaded: LoadedPlugin,
    requestPath: string,
    droppedPath?: string,
  ) => { grantId: string };
  hostApi: (
    loaded: LoadedPlugin,
    browserContext?: { sessionId: string; tabId: string },
  ) => PluginPanelHostApi;
};

async function invokePanelBrowser(
  deps: PluginPanelBridgeDeps,
  loaded: LoadedPlugin,
  method: string,
  payload?: Record<string, unknown>,
): Promise<unknown> {
  deps.assertPermission(loaded, "browser.cdp");
  const context =
    loaded.manifest.id === "pi.browser" &&
    typeof payload?.sessionId === "string" &&
    typeof payload?.tabId === "string"
      ? { sessionId: payload.sessionId, tabId: payload.tabId }
      : undefined;
  const api = deps.hostApi(loaded, context).browser;
  switch (method) {
    case "navigate":
      return api.navigate({
        url: payload?.url != null ? String(payload.url) : undefined,
        path: payload?.path != null ? String(payload.path) : undefined,
      });
    case "action": {
      const action = String(payload?.action ?? "");
      if (
        action === "back" ||
        action === "forward" ||
        action === "reload" ||
        action === "stop"
      ) {
        api.action(action);
      }
      return { ok: true };
    }
    case "setBounds":
      return api.setBounds(payload);
    case "setVisible":
      api.setVisible(payload?.visible === true);
      return { ok: true };
    case "getState":
      return api.getState();
    case "openExternal":
      api.openExternal();
      return { ok: true };
    case "snapshot":
      return api.snapshot();
    case "screenshot":
      return api.screenshot({ fullPage: payload?.fullPage === true });
    case "click":
      await api.click(String(payload?.uid ?? ""));
      return { ok: true };
    case "fill":
      await api.fill(String(payload?.uid ?? ""), String(payload?.text ?? ""));
      return { ok: true };
    case "evaluate":
      return api.evaluate(String(payload?.expression ?? ""));
    case "setElementPicker":
      await api.setElementPicker({ armed: payload?.armed === true });
      return { ok: true };
    case "console":
      return api.console(
        typeof payload?.limit === "number" ? payload.limit : undefined,
      );
    case "cdp":
      return api.cdp(String(payload?.method ?? ""), payload?.params);
    default:
      throw apiError("UNSUPPORTED", `host api not available: browser.${method}`);
  }
}

export async function invokePluginPanelBridge(
  deps: PluginPanelBridgeDeps,
  pluginId: string,
  channel: string,
  payload?: Record<string, unknown>,
  context?: PluginPanelBridgeContext,
  timeoutMs: number = 30_000,
): Promise<unknown> {
  const loaded = deps.getLoaded(pluginId);
  if (!loaded) throw apiError("NOT_FOUND", `plugin not loaded: ${pluginId}`);
  if (PANEL_SKILL_CHANNELS.has(channel)) {
    return deps.sendToChild(
      loaded,
      {
        t: "call",
        method: "panel.invoke",
        payload: { channel, payload: payload ?? {} },
      },
      timeoutMs,
    );
  }
  const api = deps.hostApi(loaded);
  switch (channel) {
    case "ui.showToast": {
      const level = payload?.level;
      const toastLevel = level === "info" || level === "warn" || level === "error" ? level : undefined;
      await api.ui.showToast(String(payload?.message ?? ""), toastLevel);
      return { ok: true };
    }
    case "ui.notify":
      await api.ui.notify({
        title: String(payload?.title ?? "Plugin"),
        body: payload?.body ? String(payload.body) : undefined,
      });
      return { ok: true };
    case "ui.getNotificationPermission":
      return api.ui.getNotificationPermission();
    case "ui.requestNotificationPermission":
      return api.ui.requestNotificationPermission();
    case "ui.showNativeNotification":
      return api.ui.showNativeNotification({
        title: String(payload?.title ?? "Plugin"),
        body: payload?.body ? String(payload.body) : undefined,
      });
    case "ui.closePanel":
      await api.ui.closePanel();
      return { ok: true };
    case "ui.revealView":
      await api.ui.revealView(payload as PluginRevealViewInput);
      return { ok: true };
    case "session.getActive":
      // A docked view follows the user's selection the same way a plugin
      // process does, and reads the same snapshot.
      return deps.readActiveSession(loaded);
    case "fs.readText":
      return api.fs.readText(String(payload?.path ?? ""));
    case "fs.stat":
      return api.fs.stat(
        String(payload?.path ?? ""),
        typeof payload?.grantId === "string" ? payload.grantId : undefined,
      );
    case "fs.readRange":
      return api.fs.readRange(
        String(payload?.path ?? ""),
        Number(payload?.byteOffset),
        Number(payload?.length),
        typeof payload?.grantId === "string" ? payload.grantId : undefined,
      );
    case "fs.registerDropped":
      return deps.registerDroppedFile(
        loaded,
        String(payload?.path ?? ""),
        context?.droppedPath,
      );
    case "fs.readPreview":
      return api.fs.readPreview(String(payload?.path ?? ""));
    case "fs.openDefault":
      await api.fs.openDefault(String(payload?.path ?? ""));
      return { ok: true };
    case "fs.openInBrowser":
      await api.fs.openInBrowser(String(payload?.path ?? ""));
      return { ok: true };
    case "fs.reveal":
      await api.fs.reveal(String(payload?.path ?? ""));
      return { ok: true };
    case "fs.writeText":
      await api.fs.writeText(String(payload?.path ?? ""), String(payload?.content ?? ""));
      return { ok: true };
    case "fs.glob":
      return api.fs.glob(String(payload?.pattern ?? "*"));
    case "fs.list":
      return api.fs.list(String(payload?.path ?? ""));
    // Deleting is not reachable from a panel; choosing a directory is, and
    // has to be, because a "pick a folder" button is panel UI by nature.
    case "fs.requestDirectory":
      return api.fs.requestDirectory();
    case "clipboard.readText":
      return api.clipboard.readText();
    case "clipboard.writeText":
      await api.clipboard.writeText(String(payload?.text ?? ""));
      return { ok: true };
    case "clipboard.getHistory":
      return api.clipboard.getHistory();
    case "shell.openExternal":
      await api.shell.openExternal(String(payload?.url ?? ""));
      return { ok: true };
    case "net.getCapabilities":
      return api.net.getCapabilities();
    case "net.fetch":
      return api.net.fetch({
        url: String(payload?.url ?? ""),
        method: payload?.method ? String(payload.method) : undefined,
        headers: (payload?.headers as Record<string, string> | undefined) ?? undefined,
        body: payload?.body ? String(payload.body) : undefined,
        timeoutMs: typeof payload?.timeoutMs === "number" ? payload.timeoutMs : undefined,
        redirect: payload?.redirect,
      });
    case "plugin.getSettings":
      return api.plugin.getSettings();
    case "app.getAppearance":
      return api.app.getAppearance();
    case "app.setTheme":
      await api.app.setTheme(String(payload?.themeId ?? ""));
      return { ok: true };
    case "themes.upsert":
      await api.themes.upsert({
        id: String(payload?.id ?? ""),
        label: String(payload?.label ?? ""),
        base: payload?.base === "light" ? "light" : "dark",
        css: String(payload?.css ?? ""),
      });
      return { ok: true };
    case "themes.remove":
      await api.themes.remove(String(payload?.themeId ?? payload?.id ?? ""));
      return { ok: true };
    case "themes.list":
      return api.themes.list();
    case "themes.setVariables":
      await api.themes.setVariables(
        String(payload?.themeId ?? ""),
        (payload?.values as Record<string, number | string> | undefined) ?? {},
      );
      return { ok: true };
    case "workspace.get":
      return api.workspace.get();
    case "models.list":
      deps.assertPermission(loaded, "models.list");
      return deps.dispatchHostCall(loaded, "models.list", []);
    case "browser.navigate":
      return invokePanelBrowser(deps, loaded, "navigate", payload);
    case "browser.action":
      return invokePanelBrowser(deps, loaded, "action", payload);
    case "browser.setBounds":
      return invokePanelBrowser(deps, loaded, "setBounds", payload);
    case "browser.setVisible":
      return invokePanelBrowser(deps, loaded, "setVisible", payload);
    case "browser.getState":
      return invokePanelBrowser(deps, loaded, "getState", payload);
    case "browser.openExternal":
      return invokePanelBrowser(deps, loaded, "openExternal", payload);
    case "browser.snapshot":
      return invokePanelBrowser(deps, loaded, "snapshot", payload);
    case "browser.screenshot":
      return invokePanelBrowser(deps, loaded, "screenshot", payload);
    case "browser.click":
      return invokePanelBrowser(deps, loaded, "click", payload);
    case "browser.fill":
      return invokePanelBrowser(deps, loaded, "fill", payload);
    case "browser.evaluate":
      return invokePanelBrowser(deps, loaded, "evaluate", payload);
    case "browser.setElementPicker":
      return invokePanelBrowser(deps, loaded, "setElementPicker", payload);
    case "browser.console":
      return invokePanelBrowser(deps, loaded, "console", payload);
    case "browser.cdp":
      return invokePanelBrowser(deps, loaded, "cdp", payload);
    default:
      // The panel is the plugin's own UI: any channel the host does not
      // implement itself is forwarded to the plugin's onPanelInvoke so
      // plugins can define their own panel↔main-process channels
      // (e.g. the domain manager's "domain.sync" data bridge).
      return deps.sendToChild(
        loaded,
        {
          t: "call",
          method: "panel.invoke",
          payload: { channel, payload: payload ?? {} },
        },
        timeoutMs,
      );
  }
}
