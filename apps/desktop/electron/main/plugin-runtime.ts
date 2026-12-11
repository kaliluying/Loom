import {
  readFileSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  realpathSync,
  statSync,
  rmSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { pluginNetFetch, parseFetchRedirect } from "./plugin-net-fetch";
import type { LoadedSkillDocument } from "./skill-document";
import { getModuleDirectory } from "./module-path";
import {
  busTopicAllowed,
  isNetSocketUrlAllowedWithGrant,
  isNetUrlAllowedWithGrant,
  isValidBusTopic,
  isValidBusTopicPattern,
  matchesBusTopic,
  parseNetDomains,
  parseSkillFrontmatter,
  pluginMcpToolKey,
  pluginSkillId,
  pluginToolName,
  resolveFsAccess,
  resolveMcpRefs,
  skillIdFromPath,
  resolvePluginLocalizedString,
  validateManifest,
  validateMcpServer,
  type PluginFsPolicy,
  type PluginManifest,
  type PluginNativeNotificationInput,
  type PluginNetEgressGrant,
  type PluginProviderOAuthRequest,
  type PluginProviderContrib,
  type PluginRevealViewInput,
  type PluginServiceContrib,
  type PluginComposerTransformInput,
  type PluginComposerSuggestInput,
  type PluginComposerSuggestResult,
  type PluginComposerClearSuggestionInput,
  type PluginSkillContrib,
} from "@loom/plugin-sdk";
import type {
  PluginRendererDescriptor,
  PluginServiceStatus,
  PluginSettingDefinition,
  PluginComposerTransformMeta,
} from "@loom/shared";
import { pluginChildEnv } from "./child-process-env";
import { desktopDataDir } from "./data-paths";
import { McpServerClient } from "./plugin-mcp";
import { PluginToolInvocations, type PluginToolInvocation } from "./plugin-tool-invocations";
import { McpCallRegistry } from "./mcp-call-registry";
import {
  RendererCallRelay,
  rendererDescriptorFor,
  resolveRendererSourcePath,
} from "./plugin-renderer-extension";
import { DevPluginWatcher, type DevPluginWatcherDeps } from "./plugin-watcher";
import { parseAllowedExternalUrl } from "./safe-open-external";
import type { McpControlInvokeInput } from "./mcp-control";
import type { PluginSocketEvent } from "./plugin-websocket";
import {
  PluginShortcutError,
  type PluginShortcutEntry,
} from "./plugin-shortcut-registry";
import { repairImportedExtensionWrapper } from "./imported-plugin-wrapper";
import {
  migrateLegacyPromptEnhancementSettings,
  PROMPT_ENHANCEMENT_PLUGIN_ID,
} from "./plugin-prompt-enhancement-migration";
import { PluginFsHost } from "./plugin-fs-host.js";
import { PluginFsPolicyEngine } from "./plugin-fs-policy.js";
import { dispatchPluginHostCall } from "./plugin-host-dispatch.js";
import { invokePluginPanelBridge } from "./plugin-panel-bridge.js";
import { PluginSessionCompleteHost } from "./plugin-session-complete.js";
import { PluginThemeRegistry } from "./plugin-theme-registry.js";

export type {
  RegisteredCommand,
  RegisteredPluginTool,
  RegisteredAgentExtension,
  RegisteredPluginSkill,
  RegisteredPluginTheme,
  PluginPanelRequest,
  PluginPanelBridgeContext,
  PluginProcessHandle,
  PluginProcessSpawner,
  PluginFsConsentRequest,
  PluginFsConsentAnswer,
  PluginDesktopConsentRequest,
  PluginHostServices,
  PluginOAuthProvider,
} from "./plugin-runtime-types.js";
import type {
  LoadedPlugin,
  RegisteredCommand,
  RegisteredPluginTool,
  RegisteredAgentExtension,
  RegisteredPluginSkill,
  RegisteredPluginTheme,
  RegisteredSpeechAdapter,
  PluginPanelBridgeContext,
  PluginProcessSpawner,
  PluginHostServices,
  PluginOAuthProvider,
} from "./plugin-runtime-types.js";
import {
  MAX_SESSION_ID_CHARS,
  apiError,
  type PluginApiError,
  pluginCallErrorCode,
  composerSuggestionText,
  composerSuggestionTtl,
  parseSpeechAdapterReply,
} from "./plugin-payloads.js";
import {
  THEME_VARIABLES_SETTINGS_KEY,
  serviceStateKey,
  busSubscribeAllowed,
  readDeclaredAccess,
  widenedFsScope,
  readDevPluginDeclaration,
  resolveInsidePlugin,
} from "./plugin-paths.js";
import { childExitHex, childExitLabel, childExitUnsigned, netFetchAuditEntry, rateWindowExceeded } from "./plugin-host-notes.js";
import { validatePluginSettingValue } from "./plugin-settings.js";
export { MAX_DELETES_PER_WINDOW } from "./plugin-fs-policy.js";
export { readDevPluginDeclaration, resolveInsidePlugin, widenedFsScope } from "./plugin-paths.js";

const HOST_API_ALLOWLIST = new Set([
  "app.getVersion",
  "app.getLocale",
  "app.getAppearance",
  "app.setTheme",
  "themes.upsert",
  "themes.remove",
  "themes.list",
  "themes.setVariables",
  "plugin.getSettings",
  "plugin.setSettings",
  "plugin.getDataPath",
  "ui.revealView",
  "composer.suggest",
  "composer.clearSuggestion",
  "ui.openPanel",
  "ui.closePanel",
  "ui.showToast",
  "ui.notify",
  "ui.getNotificationPermission",
  "ui.requestNotificationPermission",
  "ui.showNativeNotification",
  "desktop.listOperations",
  "desktop.invoke",
  "workspace.get",
  "fs.readText",
  "fs.stat",
  "fs.readRange",
  "fs.readPreview",
  "fs.openDefault",
  "fs.openInBrowser",
  "fs.reveal",
  "fs.writeText",
  "fs.glob",
  "fs.list",
  "fs.remove",
  "fs.requestDirectory",
  "clipboard.readText",
  "clipboard.writeText",
  "clipboard.getHistory",
  "shell.openExternal",
  "net.fetch",
  "net.getCapabilities",
  "bus.publish",
  "bus.subscribe",
  "bus.unsubscribe",
  "browser.reveal",
  "browser.navigate",
  "browser.action",
  "browser.setBounds",
  "browser.setVisible",
  "browser.getState",
  "browser.openExternal",
  "browser.snapshot",
  "browser.screenshot",
  "browser.click",
  "browser.fill",
  "browser.evaluate",
  "browser.setElementPicker",
  "browser.console",
  "net.websocket.connect",
  "net.websocket.send",
  "net.websocket.close",
  "audio.getInputDevices",
  "audio.openInput",
  "audio.closeInput",
  "audio.getCaptureState",
  "audio.onInputFrame",
  "audio.offInputFrame",
  "audio.openOutput",
  "audio.writeOutput",
  "audio.stopOutput",
  "audio.closeOutput",
  "browser.cdp",
  "models.list",
  "session.getActive",
  "session.getLlmContext",
  "session.getAutoTitleContext",
  "session.setAutoTitle",
  "session.list",
  "session.get",
  "session.listMessages",
  "session.import",
  "session.importBatch",
  "session.rename",
  "session.delete",
  "migration.requestExternalScanConsent",
  "migration.importProviders",
  "migration.importMcpServers",
  "migration.importSkills",
  "usage.listTurns",
  "agent.complete",
  "providers.oauth.prompt",
  "providers.oauth.notify",
  "keyboard.registerGlobalShortcut",
  "keyboard.unregisterGlobalShortcut",
  "keyboard.listGlobalShortcuts",
]);

/** Load must finish (module eval + onLoad) inside this budget. */
const PLUGIN_LOAD_TIMEOUT_MS = 15_000;
/** Lifecycle hooks time out per spec 05 §3. */
const PLUGIN_HOOK_TIMEOUT_MS = 5_000;
/**
 * The unload hook gets a shorter budget on quit than it does on an explicit
 * unload: the user has asked the app to close, and no plugin's cleanup is worth
 * holding that window open for the full hook timeout.
 */
const PLUGIN_SHUTDOWN_HOOK_TIMEOUT_MS = 1_500;
/** Ceiling for tearing every plugin down, however many are loaded. */
const PLUGIN_DISPOSE_ALL_TIMEOUT_MS = 3_000;
/** Command palette invocations are user-facing; fail fast. */
const PLUGIN_COMMAND_TIMEOUT_MS = 30_000;
/** Kept under the Python Host's 120s tool budget so the plugin-side error wins. */
const PLUGIN_TOOL_TIMEOUT_MS = 110_000;
/** User-invoked Composer transforms share the bounded plugin tool budget. */
const PLUGIN_COMPOSER_TRANSFORM_TIMEOUT_MS = PLUGIN_TOOL_TIMEOUT_MS;
const MAX_COMPOSER_TRANSFORM_TEXT_LENGTH = 100_000;
/** Side completions sit under the plugin tool budget (ADR 0174). */
export const PLUGIN_COMPLETE_TIMEOUT_MS = 90_000;
/** Fixed panel operations are user-facing and must not hang the renderer. */
const PLUGIN_PANEL_TIMEOUT_MS = 30_000;
/** OAuth login may wait for browser or device approval by the user. */
const PLUGIN_PROVIDER_OAUTH_TIMEOUT_MS = 5 * 60_000;
/** A plugin may teach at most this many skills; the rest are ignored. */
const MAX_SKILLS_PER_PLUGIN = 32;

/** Skill documents above this size are refused (prompt budget, not disk). */
const MAX_SKILL_BYTES = 128 * 1024;
/** Catalog lines stay short — the body carries the detail. */
const MAX_SKILL_DESCRIPTION_CHARS = 240;
/**
 * Theme ids accepted by `pi.themes.upsert` / `contributes.themes[].id`.
 * Namespaced form `plugin:<pluginId>:<themeId>` is built by `pluginThemeId`.
 */
/** A plugin may bring at most this many MCP servers. */
const MAX_MCP_SERVERS_PER_PLUGIN = 8;
/** A plugin may keep at most this many resident services alive. */
const MAX_SERVICES_PER_PLUGIN = 4;
/** A resident service starts inside the hook budget or is marked failed. */
const SERVICE_START_TIMEOUT_MS = PLUGIN_HOOK_TIMEOUT_MS;
/** Restart backoff: 1s, 2s, 4s … so a crash loop cannot busy-spin the app. */
const SERVICE_RESTART_BASE_MS = 1_000;
const SERVICE_RESTART_MAX_DELAY_MS = 30_000;
/** After this many failed restarts the plugin is left down for the user to fix. */
const MAX_SERVICE_RESTARTS = 5;
/** A host process that stays up this long is healthy; the backoff resets. */
const SERVICE_HEALTHY_MS = 60_000;
/** Bus payloads are messages, not file transfers. */
const MAX_BUS_PAYLOAD_BYTES = 64 * 1024;
/** A plugin may hold at most this many live subscriptions. */
const MAX_BUS_SUBSCRIPTIONS_PER_PLUGIN = 16;
/** Publish budget per plugin, so a hot loop cannot flood every other plugin. */
const MAX_BUS_PUBLISH_PER_WINDOW = 100;
const BUS_RATE_WINDOW_MS = 10_000;
/** Side completions spend user quota; keep a tight rolling brake. */
export const MAX_COMPLETES_PER_WINDOW = 8;
export const MAX_COMPLETE_SYSTEM_CHARS = 32 * 1024;
export const MAX_COMPLETE_MESSAGE_CHARS = 200_000;
/**
 * Longest subject `ui.revealView` carries into a view. It travels in a query
 * parameter and an IPC frame, so it is bounded like every other free-form
 * string a plugin hands the host.
 */
const MAX_VIEW_LOCATION_CHARS = 8 * 1024;

/** Frames the plugin child process sends over its IPC channel. */
type PluginChildMessage = {
  t: string;
  id?: string;
  ok?: boolean;
  value?: unknown;
  error?: { code?: string; message?: string };
  level?: string;
  message?: string;
  invocationId?: string;
  api?: string;
  args?: unknown[];
};

/** Crash-restart bookkeeping for one plugin's resident services. */
type RestartRecord = {
  attempts: number;
  /** Pending restart, so an explicit unload can cancel it. */
  timer?: ReturnType<typeof setTimeout>;
  /** Clears `attempts` once the process has stayed up long enough. */
  healthy?: ReturnType<typeof setTimeout>;
};










/** Longest session or turn id a plugin may name, matching the host's own bound. */



/**
 * Bounds for the read-only usage fact listing. The host RPC re-checks the
 * same windows, so a caller that skips this main-process side still cannot
 * widen the scan (spec 07-plugins/03 §usage).
 */




/** One live bus subscription; the handler itself lives in the plugin process. */
type BusSubscription = {
  id: string;
  pluginId: string;
  pattern: string;
};










/** Default spawner: an Electron utilityProcess per plugin. */
const spawnUtilityProcess: PluginProcessSpawner = async ({ pluginId, entry }) => {
  const { utilityProcess } = await import("electron");
  const child = utilityProcess.fork(entry, [], {
    serviceName: `loom-plugin-${pluginId.replace(/[^a-zA-Z0-9._-]/g, "_")}`,
    stdio: "pipe",
    env: pluginChildEnv(pluginId),
  });
  return {
    postMessage: (message) => child.postMessage(message),
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    onLog: (handler) => {
      child.stdout?.on("data", (chunk: Buffer | string) => handler("info", String(chunk).trimEnd()));
      child.stderr?.on("data", (chunk: Buffer | string) => handler("error", String(chunk).trimEnd()));
    },
    kill: () => {
      child.kill();
    },
  };
};



export class PluginRuntime {
  private commands = new Map<string, RegisteredCommand>();
  private tools = new Map<string, RegisteredPluginTool>();
  private speechAdapters = new Map<string, RegisteredSpeechAdapter>();
  private skills = new Map<string, RegisteredPluginSkill>();
  private agentExtensions = new Map<string, RegisteredAgentExtension>();
  private mcpClients = new Map<string, McpServerClient[]>();
  private readonly mcpCalls = new McpCallRegistry();
  private serviceStates = new Map<string, PluginServiceStatus>();
  private restarts = new Map<string, RestartRecord>();
  private busSubscriptions = new Map<string, BusSubscription>();
  private busRate = new Map<string, { windowStart: number; count: number }>();
  private readonly toolInvocations = new PluginToolInvocations();
  private readonly rendererCalls = new RendererCallRelay();
  private readonly fsPolicy: PluginFsPolicyEngine;
  private readonly fsHost: PluginFsHost;
  private readonly themeRegistry: PluginThemeRegistry;
  private readonly sessionComplete: PluginSessionCompleteHost;
  private nextBusSubscription = 1;
  /** Plugins being reloaded by the supervisor; their backoff must survive. */
  private restarting = new Set<string>();
  private loaded = new Map<string, LoadedPlugin>();
  private toasts: Array<{ message: string; level?: string }> = [];
  private services: PluginHostServices;
  /**
   * Development plugins under watch, with the permission ceiling the user
   * approved when they picked the folder. Survives a failed reload so the fix
   * that follows a syntax error still gets picked up.
   */
  private devPlugins = new Map<
    string,
    { path: string; permissions: string[]; fs: PluginFsPolicy }
  >();
  /** Plugin ids inside `reloadDevPlugin`, whose watch must outlive the unload. */
  private reloading = new Set<string>();
  private watcher: DevPluginWatcher;

  constructor(
    services?: Partial<PluginHostServices>,
    watcherOptions?: Pick<DevPluginWatcherDeps, "watch" | "debounceMs" | "max">,
  ) {
    this.services = {
      getWorkspacePath: () => null,
      showToast: (message, level) => {
        this.toasts.push({ message, level });
      },
      notify: (input) => {
        this.toasts.push({ message: `${input.title}${input.body ? `: ${input.body}` : ""}` });
      },
      getNotificationPermission: () => "unsupported",
      requestNotificationPermission: async () => "unsupported",
      showNativeNotification: async () => ({
        shown: false,
        permission: "unsupported",
      }),
      openExternal: async () => {
        throw apiError("UNSUPPORTED", "openExternal service missing");
      },
      openPath: async () => {
        throw apiError("UNSUPPORTED", "openPath service missing");
      },
      openInBrowser: async () => {
        throw apiError("UNAVAILABLE", "Browser service missing");
      },
      readClipboard: async () => "",
      writeClipboard: async () => undefined,
      readClipboardHistory: async () => [],
      openPanel: async (request) => {
        this.toasts.push({ message: `Opened panel for ${request.pluginId}` });
      },
      closePanel: async () => undefined,
      ...services,
    };
    this.fsPolicy = new PluginFsPolicyEngine({
      getServices: () => this.services,
      isCurrentLoaded: (loaded) => this.loaded.get(loaded.manifest.id) === loaded,
      inFlightTool: (pluginId) => this.inFlightTool(pluginId),
      assertPermission: (loaded, perm) => this.assertPermission(loaded, perm),
      pluginDataDir: (pluginId) => this.pluginDataDir(pluginId),
    });
    this.fsHost = new PluginFsHost({
      fsPolicy: this.fsPolicy,
      getServices: () => this.services,
      assertPermission: (loaded, perm) => this.assertPermission(loaded, perm),
    });
    this.themeRegistry = new PluginThemeRegistry({
      getServices: () => this.services,
      getLoaded: (pluginId) => this.loaded.get(pluginId),
      assertPermission: (loaded, perm) => this.assertPermission(loaded, perm),
      pluginDataDir: (pluginId) => this.pluginDataDir(pluginId),
    });
    this.sessionComplete = new PluginSessionCompleteHost({
      getServices: () => this.services,
      inFlightTool: (pluginId) => this.inFlightTool(pluginId),
      assertPermission: (loaded, perm) => this.assertPermission(loaded, perm),
      limits: {
        completeTimeoutMs: PLUGIN_COMPLETE_TIMEOUT_MS,
        maxCompletesPerWindow: MAX_COMPLETES_PER_WINDOW,
        maxSystemChars: MAX_COMPLETE_SYSTEM_CHARS,
        maxMessageChars: MAX_COMPLETE_MESSAGE_CHARS,
      },
    });
    this.watcher = new DevPluginWatcher({
      ...watcherOptions,
      reload: (pluginId) => this.reloadDevPlugin(pluginId),
      onProblem: (pluginId, message) => {
        this.services.audit?.({
          pluginId,
          api: "plugin.watch.error",
          ok: false,
          message,
          ts: Date.now(),
        });
      },
    });
  }

  setServices(services: Partial<PluginHostServices>): void {
    this.services = { ...this.services, ...services };
  }

  getCommands(): RegisteredCommand[] {
    return [...this.commands.values()];
  }

  getTools(): RegisteredPluginTool[] {
    return [...this.tools.values()];
  }

  getSpeechAdapter(protocol: string) {
    return this.speechAdapters.get(protocol);
  }

  listSpeechAdapters() {
    return [...this.speechAdapters.values()].map((entry) => ({
      id: entry.protocol,
      label: entry.label,
      roles: [...entry.roles],
      source: "plugin" as const,
      pluginId: entry.pluginId,
    }));
  }

  async runSpeechAdapter(
    job: { binding: { protocol: string } } & Record<string, unknown>,
    payload: Record<string, unknown>,
  ) {
    const adapter = this.speechAdapters.get(String(job.binding.protocol));
    if (!adapter) {
      throw apiError("SPEECH_PROTOCOL_UNSUPPORTED", `unknown speech protocol: ${job.binding.protocol}`);
    }
    const loaded = this.loaded.get(adapter.pluginId);
    if (!loaded?.child || loaded.disposing) {
      throw apiError("NOT_FOUND", `plugin not loaded: ${adapter.pluginId}`);
    }
    const reply = await this.sendToChild(
      loaded,
      {
        t: "call",
        method: "speech.handle",
        payload: { protocol: adapter.protocol, ...payload, role: (job as { role?: string }).role },
      },
      60_000,
    );
    return parseSpeechAdapterReply(reply);
  }

  /** ExtensionAPI modules from loaded plugins holding `agent.extension`. */
  getAgentExtensions(): RegisteredAgentExtension[] {
    return [...this.agentExtensions.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Catalog of active plugin skills, ordered by id for a stable prompt. */
  getSkills(): RegisteredPluginSkill[] {
    return [...this.skills.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Themes contributed by loaded plugins, ordered by id for a stable list. */
  getThemes(): RegisteredPluginTheme[] {
    return this.themeRegistry.getThemes();
  }

  resolveThemeAsset(pluginId: string, assetPath: string): Uint8Array | null {
    return this.themeRegistry.resolveThemeAsset(pluginId, assetPath);
  }

  /** Supervision state of every resident service, ordered for a stable list. */
  getServiceStates(): PluginServiceStatus[] {
    return [...this.serviceStates.values()].sort(
      (a, b) =>
        a.pluginId.localeCompare(b.pluginId) || a.serviceId.localeCompare(b.serviceId),
    );
  }

  /**
   * Read one skill document on demand (the model asks for it by id through the
   * `Skill` tool). Front matter is stripped so the model sees instructions
   * only, and the size cap is re-checked because the file may have changed
   * since load.
   */
  loadSkillBody(id: string): LoadedSkillDocument {
    const skill = this.skills.get(id);
    if (!skill) throw apiError("NOT_FOUND", `unknown skill: ${id}`);
    if (!this.loaded.has(skill.pluginId)) {
      throw apiError("NOT_FOUND", `plugin not loaded: ${skill.pluginId}`);
    }
    let raw: string;
    try {
      raw = readFileSync(skill.path, "utf8");
    } catch {
      throw apiError("NOT_FOUND", `skill document missing: ${id}`);
    }
    if (Buffer.byteLength(raw, "utf8") > MAX_SKILL_BYTES) {
      throw apiError("INVALID_ARGUMENT", `skill document too large: ${id}`);
    }
    const parsed = parseSkillFrontmatter(raw);
    if (!parsed.body) {
      throw apiError("INVALID_ARGUMENT", `skill document is empty: ${id}`);
    }
    this.services.audit?.({
      pluginId: skill.pluginId,
      api: "plugin.skill.load",
      ok: true,
      skillId: skill.id,
      ts: Date.now(),
    });
    return { id: skill.id, name: skill.name, body: parsed.body, location: skill.path };
  }

  /**
   * Source resolver behind the `plugin-renderer://` scheme: the current load
   * of a permission-granted plugin serves module files from inside its own
   * package, and nothing else (`docs/plugin-plan/ui/`).
   */
  resolveRendererSource(pluginId: string, generation: number, requestPath: string): string | null {
    return resolveRendererSourcePath(this.loaded.get(pluginId), generation, requestPath);
  }

  /** What the renderer host loads for this plugin, while it may load anything. */
  rendererDescriptor(pluginId: string): PluginRendererDescriptor | undefined {
    return rendererDescriptorFor(this.loaded.get(pluginId));
  }

  /**
   * The `plugin.call` relay: a renderer slot component asks its own plugin
   * for one JSON answer (`docs/plugin-plan/render/plugin-call/`).
   */
  async callRenderer(pluginId: string, method: string, args: unknown): Promise<unknown> {
    const loaded = this.loaded.get(pluginId);
    return this.rendererCalls.call(
      pluginId,
      loaded?.child ? loaded : undefined,
      method,
      args,
      (plugin, payload, timeoutMs) =>
        this.sendToChild(plugin, { t: "call", method: "renderer.call", payload }, timeoutMs),
    );
  }

  /** User-facing transform actions from loaded plugins with explicit consent. */
  getComposerTransforms(pluginId?: string): PluginComposerTransformMeta[] {
    const locale = this.services.getLocale?.();
    const result: PluginComposerTransformMeta[] = [];
    const candidates = pluginId
      ? [this.loaded.get(pluginId)].filter((plugin): plugin is LoadedPlugin => Boolean(plugin))
      : [...this.loaded.values()];
    for (const loaded of candidates) {
      if (loaded.disposing || !loaded.permissions.has("composer.transform")) continue;
      const transforms = loaded.manifest.contributes?.composerTransforms ?? [];
      for (const transform of transforms) {
        result.push({
          pluginId: loaded.manifest.id,
          pluginName: loaded.manifest.name,
          id: transform.id,
          title: resolvePluginLocalizedString(transform.title, locale, transform.id),
          undoTitle: resolvePluginLocalizedString(
            transform.undoTitle,
            locale,
            `Undo ${resolvePluginLocalizedString(transform.title, locale, transform.id)}`,
          ),
        });
      }
    }
    return result;
  }

  /** Invoke only a declared action; the plugin receives the draft text alone. */
  async runComposerTransform(
    input: PluginComposerTransformInput & { pluginId: string },
  ): Promise<string> {
    const pluginId = typeof input?.pluginId === "string" ? input.pluginId.trim() : "";
    const transformId = typeof input?.id === "string" ? input.id.trim() : "";
    const text = typeof input?.text === "string" ? input.text : "";
    const modelKey = typeof input?.modelKey === "string" ? input.modelKey.trim() : undefined;
    if (
      !pluginId ||
      !transformId ||
      !text.trim() ||
      text.length > MAX_COMPOSER_TRANSFORM_TEXT_LENGTH
    ) {
      throw apiError("INVALID_ARGUMENT", "composer transform input is invalid");
    }
    if (modelKey && modelKey.length > 512) {
      throw apiError("INVALID_ARGUMENT", "composer transform modelKey is invalid");
    }
    const loaded = this.loaded.get(pluginId);
    if (!loaded || loaded.disposing || !loaded.child) {
      throw apiError("NOT_FOUND", "composer transform plugin is not loaded");
    }
    this.assertPermission(loaded, "composer.transform");
    const transform = (loaded.manifest.contributes?.composerTransforms ?? []).find(
      (entry) => entry.id === transformId,
    );
    if (!transform) throw apiError("NOT_FOUND", "composer transform is not declared");

    const startedAt = Date.now();
    try {
      const result = await this.sendToChild(
        loaded,
        {
          t: "call",
          method: "composer.transform",
          payload: { id: transformId, text, ...(modelKey ? { modelKey } : {}) },
        },
        PLUGIN_COMPOSER_TRANSFORM_TIMEOUT_MS,
      );
      if (this.loaded.get(pluginId) !== loaded || loaded.disposing) {
        throw apiError("PLUGIN_UNLOADED", "composer transform plugin was unloaded");
      }
      if (typeof result !== "string" || result.length > MAX_COMPOSER_TRANSFORM_TEXT_LENGTH) {
        throw apiError("PLUGIN_INVALID_RESULT", "composer transform must return a text string");
      }
      this.services.audit?.({
        pluginId,
        api: "composer.transform",
        ok: true,
        transformId,
        durationMs: Date.now() - startedAt,
        ts: Date.now(),
      });
      return result;
    } catch (error) {
      this.services.audit?.({
        pluginId,
        api: "composer.transform",
        ok: false,
        transformId,
        errorCode: (error as PluginApiError)?.code ?? "PLUGIN_TRANSFORM_FAILED",
        durationMs: Date.now() - startedAt,
        ts: Date.now(),
      });
      throw error;
    }
  }

  getLoaded(pluginId: string): LoadedPlugin | undefined {
    return this.loaded.get(pluginId);
  }

  /** OAuth provider entries exposed to the Host's provider sign-in surface. */
  listOAuthProviders(): PluginOAuthProvider[] {
    const result: PluginOAuthProvider[] = [];
    for (const loaded of this.loaded.values()) {
      if (!loaded.permissions.has("provider.oauth")) continue;
      const providers = (loaded.manifest.contributes?.providers ?? []) as PluginProviderContrib[];
      for (const provider of providers) {
        if (provider.authKind !== "oauth") continue;
        result.push({
          pluginId: loaded.manifest.id,
          runtimeId: loaded.runtimeId,
          contributionId: provider.id,
          providerId: `plugin:${loaded.manifest.id}:${provider.id}`,
          name: provider.name,
          loginLabel: provider.oauth?.loginLabel,
          isSubscription: provider.oauth?.isSubscription === true,
        });
      }
    }
    return result;
  }

  /** Invoke a declared provider's OAuth hook after rechecking its grant and owner. */
  async invokeProviderOAuth(
    pluginId: string,
    contributionId: string,
    request: PluginProviderOAuthRequest,
    signal?: AbortSignal,
    expectedRuntimeId?: string,
  ): Promise<unknown> {
    const loaded = this.loaded.get(pluginId);
    if (!loaded || loaded.disposing) {
      throw apiError("NOT_FOUND", `plugin not loaded: ${pluginId}`);
    }
    if (expectedRuntimeId && loaded.runtimeId !== expectedRuntimeId) {
      throw apiError("PLUGIN_UNLOADED", "provider OAuth plugin runtime changed");
    }
    this.assertPermission(loaded, "provider.oauth");
    const providers = (loaded.manifest.contributes?.providers ?? []) as PluginProviderContrib[];
    const provider = providers.find((entry) => entry.id === contributionId);
    if (!provider || provider.authKind !== "oauth") {
      throw apiError("PERMISSION_DENIED", "provider OAuth contribution is not declared");
    }
    if (request.providerId !== contributionId) {
      throw apiError("INVALID_ARGUMENT", "provider OAuth contribution does not match");
    }
    try {
      const value = await this.sendToChild(
        loaded,
        { t: "call", method: "provider.oauth", payload: request },
        PLUGIN_PROVIDER_OAUTH_TIMEOUT_MS,
        signal,
      );
      if (this.loaded.get(pluginId) !== loaded || loaded.disposing) {
        throw apiError("PLUGIN_UNLOADED", "provider OAuth plugin runtime changed");
      }
      let bytes = 0;
      try {
        bytes = Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
      } catch {
        throw apiError("INVALID_ARGUMENT", "provider OAuth result must be JSON serializable");
      }
      if (bytes > 64 * 1024) {
        throw apiError("LIMIT_EXCEEDED", "provider OAuth result exceeds 64 KiB");
      }
      this.services.audit?.({
        pluginId,
        api: "provider.oauth",
        operation: request.operation,
        providerId: contributionId,
        ok: true,
        ts: Date.now(),
      });
      return value;
    } catch (error) {
      this.services.audit?.({
        pluginId,
        api: "provider.oauth",
        operation: request.operation,
        providerId: contributionId,
        ok: false,
        errorCode: (error as { code?: string } | null | undefined)?.code ?? "PLUGIN_OAUTH_FAILED",
        ts: Date.now(),
      });
      throw error;
    }
  }

  /**
   * Read a persisted declared variable without exposing the plugin's private
   * settings record. Host-rendered scenic destinations use this only after
   * validating the matching declaration themselves.
   */
  getThemeVariableValue(pluginId: string, themeId: string, name: string): unknown {
    return this.themeRegistry.getThemeVariableValue(pluginId, themeId, name);
  }

  async setScenicThemeBlur(pluginId: string, themeId: string, blur: number): Promise<void> {
    const loaded = this.loaded.get(pluginId);
    if (!loaded || !loaded.permissions.has("ui.theme")) {
      throw apiError("PERMISSION_DENIED", "ui.theme");
    }
    await this.hostApi(loaded).themes.setVariables(themeId, { "--nexus-backdrop-blur": blur });
  }

  /** Manifest settings as the installed-plugin sheet reads them. Titles stay the author's language; plugin-owned UI localizes via `app.getLocale` / `appearance:changed` (ADR 0280). */
  async getPluginSettings(pluginId: string): Promise<PluginSettingDefinition[]> {
    const loaded = this.loaded.get(pluginId);
    if (!loaded) throw apiError("NOT_FOUND", `plugin not loaded: ${pluginId}`);
    const values = await this.hostApi(loaded).plugin.getSettings();
    return this.settingsView(loaded, values);
  }

  /** Validate and persist user settings, then notify the plugin process. */
  async setPluginSettings(
    pluginId: string,
    partial: Record<string, unknown>,
  ): Promise<PluginSettingDefinition[]> {
    const loaded = this.loaded.get(pluginId);
    if (!loaded) throw apiError("NOT_FOUND", `plugin not loaded: ${pluginId}`);
    if (!partial || typeof partial !== "object" || Array.isArray(partial)) {
      throw apiError("INVALID_ARGUMENT", "plugin settings must be an object");
    }
    const definitions = loaded.manifest.contributes?.settings ?? [];
    const definitionByKey = new Map(definitions.map((setting) => [setting.key, setting]));
    for (const [key, value] of Object.entries(partial)) {
      const definition = definitionByKey.get(key);
      if (!definition) throw apiError("INVALID_ARGUMENT", `unknown plugin setting: ${key}`);
      validatePluginSettingValue(definition, value);
    }
    const current = await this.hostApi(loaded).plugin.getSettings();
    const next = { ...current, ...partial };
    await this.hostApi(loaded).plugin.setSettings(partial);
    loaded.child?.postMessage({
      t: "event",
      event: "plugin:settingsChanged",
      args: [next],
    });
    return this.settingsView(loaded, next);
  }

  private settingsView(
    loaded: LoadedPlugin,
    values: Record<string, unknown>,
  ): PluginSettingDefinition[] {
    return (loaded.manifest.contributes?.settings ?? []).map((setting) => ({
      key: setting.key,
      title: setting.title,
      ...(setting.description ? { description: setting.description } : {}),
      type: setting.type as PluginSettingDefinition["type"],
      ...(setting.default === undefined ? {} : { default: setting.default }),
      ...(setting.enum ? { enum: setting.enum } : {}),
      ...(setting.command ? { command: setting.command } : {}),
      scope: "plugin",
      value: values[setting.key] ?? setting.default,
    }));
  }

  listLoaded(): LoadedPlugin[] {
    return [...this.loaded.values()];
  }

  drainToasts(): string[] {
    const t = this.toasts.map((x) => x.message);
    this.toasts = [];
    return t;
  }

  /**
   * Push a one-way host event to every loaded plugin process. Panel pages
   * receive the same names through `pluginBridge.on`; this is the process
   * half (spec 07 §5).
   */
  broadcastEvent(event: string, args: unknown[] = [], filter?: (pluginId: string) => boolean): void {
    for (const loaded of this.loaded.values()) {
      if (filter && !filter(loaded.manifest.id)) continue;
      try {
        loaded.child?.postMessage({ t: "event", event, args });
      } catch (error) {
        // One unreachable recipient must not starve the rest of the fan-out. The
        // event is one-way: whoever is live still receives it.
        this.services.audit?.({
          pluginId: loaded.manifest.id,
          api: "plugin.event.error",
          ok: false,
          event,
          message: (error as Error).message,
          ts: Date.now(),
        });
      }
    }
  }

  /**
   * Validate the manifest, start a dedicated host process and run `onLoad`
   * inside it. Contribution points arrive over RPC while `onLoad` runs; a
   * failure anywhere rolls the whole load back (spec 05 §7).
   */
  async loadFromPath(
    pluginPath: string,
    grantedPermissions?: string[],
    options: { development?: boolean } = {},
  ): Promise<PluginManifest> {
    const manifestPath = join(pluginPath, "manifest.json");
    if (!existsSync(manifestPath)) {
      throw new Error("PLUGIN_INVALID: manifest.json missing");
    }
    // Generated no-op `main.js` wrappers fail under package `"type":"module"`.
    repairImportedExtensionWrapper(pluginPath);
    const raw = JSON.parse(readFileSync(manifestPath, "utf8"));
    const validated = validateManifest(raw);
    if (!validated.ok || !validated.manifest) {
      throw new Error(`PLUGIN_INVALID: ${validated.error}`);
    }
    const manifest = validated.manifest;
    await this.unload(manifest.id);

    const mainPath = resolveInsidePlugin(pluginPath, manifest.main);
    if (!mainPath) {
      throw new Error("PLUGIN_INVALID: main entry must stay inside the plugin directory");
    }
    if (!existsSync(mainPath)) {
      throw new Error("PLUGIN_LOAD_FAILED: main entry missing");
    }

    // Legacy `fs.*.workspace` names resolve to the scoped form, so an install
    // recorded before scopes existed keeps working -- with the reduced reach
    // `resolveFsAccess` assigns it, not the whole workspace it used to get.
    const access = resolveFsAccess(manifest);
    const declared = new Set(access.permissions);
    // A grant list is the user's answer and it is final: re-adding everything
    // the manifest declares would quietly undo `plugins.revokePermissions` on
    // the next load. Only a load with no recorded answer falls back to the
    // declaration.
    const granted =
      grantedPermissions === undefined
        ? declared
        : new Set(
            resolveFsAccess({ permissions: grantedPermissions }).permissions.filter(
              (perm) => declared.has(perm),
            ),
          );

    if (
      manifest.id === PROMPT_ENHANCEMENT_PLUGIN_ID &&
      granted.has("composer.transform") &&
      (manifest.contributes?.composerTransforms?.length ?? 0) > 0 &&
      this.services.getLegacyPromptEnhancementSettings
    ) {
      try {
        const legacy = await this.services.getLegacyPromptEnhancementSettings();
        const migration = migrateLegacyPromptEnhancementSettings(
          this.pluginDataDir(manifest.id),
          legacy,
        );
        if (migration.migrated.length > 0) {
          this.services.audit?.({
            pluginId: manifest.id,
            api: "plugin.settings.migrate",
            ok: true,
            keys: migration.migrated,
            ts: Date.now(),
          });
        }
      } catch (error) {
        this.services.audit?.({
          pluginId: manifest.id,
          api: "plugin.settings.migrate",
          ok: false,
          errorCode: (error as PluginApiError)?.code ?? "MIGRATION_FAILED",
          ts: Date.now(),
        });
      }
    }

    const entry =
      this.services.hostEntry ??
      join(getModuleDirectory(import.meta.url), "plugin-host-process.js");
    const spawn = this.services.spawnProcess ?? spawnUtilityProcess;
    const child = await spawn({ pluginId: manifest.id, entry, pluginPath });

    const loaded: LoadedPlugin = {
      manifest,
      runtimeId: randomUUID(),
      path: pluginPath,
      development: options.development ?? this.devPlugins.has(manifest.id),
      permissions: granted,
      fsPolicy: access.policy,
      legacyFs: access.legacy,
      deletes: [],
      dropGrants: new Map(),
      child,
      pending: new Map(),
      nextCallId: 1,
      disposing: false,
    };
    this.loaded.set(manifest.id, loaded);

    child.onMessage((message) => this.handleChildMessage(loaded, message));
    child.onExit((code) => this.handleChildExit(loaded, code));
    child.onLog?.((level, message) => {
      if (!message) return;
      this.services.audit?.({
        pluginId: manifest.id,
        api: "plugin.stdio",
        level,
        message,
        ts: Date.now(),
      });
    });

    try {
      await this.sendToChild(
        loaded,
        {
          t: "init",
          pluginId: manifest.id,
          pluginPath,
          main: manifest.main,
          manifest,
        },
        PLUGIN_LOAD_TIMEOUT_MS,
      );
    } catch (error) {
      await this.unload(manifest.id);
      this.services.audit?.({
        pluginId: manifest.id,
        api: "plugin.load.error",
        ok: false,
        errorCode: (error as PluginApiError).code ?? "PLUGIN_LOAD_FAILED",
        ts: Date.now(),
      });
      throw error;
    }

    this.registerSkills(loaded);
    this.registerAgentExtensions(loaded);
    this.themeRegistry.registerThemes(loaded);
    await this.registerMcpServers(loaded);
    await this.startServices(loaded);
    // After the child's `onLoad`, so the plugin's commands already exist: a
    // declared shortcut whose command was never registered is reported and
    // skipped rather than held against a command that cannot run.
    this.registerDeclaredShortcuts(loaded);
    // ADR 0259: every load re-reads the declaration, so an edited manifest is
    // reflected without a restart. A failed sync is a warning, not a load error.
    await this.services
      .syncProviderDeclarations?.({
        pluginId: manifest.id,
        declarations: (manifest.contributes?.providers ?? []) as PluginProviderContrib[],
        enabled: true,
      })
      .catch((error: unknown) => {
        this.services.audit?.({
          pluginId: manifest.id,
          api: "plugin.providers.sync.error",
          ok: false,
          errorCode: "PROVIDER_SYNC_FAILED",
          ts: Date.now(),
          data: { message: error instanceof Error ? error.message : String(error) },
        });
      });
    this.services.audit?.({
      pluginId: manifest.id,
      api: "plugin.load.success",
      ok: true,
      ts: Date.now(),
    });
    return manifest;
  }

  /** Abort this session's invocations without affecting sibling sessions. */
  cancelSessionTools(sessionId: string, reason = "Session tool execution aborted"): void {
    this.toolInvocations.cancelSession(sessionId, reason);
    this.mcpCalls.cancelSession(sessionId);
  }

  /** Deregister contributions, run `onUnload` in the child, then stop it. */
  async unload(pluginId: string): Promise<void> {
    const loaded = this.loaded.get(pluginId);
    if (loaded) {
      loaded.disposing = true;
      this.toolInvocations.cancelOwner(loaded, "Plugin unloaded");
      // An explicit stop ends supervision; a supervisor-driven reload keeps it.
      if (!this.restarting.has(pluginId)) this.cancelRestarts(pluginId);
      await this.stopServices(loaded);
    }
    if (loaded?.child) {
      loaded.disposing = true;
      try {
        await this.sendToChild(
          loaded,
          { t: "call", method: "lifecycle.unload", payload: {} },
          PLUGIN_HOOK_TIMEOUT_MS,
        );
      } catch {
        // A stuck or already-dead child must never block teardown.
      }
      this.rejectPending(loaded, apiError("PLUGIN_UNLOADED", `plugin unloaded: ${pluginId}`));
      try {
        loaded.child.kill();
      } catch {
        // Already gone.
      }
    }
    this.clearContributions(pluginId);
    this.loaded.delete(pluginId);
    // A reload unloads before it loads; its watch has to outlive that, and so
    // does the permission ceiling it reloads against.
    if (!this.reloading.has(pluginId)) {
      this.watcher.remove(pluginId);
      this.devPlugins.delete(pluginId);
    }
    await this.services.closePanel(pluginId);
    // Disabling keeps the rows (rows follow the declaration, enabled 0); only
    // uninstall removes them, so the plugin id is all that is needed here.
    await this.services.syncProviderDeclarations?.({
      pluginId,
      declarations: (loaded?.manifest.contributes?.providers ?? []) as PluginProviderContrib[],
      enabled: false,
    }).catch(() => undefined);
    this.services.migration?.revokeConsent?.(pluginId);
    this.services.onPluginUnload?.(pluginId);
    if (loaded) {
      this.services.audit?.({ pluginId, api: "plugin.unload", ok: true, ts: Date.now() });
    }
  }

  /** Explicitly remove private data for an uninstalled plugin. */
  purgePluginData(pluginId: string): void {
    const dir = this.pluginDataDir(pluginId);
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Resolves the isolated private storage path for one plugin. */
  pluginDataPath(pluginId: string): string {
    return this.pluginDataDir(pluginId);
  }

  /**
   * Watch a loaded development plugin so source edits reload it in place.
   *
   * The permission set recorded here is the ceiling for every later reload:
   * grants were approved against the manifest as it looked when the user chose
   * the folder, and no file edit may widen them.
   */
  watchDevPlugin(pluginId: string): void {
    const loaded = this.loaded.get(pluginId);
    if (!loaded) return;
    this.devPlugins.set(pluginId, {
      path: loaded.path,
      permissions: [...loaded.permissions],
      fs: loaded.fsPolicy,
    });
    this.watcher.add(pluginId, loaded.path);
  }

  isWatchingDevPlugin(pluginId: string): boolean {
    return this.watcher.isWatching(pluginId);
  }

  /**
   * The approval a development plugin is loaded under: the permission set and
   * the file scope the user accepted when they last reviewed it, or null when
   * the plugin is not watched. Both the hot reload and the manual reload measure
   * a manifest edit against this record, never against the manifest itself —
   * the manifest is the request, this is the answer.
   */
  devApproval(pluginId: string): { permissions: string[]; fs: PluginFsPolicy } | null {
    const dev = this.devPlugins.get(pluginId);
    return dev ? { permissions: [...dev.permissions], fs: dev.fs } : null;
  }

  /** Stop every watch; called on app quit alongside the other subsystems. */
  disposeWatchers(): void {
    this.watcher.disposeAll();
    this.devPlugins.clear();
  }

  /**
   * Tear every plugin host down for app quit.
   *
   * Quitting kills the children either way; what this adds is that they go down
   * *as a shutdown*. `disposing` is set before anything else so the exits that
   * follow are not read as crashes — otherwise every quit ends in an error log,
   * an "unexpectedly stopped" toast, and a supervisor scheduling restarts into a
   * closing app.
   *
   * Plugins stop in parallel and the whole sequence is bounded: a wedged
   * `onUnload` must never be the reason the app appears to hang on quit.
   */
  async disposeAll(): Promise<void> {
    this.mcpCalls.cancelAll();
    const loadedPlugins = [...this.loaded.values()];
    // Mark first, in one pass: a child that dies while a sibling is still
    // stopping must already be covered by the guard in `handleChildExit`.
    for (const loaded of loadedPlugins) {
      loaded.disposing = true;
      this.toolInvocations.cancelOwner(loaded, "Application shutting down");
      this.cancelRestarts(loaded.manifest.id);
    }
    this.disposeWatchers();
    await Promise.race([
      Promise.allSettled(loadedPlugins.map((loaded) => this.disposePlugin(loaded))),
      new Promise((resolve) => setTimeout(resolve, PLUGIN_DISPOSE_ALL_TIMEOUT_MS).unref?.()),
    ]);
    // Whatever survived the budget is killed outright; the app is going away.
    for (const loaded of loadedPlugins) {
      try {
        loaded.child?.kill();
      } catch {
        // Already gone.
      }
    }
    this.loaded.clear();
    this.serviceStates.clear();
  }

  /** Stop one plugin's services and run its unload hook, for `disposeAll`. */
  private async disposePlugin(loaded: LoadedPlugin): Promise<void> {
    const pluginId = loaded.manifest.id;
    await this.stopServices(loaded);
    if (!loaded.child) return;
    try {
      await this.sendToChild(
        loaded,
        { t: "call", method: "lifecycle.unload", payload: {} },
        PLUGIN_SHUTDOWN_HOOK_TIMEOUT_MS,
      );
    } catch {
      // A stuck or already-dead child must never block quit.
    }
    this.rejectPending(loaded, apiError("PLUGIN_UNLOADED", `plugin unloaded: ${pluginId}`));
    this.clearContributions(pluginId);
  }

  /**
   * Re-run a watched development plugin from disk.
   *
   * A manifest that now declares permissions outside the recorded ceiling stops
   * here: hot reload must never widen a permission set behind the gateway. The
   * plugin stays watched either way, so the edit that fixes a broken reload is
   * picked up like any other.
   */
  async reloadDevPlugin(pluginId: string): Promise<void> {
    const dev = this.devPlugins.get(pluginId);
    if (!dev) return;
    const name = this.loaded.get(pluginId)?.manifest.name ?? pluginId;
    this.reloading.add(pluginId);
    try {
      const declaredAccess = readDeclaredAccess(dev.path);
      const declared = declaredAccess.permissions;
      const ceiling = new Set(dev.permissions);
      const added = declared.filter((permission) => !ceiling.has(permission));
      const widened = widenedFsScope(dev.fs, declaredAccess.fs);
      if (added.length || widened.length) {
        throw new Error(
          `PERMISSION_DENIED: manifest now requests ${[...added, ...widened].join(", ")}; reload it from the Plugins page to review`,
        );
      }
      // Grants follow the manifest downwards, never upwards: a permission the
      // author removed stops being available on the next reload.
      const manifest = await this.loadFromPath(dev.path, declared, { development: true });
      this.devPlugins.set(pluginId, {
        path: dev.path,
        permissions: dev.permissions,
        fs: dev.fs,
      });
      this.services.audit?.({
        pluginId,
        api: "plugin.reload.success",
        ok: true,
        ts: Date.now(),
      });
      await this.services.onPluginReloaded?.({ pluginId, name: manifest.name, ok: true });
    } catch (error) {
      const message = (error as Error).message;
      this.services.audit?.({
        pluginId,
        api: "plugin.reload.error",
        ok: false,
        message,
        ts: Date.now(),
      });
      await this.services.onPluginReloaded?.({ pluginId, name, ok: false, message });
    } finally {
      this.reloading.delete(pluginId);
    }
  }

  async invokePanelBridge(
    pluginId: string,
    channel: string,
    payload?: Record<string, unknown>,
    context?: PluginPanelBridgeContext,
    timeoutMs: number = PLUGIN_PANEL_TIMEOUT_MS,
  ): Promise<unknown> {
    return this.toolInvocations.withoutContext(() =>
      invokePluginPanelBridge(
        {
          getLoaded: (id) => this.loaded.get(id),
          sendToChild: (loaded, message, timeout, signal) =>
            this.sendToChild(loaded, message, timeout, signal),
          assertPermission: (loaded, perm) => this.assertPermission(loaded, perm),
          dispatchHostCall: (loaded, api, args) => this.dispatchHostCall(loaded, api, args),
          readActiveSession: (loaded) => this.sessionComplete.readActiveSession(loaded),
          registerDroppedFile: (loaded, requestPath, droppedPath) =>
            this.fsPolicy.registerDroppedFile(loaded, requestPath, droppedPath),
          hostApi: (loaded, browserContext) => this.hostApi(loaded, browserContext),
        },
        pluginId,
        channel,
        payload,
        context,
        timeoutMs,
      ),
    );
  }

  // --- plugin host process plumbing -------------------------------------

  private sendToChild(
    loaded: LoadedPlugin,
    message: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const child = loaded.child;
    if (!child) {
      return Promise.reject(apiError("NOT_FOUND", `plugin host process gone: ${loaded.manifest.id}`));
    }
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = `h${loaded.nextCallId++}`;
    return new Promise((resolvePromise, rejectPromise) => {
      const cancelChild = (error: Error) => {
        const cancellation = typeof message.invocationId === "string"
          ? { invocationId: message.invocationId }
          : { callId: id };
        try {
          child.postMessage({ t: "cancel", ...cancellation, reason: error.message });
        } catch {
          // The process may already be gone; the host still revokes the call.
        }
      };
      const abort = () => {
        const error = signal?.reason instanceof Error
          ? signal.reason
          : apiError("PLUGIN_TOOL_ABORTED", "Plugin tool execution aborted");
        loaded.pending.get(id)?.reject(error);
        cancelChild(error);
      };
      const cleanup = () => {
        clearTimeout(timer);
        loaded.pending.delete(id);
        signal?.removeEventListener("abort", abort);
      };
      const timer = setTimeout(() => {
        const error = apiError("TIMEOUT", `plugin ${loaded.manifest.id} did not answer ${String(message.t)}`);
        loaded.pending.get(id)?.reject(error);
        cancelChild(error);
      }, timeoutMs);
      loaded.pending.set(id, {
        resolve: (value) => { cleanup(); resolvePromise(value); },
        reject: (error) => { cleanup(); rejectPromise(error); },
        timer,
      });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        child.postMessage({ ...message, id });
      } catch (error) {
        loaded.pending.get(id)?.reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private handleChildMessage(loaded: LoadedPlugin, message: unknown): void {
    if (!message || typeof message !== "object") return;
    const frame = message as PluginChildMessage;
    if (frame.t === "res") {
      const id = typeof frame.id === "string" ? frame.id : "";
      const entry = id ? loaded.pending.get(id) : undefined;
      if (!entry) return;
      loaded.pending.delete(id);
      clearTimeout(entry.timer);
      if (frame.ok) entry.resolve(frame.value);
      else entry.reject(apiError(frame.error?.code ?? "UNKNOWN", frame.error?.message ?? "plugin call failed"));
      return;
    }
    if (frame.t === "log") {
      this.services.audit?.({
        pluginId: loaded.manifest.id,
        api: "plugin.log",
        level: frame.level,
        message: String(frame.message ?? ""),
        ts: Date.now(),
      });
      return;
    }
    if (frame.t === "call") {
      void this.toolInvocations.run(loaded, frame.invocationId, async () => {
        if (this.loaded.get(loaded.manifest.id) !== loaded) {
          throw apiError("PLUGIN_UNLOADED", "Plugin host process is no longer active");
        }
        return this.dispatchHostCall(loaded, String(frame.api ?? ""), frame.args ?? []);
      })
        .then((value) =>
          loaded.child?.postMessage({ t: "res", id: frame.id, ok: true, value: value ?? null }),
        )
        .catch((error: PluginApiError) =>
          loaded.child?.postMessage({
            t: "res",
            id: frame.id,
            ok: false,
            error: {
              code: pluginCallErrorCode(error),
              message: error?.message ?? String(error),
            },
          }),
        );
    }
  }

  /**
   * The broker: every plugin API call crosses here, so the permission gateway
   * and the allowlist run in the host, never in plugin-controlled code.
   */
  private async dispatchHostCall(
    loaded: LoadedPlugin,
    api: string,
    args: unknown[],
  ): Promise<unknown> {
    return dispatchPluginHostCall(
      {
        allowlist: HOST_API_ALLOWLIST,
        commandTimeoutMs: PLUGIN_COMMAND_TIMEOUT_MS,
        toolTimeoutMs: PLUGIN_TOOL_TIMEOUT_MS,
        getServices: () => this.services,
        getLoaded: (id) => this.loaded.get(id),
        commands: this.commands,
        tools: this.tools,
        speechAdapters: this.speechAdapters,
        toolInvocations: this.toolInvocations,
        sessionComplete: this.sessionComplete,
        sendToChild: (target, message, timeoutMs, signal) =>
          this.sendToChild(target, message, timeoutMs, signal),
        assertPermission: (target, perm) => this.assertPermission(target, perm),
        assertSocketEgress: (target, url) => this.assertSocketEgress(target, url),
        registerShortcut: (target, request) => this.registerShortcut(target, request),
        hostApi: (target) =>
          this.hostApi(target) as Record<string, Record<string, unknown> | undefined>,
      },
      loaded,
      api,
      args,
    );
  }

  private handleChildExit(loaded: LoadedPlugin, code: number): void {
    this.toolInvocations.cancelOwner(loaded, "Plugin host process exited");
    if (loaded.disposing) return;
    if (this.loaded.get(loaded.manifest.id) !== loaded) return;
    const pluginId = loaded.manifest.id;
    // The exit code is the diagnosis for a crash report: a Windows hard fault
    // (0xC0000005 and friends) and a plugin's own process.exit(1) are different
    // bugs. Do not copy plugin stdout/stderr into user-visible errors or crash
    // audit records because plugin output may contain workspace data or secrets.
    const detail = childExitLabel(code);
    const exitCode = childExitUnsigned(code);
    const exitCodeHex = childExitHex(code);
    this.rejectPending(
      loaded,
      apiError(
        "PLUGIN_CRASHED",
        `plugin host process exited: ${pluginId} (${detail})`,
      ),
    );
    this.clearContributions(pluginId);
    this.loaded.delete(pluginId);
    this.services.migration?.revokeConsent?.(pluginId);
    void this.services.closePanel(pluginId);
    this.services.audit?.({
      pluginId,
      api: "plugin.crash",
      ok: false,
      errorCode: "PLUGIN_CRASHED",
      exitCode,
      ...(exitCodeHex ? { exitCodeHex } : {}),
      ts: Date.now(),
    });
    this.services.showToast(`Plugin stopped unexpectedly: ${loaded.manifest.name}`, "error");
    this.services.onPluginCrash?.({
      pluginId,
      name: loaded.manifest.name,
      exitCode,
      ...(exitCodeHex ? { exitCodeHex } : {}),
    });
    this.superviseCrash(loaded, code);
  }

  /**
   * A crashed host process takes its resident services down with it. Restart it
   * with exponential backoff, and after `MAX_SERVICE_RESTARTS` leave the plugin
   * down rather than spin forever — the failed state is what the user sees.
   */
  private superviseCrash(loaded: LoadedPlugin, code: number): void {
    const pluginId = loaded.manifest.id;
    const declared = this.declaredServices(loaded);
    if (!declared.length) return;
    const record = this.restarts.get(pluginId) ?? { attempts: 0 };
    if (record.healthy) clearTimeout(record.healthy);
    record.healthy = undefined;
    this.markServices(loaded, "failed", record.attempts, `plugin host process exited (${childExitLabel(code)})`);

    const restartable =
      loaded.permissions.has("background.service") &&
      declared.some((service) => service.autoRestart !== false);
    if (!restartable) return;

    record.attempts += 1;
    this.restarts.set(pluginId, record);
    if (record.attempts > MAX_SERVICE_RESTARTS) {
      this.markServices(loaded, "failed", record.attempts - 1, "restart limit reached");
      this.services.audit?.({
        pluginId,
        api: "plugin.service.restart",
        ok: false,
        errorCode: "LIMIT_EXCEEDED",
        attempts: record.attempts - 1,
        ts: Date.now(),
      });
      return;
    }
    const delayMs = Math.min(
      SERVICE_RESTART_BASE_MS * 2 ** (record.attempts - 1),
      SERVICE_RESTART_MAX_DELAY_MS,
    );
    this.services.audit?.({
      pluginId,
      api: "plugin.service.restart.scheduled",
      ok: true,
      attempt: record.attempts,
      delayMs,
      ts: Date.now(),
    });
    record.timer = setTimeout(() => {
      record.timer = undefined;
      void this.restartAfterCrash(loaded, record.attempts);
    }, delayMs);
  }

  private async restartAfterCrash(loaded: LoadedPlugin, attempt: number): Promise<void> {
    const pluginId = loaded.manifest.id;
    // The user may have re-enabled or removed the plugin while we waited.
    if (this.loaded.has(pluginId) || !existsSync(loaded.path)) return;
    this.restarting.add(pluginId);
    try {
      await this.loadFromPath(loaded.path, [...loaded.permissions]);
      this.services.audit?.({
        pluginId,
        api: "plugin.service.restart",
        ok: true,
        attempt,
        ts: Date.now(),
      });
    } catch (error) {
      this.markServices(loaded, "failed", attempt, (error as Error).message);
      this.services.audit?.({
        pluginId,
        api: "plugin.service.restart",
        ok: false,
        attempt,
        errorCode: (error as PluginApiError).code ?? "PLUGIN_LOAD_FAILED",
        message: (error as Error).message,
        ts: Date.now(),
      });
    } finally {
      this.restarting.delete(pluginId);
    }
  }

  private rejectPending(loaded: LoadedPlugin, error: Error): void {
    for (const entry of loaded.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    loaded.pending.clear();
  }

  /**
   * Index `contributes.globalShortcuts` after load. The declarative path only
   * takes accelerators whose command the plugin has actually registered in
   * this session: a shortcut that cannot reach its own command would be dead
   * weight in the registry, and refusing it keeps `listGlobalShortcuts` from
   * reporting a binding that does nothing. A refusal never fails the load.
   */
  private registerDeclaredShortcuts(loaded: LoadedPlugin): void {
    const registry = this.services.pluginShortcuts;
    const declared = loaded.manifest.contributes?.globalShortcuts ?? [];
    if (!registry || declared.length === 0) return;
    const pluginId = loaded.manifest.id;
    if (!loaded.permissions.has("keyboard.globalShortcut")) {
      this.services.audit?.({
        pluginId,
        api: "keyboard.globalShortcut.register",
        ok: false,
        errorCode: "PERMISSION_DENIED",
        ts: Date.now(),
      });
      return;
    }
    for (const entry of declared) {
      if (!entry.default) continue;
      if (this.commands.get(entry.command)?.pluginId !== pluginId) {
        this.services.audit?.({
          pluginId,
          api: "keyboard.globalShortcut.register",
          ok: false,
          errorCode: "NOT_FOUND",
          ts: Date.now(),
          command: entry.command,
        });
        continue;
      }
      this.registerShortcut(loaded, {
        id: entry.id,
        accelerator: entry.default,
        command: entry.command,
      });
    }
  }

  /**
   * The one registration path for both the declarative contribution and
   * `pi.keyboard.registerGlobalShortcut`. The registry decides conflicts; this
   * method adds the ownership check, the audit entry, and the result shape.
   */
  private registerShortcut(
    loaded: LoadedPlugin,
    request: { id: string; accelerator: string; command: string },
  ): {
    id: string;
    accelerator: string;
    command: string;
    registered: boolean;
    error?: string;
  } {
    const pluginId = loaded.manifest.id;
    const registry = this.services.pluginShortcuts;
    if (!registry) {
      throw apiError("UNSUPPORTED", "global shortcuts are unavailable in this host");
    }
    if (!request.id) throw apiError("INVALID_ARGUMENT", "shortcut.id is required");
    if (!request.accelerator) {
      throw apiError("INVALID_ARGUMENT", "shortcut.accelerator is required");
    }
    if (!request.command) {
      throw apiError("INVALID_ARGUMENT", "shortcut.command is required");
    }
    // A shortcut is not a way around command ownership: only the plugin's own
    // commands are reachable, exactly as in the command palette.
    if (this.commands.get(request.command)?.pluginId !== pluginId) {
      throw apiError(
        "INVALID_ARGUMENT",
        `shortcut command is not registered by this plugin: ${request.command}`,
      );
    }
    try {
      const entry = registry.register({
        pluginId,
        id: request.id,
        accelerator: request.accelerator,
        command: request.command,
      });
      this.services.audit?.({
        pluginId,
        api: "keyboard.globalShortcut.register",
        ok: true,
        ts: Date.now(),
        accelerator: entry.accelerator,
        command: entry.command,
      });
      return {
        id: entry.id,
        accelerator: entry.accelerator,
        command: entry.command,
        registered: true,
      };
    } catch (error) {
      // A refused registration is an answer, not an exception: the plugin gets
      // the code so it can fall back to another accelerator.
      const code =
        error instanceof PluginShortcutError ? error.code : "SHORTCUT_UNAVAILABLE";
      this.services.audit?.({
        pluginId,
        api: "keyboard.globalShortcut.register",
        ok: false,
        errorCode: code,
        ts: Date.now(),
        accelerator: request.accelerator,
        command: request.command,
      });
      return {
        id: request.id,
        accelerator: request.accelerator,
        command: request.command,
        registered: false,
        error: code,
      };
    }
  }

  /**
   * Host-called when the operating system reports a registered accelerator.
   * Only the owner's own command is reachable, and a failure is audited: a
   * system-wide key that silently does nothing is worse than a logged error.
   */
  async triggerPluginShortcut(entry: PluginShortcutEntry): Promise<void> {
    const command = this.commands.get(entry.command);
    if (!command || command.pluginId !== entry.pluginId) {
      this.services.audit?.({
        pluginId: entry.pluginId,
        api: "keyboard.globalShortcut.trigger",
        ok: false,
        errorCode: "NOT_FOUND",
        ts: Date.now(),
        command: entry.command,
      });
      return;
    }
    try {
      await command.run();
    } catch (error) {
      this.services.audit?.({
        pluginId: entry.pluginId,
        api: "keyboard.globalShortcut.trigger",
        ok: false,
        errorCode: (error as PluginApiError).code ?? "PLUGIN_ERROR",
        ts: Date.now(),
        command: entry.command,
      });
    }
  }

  private clearContributions(pluginId: string): void {
    for (const [id, cmd] of this.commands) {
      if (cmd.pluginId === pluginId) this.commands.delete(id);
    }
    for (const [name, tool] of this.tools) {
      if (tool.pluginId === pluginId) this.tools.delete(name);
    }
    for (const [protocol, adapter] of this.speechAdapters) {
      if (adapter.pluginId === pluginId) this.speechAdapters.delete(protocol);
    }
    for (const [id, skill] of this.skills) {
      if (skill.pluginId === pluginId) this.skills.delete(id);
    }
    let droppedExtension = false;
    for (const [id, extension] of this.agentExtensions) {
      if (extension.pluginId === pluginId) {
        this.agentExtensions.delete(id);
        droppedExtension = true;
      }
    }
    if (droppedExtension) this.services.agentExtensionsChanged?.();
    this.themeRegistry.clearPlugin(pluginId);
    // Closing the client kills the stdio child / drops the HTTP session, so a
    // disabled plugin leaves no process behind.
    for (const client of this.mcpClients.get(pluginId) ?? []) {
      try {
        client.close();
      } catch {
        // Teardown is best effort; a wedged transport must not block unload.
      }
    }
    this.mcpClients.delete(pluginId);
    // A gone plugin cannot receive: drop its routes so publishers stop paying
    // the fan-out cost, and reset its publish window.
    for (const [id, subscription] of this.busSubscriptions) {
      if (subscription.pluginId === pluginId) this.busSubscriptions.delete(id);
    }
    this.busRate.delete(pluginId);
    // A system-wide accelerator outlives every renderer, so it is released on
    // the same path that clears commands — disable, unload, and crash alike.
    this.services.pluginShortcuts?.releasePlugin(pluginId);
    // Same for a real-time connection: the host owns the socket, so a plugin
    // that is gone keeps neither the connection nor the frames still arriving.
    this.services.pluginSockets?.releasePlugin(pluginId);
  }

  /**
   * Index `contributes.skills` after the plugin loaded. Skills are declarative
   * (no code runs), so the manifest is the whole source of truth; the child
   * process is not consulted.
   *
   * Skills predate the permission gate, so a plugin that declares them without
   * `agent.prompt.inject` still loads — it just teaches the agent nothing.
   */
  /**
   * Index `contributes.agentExtensions`. The modules are loaded by the agent
   * sidecar at the next turn, so this only validates paths and records
   * ownership. Without `agent.extension` the plugin loads but contributes no
   * module, mirroring how skills behave without `agent.prompt.inject`.
   */
  private registerAgentExtensions(loaded: LoadedPlugin): void {
    const declared = loaded.manifest.contributes?.agentExtensions ?? [];
    if (!declared.length) return;
    const pluginId = loaded.manifest.id;
    if (!loaded.permissions.has("agent.extension")) {
      this.services.audit?.({
        pluginId,
        api: "plugin.agentExtensions.skipped",
        ok: false,
        errorCode: "PERMISSION_DENIED",
        count: declared.length,
        ts: Date.now(),
      });
      return;
    }
    let changed = false;
    for (const relative of declared) {
      const entry = resolveInsidePlugin(loaded.path, String(relative ?? "").trim());
      if (!entry || !existsSync(entry)) {
        this.services.audit?.({
          pluginId,
          api: "plugin.agentExtensions.skipped",
          ok: false,
          errorCode: "NOT_FOUND",
          ts: Date.now(),
        });
        continue;
      }
      let id = entry;
      try {
        id = realpathSync(entry);
      } catch {
        // Fall back to the resolved path; the sidecar reports a load error.
      }
      this.agentExtensions.set(id, {
        id,
        pluginId,
        pluginName: loaded.manifest.name,
        entry,
        root: loaded.path,
      });
      changed = true;
    }
    if (changed) this.services.agentExtensionsChanged?.();
  }

  private registerSkills(loaded: LoadedPlugin): void {
    const declared = loaded.manifest.contributes?.skills ?? [];
    if (!declared.length) return;
    const pluginId = loaded.manifest.id;
    if (!loaded.permissions.has("agent.prompt.inject")) {
      this.services.audit?.({
        pluginId,
        api: "plugin.skills.skipped",
        ok: false,
        errorCode: "PERMISSION_DENIED",
        count: declared.length,
        ts: Date.now(),
      });
      return;
    }

    let accepted = 0;
    for (const entry of declared) {
      if (accepted >= MAX_SKILLS_PER_PLUGIN) {
        this.services.audit?.({
          pluginId,
          api: "plugin.skills.skipped",
          ok: false,
          errorCode: "LIMIT_EXCEEDED",
          count: declared.length - accepted,
          ts: Date.now(),
        });
        break;
      }
      const contrib: PluginSkillContrib =
        typeof entry === "string" ? { path: entry } : entry;
      const relative = String(contrib.path ?? "").trim();
      if (!relative) continue;
      const skillPath = resolveInsidePlugin(loaded.path, relative);
      if (!skillPath || !existsSync(skillPath)) {
        this.skipSkill(pluginId, relative, "NOT_FOUND");
        continue;
      }
      let raw: string;
      try {
        const stats = statSync(skillPath);
        if (stats.size > MAX_SKILL_BYTES) {
          this.skipSkill(pluginId, relative, "TOO_LARGE");
          continue;
        }
        raw = readFileSync(skillPath, "utf8");
      } catch {
        this.skipSkill(pluginId, relative, "READ_FAILED");
        continue;
      }
      const parsed = parseSkillFrontmatter(raw);
      if (!parsed.body) {
        this.skipSkill(pluginId, relative, "EMPTY");
        continue;
      }
      const skillId = String(contrib.id ?? "").trim() || skillIdFromPath(relative);
      const id = pluginSkillId(pluginId, skillId);
      if (this.skills.has(id)) {
        this.skipSkill(pluginId, relative, "DUPLICATE");
        continue;
      }
      const description = (contrib.description ?? parsed.description ?? "").trim();
      this.skills.set(id, {
        id,
        pluginId,
        skillId,
        name: (contrib.name ?? parsed.name ?? skillId).trim() || skillId,
        description:
          description.length > MAX_SKILL_DESCRIPTION_CHARS
            ? `${description.slice(0, MAX_SKILL_DESCRIPTION_CHARS - 1).trimEnd()}…`
            : description,
        path: skillPath,
        bytes: Buffer.byteLength(raw, "utf8"),
      });
      accepted += 1;
    }
    if (accepted) {
      this.services.audit?.({
        pluginId,
        api: "plugin.skills.register",
        ok: true,
        count: accepted,
        ts: Date.now(),
      });
    }
  }

  private skipSkill(pluginId: string, path: string, errorCode: string): void {
    this.services.audit?.({
      pluginId,
      api: "plugin.skills.skipped",
      ok: false,
      errorCode,
      path,
      ts: Date.now(),
    });
  }

  /**
   * Connect the plugin's declared MCP servers and publish their tools under the
   * plugin's own namespace, so they travel the existing `plugin_*` tool path
   * with no extra routing (ADR 0038).
   *
   * A server that fails to answer is audited and contributes no tools; the
   * plugin still loads, and the next tool call retries the handshake.
   */
  private async registerMcpServers(loaded: LoadedPlugin): Promise<void> {
    const declared = loaded.manifest.contributes?.mcpServers ?? [];
    if (!declared.length) return;
    const pluginId = loaded.manifest.id;
    // Credentials come from the plugin's own settings, never from host env.
    let settings: Record<string, unknown> = {};
    try {
      settings = await this.hostApi(loaded).plugin.getSettings();
    } catch {
      settings = {};
    }

    const clients: McpServerClient[] = [];
    for (const raw of declared) {
      if (clients.length >= MAX_MCP_SERVERS_PER_PLUGIN) {
        this.services.audit?.({
          pluginId,
          api: "plugin.mcp.skipped",
          ok: false,
          errorCode: "LIMIT_EXCEEDED",
          count: declared.length - clients.length,
          ts: Date.now(),
        });
        break;
      }
      const parsed = validateMcpServer(raw);
      if (!parsed.ok) {
        this.skipMcpServer(pluginId, String((raw as { id?: unknown })?.id ?? ""), "PLUGIN_INVALID", parsed.error);
        continue;
      }
      const server = parsed.server;
      const permission =
        server.transport === "stdio" ? "mcp.server.local" : "mcp.server.remote";
      if (!loaded.permissions.has(permission)) {
        this.skipMcpServer(pluginId, server.id, "PERMISSION_DENIED", `missing ${permission}`);
        continue;
      }
      // An http MCP endpoint is an outbound channel like any other, so it
      // answers to the same egress decision as pi.net.fetch: the allowlist,
      // plus the install-time net.anyHost grant.
      if (server.transport === "http") {
        const url = String(server.url ?? "");
        if (!isNetUrlAllowedWithGrant(url, this.netEgressGrant(loaded))) {
          this.skipMcpServer(
            pluginId,
            server.id,
            "PERMISSION_DENIED",
            `endpoint not in manifest.net.domains: ${url}`,
          );
          continue;
        }
      }
      const refs = resolveMcpRefs(
        server.transport === "stdio" ? server.env : server.headers,
        settings,
      );
      if (!refs.ok) {
        this.skipMcpServer(pluginId, server.id, "CONFIG_MISSING", refs.error);
        continue;
      }

      const client = new McpServerClient({
        pluginId,
        rootPath: loaded.path,
        server,
        values: refs.values,
        audit: this.services.audit,
        ...this.services.mcp,
        // Re-check every redirect, not only the manifest's initial endpoint.
        assertUrlAllowed: (url) => this.assertEgress(loaded, url, "plugin.mcp.redirect"),
      });
      clients.push(client);
      let tools: Awaited<ReturnType<McpServerClient["connect"]>> = [];
      try {
        tools = await client.connect();
      } catch {
        // The client already audited the failure; leave the server toolless.
        continue;
      }
      for (const tool of tools) {
        const name = pluginMcpToolKey(server.id, tool.name);
        const fullName = pluginToolName(pluginId, name);
        this.tools.set(fullName, {
          fullName,
          pluginId,
          name,
          description:
            tool.description ?? `${server.label ?? server.id} tool "${tool.name}" (MCP)`,
          // Remote code the desktop cannot inspect; never silently auto-approved.
          risk: "medium",
          schema: tool.inputSchema,
          ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
          execute: async (toolArgs, ctx) => this.mcpCalls.run(
            ctx?.sessionId,
            (signal) => client.callTool(tool.name, toolArgs, signal),
            ctx?.signal,
          ),
        });
      }
    }
    if (clients.length) this.mcpClients.set(pluginId, clients);
  }

  private skipMcpServer(
    pluginId: string,
    serverId: string,
    errorCode: string,
    message?: string,
  ): void {
    this.services.audit?.({
      pluginId,
      api: "plugin.mcp.skipped",
      ok: false,
      errorCode,
      serverId,
      ...(message ? { message } : {}),
      ts: Date.now(),
    });
  }

  /** Declared resident services, capped so one plugin cannot hold many workers. */
  private declaredServices(loaded: LoadedPlugin): PluginServiceContrib[] {
    const declared = loaded.manifest.contributes?.services ?? [];
    return declared.slice(0, MAX_SERVICES_PER_PLUGIN);
  }

  /**
   * Start the plugin's resident services once `onLoad` returned, so the plugin
   * has had its chance to call `pi.services.register` (spec 07 §5).
   *
   * A service that refuses to start is marked failed and left alone: the plugin
   * itself stays loaded, because its commands and tools may still work.
   */
  private async startServices(loaded: LoadedPlugin): Promise<void> {
    const all = loaded.manifest.contributes?.services ?? [];
    if (!all.length) return;
    const pluginId = loaded.manifest.id;
    if (!loaded.permissions.has("background.service")) {
      this.services.audit?.({
        pluginId,
        api: "plugin.services.skipped",
        ok: false,
        errorCode: "PERMISSION_DENIED",
        count: all.length,
        ts: Date.now(),
      });
      return;
    }
    if (all.length > MAX_SERVICES_PER_PLUGIN) {
      this.services.audit?.({
        pluginId,
        api: "plugin.services.skipped",
        ok: false,
        errorCode: "LIMIT_EXCEEDED",
        count: all.length - MAX_SERVICES_PER_PLUGIN,
        ts: Date.now(),
      });
    }
    const restarts = this.restarts.get(pluginId)?.attempts ?? 0;
    for (const service of this.declaredServices(loaded)) {
      const label = service.label || service.id;
      this.setServiceState({
        pluginId,
        serviceId: service.id,
        label,
        state: "starting",
        restarts,
      });
      try {
        await this.sendToChild(
          loaded,
          { t: "call", method: "service.start", payload: { id: service.id } },
          SERVICE_START_TIMEOUT_MS,
        );
        this.setServiceState({
          pluginId,
          serviceId: service.id,
          label,
          state: "running",
          restarts,
        });
        this.services.audit?.({
          pluginId,
          api: "plugin.service.start",
          ok: true,
          serviceId: service.id,
          ts: Date.now(),
        });
      } catch (error) {
        this.setServiceState({
          pluginId,
          serviceId: service.id,
          label,
          state: "failed",
          restarts,
          message: (error as Error).message,
        });
        this.services.audit?.({
          pluginId,
          api: "plugin.service.start",
          ok: false,
          serviceId: service.id,
          errorCode: (error as PluginApiError).code ?? "SERVICE_START_FAILED",
          message: (error as Error).message,
          ts: Date.now(),
        });
      }
    }
    // Surviving the grace window means the backoff can start from zero again.
    if (restarts > 0) this.scheduleHealthyReset(pluginId);
  }

  /** Ask the child to stop its services, then forget them: the plugin is going. */
  private async stopServices(loaded: LoadedPlugin): Promise<void> {
    const pluginId = loaded.manifest.id;
    for (const service of this.declaredServices(loaded)) {
      const key = serviceStateKey(pluginId, service.id);
      const current = this.serviceStates.get(key);
      if (!current) continue;
      if (current.state === "running" || current.state === "starting") {
        try {
          await this.sendToChild(
            loaded,
            { t: "call", method: "service.stop", payload: { id: service.id } },
            PLUGIN_HOOK_TIMEOUT_MS,
          );
        } catch {
          // The child is killed right after this; a stuck stop must not block.
        }
      }
      this.serviceStates.delete(key);
      this.services.onServiceChange?.({ ...current, state: "stopped", updatedAt: Date.now() });
      this.services.audit?.({
        pluginId,
        api: "plugin.service.stop",
        ok: true,
        serviceId: service.id,
        ts: Date.now(),
      });
    }
  }

  private markServices(
    loaded: LoadedPlugin,
    state: PluginServiceStatus["state"],
    restarts: number,
    message?: string,
  ): void {
    for (const service of this.declaredServices(loaded)) {
      this.setServiceState({
        pluginId: loaded.manifest.id,
        serviceId: service.id,
        label: service.label || service.id,
        state,
        restarts,
        ...(message ? { message } : {}),
      });
    }
  }

  private setServiceState(status: Omit<PluginServiceStatus, "updatedAt">): void {
    const next: PluginServiceStatus = { ...status, updatedAt: Date.now() };
    this.serviceStates.set(serviceStateKey(status.pluginId, status.serviceId), next);
    this.services.onServiceChange?.(next);
  }

  private scheduleHealthyReset(pluginId: string): void {
    const record = this.restarts.get(pluginId);
    if (!record) return;
    if (record.healthy) clearTimeout(record.healthy);
    record.healthy = setTimeout(() => {
      this.restarts.delete(pluginId);
    }, SERVICE_HEALTHY_MS);
    // Supervision must never be the reason the process stays alive.
    record.healthy.unref?.();
  }

  private cancelRestarts(pluginId: string): void {
    const record = this.restarts.get(pluginId);
    if (!record) return;
    if (record.timer) clearTimeout(record.timer);
    if (record.healthy) clearTimeout(record.healthy);
    this.restarts.delete(pluginId);
  }

  /**
   * Fan one message out to the plugins subscribed to its topic (spec 07 §3).
   *
   * The publisher is excluded: a plugin talking to itself needs no bus, and
   * echoing its own messages back is a surprising default. Delivery is
   * fire-and-forget — a slow or wedged subscriber must never stall the sender.
   */
  private async busPublish(
    loaded: LoadedPlugin,
    topic: unknown,
    payload?: unknown,
  ): Promise<{ ok: true; delivered: number }> {
    const pluginId = loaded.manifest.id;
    this.assertPermission(loaded, "bus.publish");
    const name = String(topic ?? "");
    if (!isValidBusTopic(name)) {
      throw apiError("INVALID_ARGUMENT", `invalid bus topic: ${name}`);
    }
    if (!busTopicAllowed(loaded.manifest.contributes?.bus?.publish, name)) {
      this.auditBus(pluginId, "bus.publish", false, name, "TOPIC_NOT_DECLARED");
      throw apiError("PERMISSION_DENIED", `topic not declared for publish: ${name}`);
    }
    let encoded: string;
    try {
      encoded = JSON.stringify(payload ?? null);
    } catch {
      throw apiError("INVALID_ARGUMENT", "bus payload is not serializable");
    }
    if (Buffer.byteLength(encoded, "utf8") > MAX_BUS_PAYLOAD_BYTES) {
      this.auditBus(pluginId, "bus.publish", false, name, "PAYLOAD_TOO_LARGE");
      throw apiError("INVALID_ARGUMENT", "bus payload too large");
    }
    if (this.busRateExceeded(pluginId)) {
      this.auditBus(pluginId, "bus.publish", false, name, "RATE_LIMITED");
      throw apiError("RATE_LIMITED", "bus publish rate exceeded");
    }

    const message = {
      topic: name,
      from: pluginId,
      payload: payload ?? undefined,
      at: new Date().toISOString(),
    };
    let delivered = 0;
    for (const subscription of this.busSubscriptions.values()) {
      if (subscription.pluginId === pluginId) continue;
      if (!matchesBusTopic(subscription.pattern, name)) continue;
      const target = this.loaded.get(subscription.pluginId);
      if (!target?.child || target.disposing) continue;
      try {
        target.child.postMessage({
          t: "event",
          event: "bus.message",
          subscriptionId: subscription.id,
          message,
        });
        delivered += 1;
      } catch {
        // The subscriber is going away; its subscription dies with it.
      }
    }
    this.services.audit?.({
      pluginId,
      api: "plugin.bus.publish",
      ok: true,
      topic: name,
      delivered,
      ts: Date.now(),
    });
    return { ok: true, delivered };
  }

  private async busSubscribe(
    loaded: LoadedPlugin,
    pattern: unknown,
  ): Promise<{ subscriptionId: string; pattern: string }> {
    const pluginId = loaded.manifest.id;
    this.assertPermission(loaded, "bus.subscribe");
    const name = String(pattern ?? "");
    if (!isValidBusTopicPattern(name)) {
      throw apiError("INVALID_ARGUMENT", `invalid bus topic pattern: ${name}`);
    }
    if (!busSubscribeAllowed(loaded.manifest.contributes?.bus?.subscribe, name)) {
      this.auditBus(pluginId, "bus.subscribe", false, name, "TOPIC_NOT_DECLARED");
      throw apiError("PERMISSION_DENIED", `topic not declared for subscribe: ${name}`);
    }
    let held = 0;
    for (const subscription of this.busSubscriptions.values()) {
      if (subscription.pluginId === pluginId) held += 1;
    }
    if (held >= MAX_BUS_SUBSCRIPTIONS_PER_PLUGIN) {
      this.auditBus(pluginId, "bus.subscribe", false, name, "LIMIT_EXCEEDED");
      throw apiError("LIMIT_EXCEEDED", "too many bus subscriptions");
    }
    const id = `bus${this.nextBusSubscription++}`;
    this.busSubscriptions.set(id, { id, pluginId, pattern: name });
    this.auditBus(pluginId, "bus.subscribe", true, name);
    return { subscriptionId: id, pattern: name };
  }

  private async busUnsubscribe(
    loaded: LoadedPlugin,
    subscriptionId: unknown,
  ): Promise<{ ok: true }> {
    const id = String(subscriptionId ?? "");
    const subscription = this.busSubscriptions.get(id);
    // Only the owner may drop a subscription, and dropping twice is fine.
    if (subscription && subscription.pluginId === loaded.manifest.id) {
      this.busSubscriptions.delete(id);
      this.auditBus(loaded.manifest.id, "bus.unsubscribe", true, subscription.pattern);
    }
    return { ok: true };
  }

  /** Rolling publish window per plugin; the first publish opens the window. */
  private busRateExceeded(pluginId: string): boolean {
    return rateWindowExceeded(
      this.busRate,
      pluginId,
      Date.now(),
      BUS_RATE_WINDOW_MS,
      MAX_BUS_PUBLISH_PER_WINDOW,
    );
  }

  private auditBus(
    pluginId: string,
    api: string,
    ok: boolean,
    topic: string,
    errorCode?: string,
  ): void {
    this.services.audit?.({
      pluginId,
      api: `plugin.${api}`,
      ok,
      topic,
      ...(errorCode ? { errorCode } : {}),
      ts: Date.now(),
    });
  }

  /**
   * The plugin's egress allowlist. A malformed `net.domains` degrades to "no
   * egress" rather than "all egress": validateManifest already rejects it at
   * install, so reaching this fallback means the manifest changed underneath us.
   */
  private netDomains(loaded: LoadedPlugin): string[] {
    const parsed = parseNetDomains(loaded.manifest.net?.domains);
    return parsed.ok ? (parsed.domains ?? []) : [];
  }

  /**
   * The plugin's egress decision input: its allowlist plus whether the user
   * granted `net.anyHost` at install. One shape for every chokepoint so the
   * grant means the same thing everywhere.
   */
  private netEgressGrant(loaded: LoadedPlugin): PluginNetEgressGrant {
    return {
      domains: this.netDomains(loaded),
      anyHost: loaded.permissions.has("net.anyHost"),
    };
  }

  /**
   * Confine one outbound URL to the allowlist. Reading a secret only becomes a
   * leak when it can leave, so every host-owned egress path funnels through
   * here — an undeclared `net.domains` means nothing leaves at all, unless the
   * install-time `net.anyHost` grant lifted the allowlist.
   */
  private assertEgress(loaded: LoadedPlugin, url: string, api: string): void {
    const grant = this.netEgressGrant(loaded);
    if (isNetUrlAllowedWithGrant(url, grant)) return;
    this.refuseEgress(loaded, url, api, grant.domains);
  }

  /**
   * The socket half of the same check: `ws` and `wss` are admissible schemes,
   * the allowlist and the audit entry are identical, and refusing here means
   * the transport never opens a connection to an undeclared host.
   */
  private assertSocketEgress(loaded: LoadedPlugin, url: string): void {
    const grant = this.netEgressGrant(loaded);
    if (isNetSocketUrlAllowedWithGrant(url, grant)) return;
    this.refuseEgress(loaded, url, "net.websocket.connect", grant.domains);
  }

  /** One refusal path for both schemes: same audit shape, same message. */
  private refuseEgress(
    loaded: LoadedPlugin,
    url: string,
    api: string,
    domains: readonly string[],
  ): void {
    let host = url;
    try {
      host = new URL(url).hostname || url;
    } catch {
      // Keep the raw value; the audit entry is more useful than a parse error.
    }
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api,
      ok: false,
      errorCode: "PERMISSION_DENIED",
      url,
      ts: Date.now(),
    });
    throw apiError(
      "PERMISSION_DENIED",
      domains.length
        ? `host not in manifest.net.domains: ${host}`
        : `plugin declares no manifest.net.domains; ${host} is unreachable`,
    );
  }

  /**
   * Forward one socket event to the plugin that owns the socket, when it is
   * still loaded. A frame that arrives after unload is dropped rather than
   * queued for a process that no longer exists.
   */
  deliverSocketEvent(pluginId: string, event: PluginSocketEvent): void {
    const loaded = this.loaded.get(pluginId);
    if (!loaded?.child) return;
    // Addressed to the owner only: frames are one plugin's data and must never
    // reach another plugin's process, which a fan-out would do.
    try {
      loaded.child.postMessage({
        t: "event",
        event: `net:websocket:${event.type}`,
        args: [event],
      });
    } catch (error) {
      this.services.audit?.({
        pluginId,
        api: "net.websocket.deliver",
        ok: false,
        errorCode: "PLUGIN_UNREACHABLE",
        message: (error as Error).message,
        ts: Date.now(),
      });
    }
  }

  private inFlightTool(pluginId: string): PluginToolInvocation | undefined {
    const loaded = this.loaded.get(pluginId);
    return loaded ? this.toolInvocations.current(loaded) : undefined;
  }

  /**
   * `ui.revealView`: open one of the plugin's own views in a session's work
   * panel.
   *
   * The plugin names a view and a subject; the host decides where the view
   * appears. Every refusal here replaces a guess: `ui.view` must be held, a
   * `viewId` must resolve to exactly one declared view, a subject must stay
   * bounded, and a named session must still be the one the user is looking at.
   * A work-panel tab belongs to a session, so a stale request would open a
   * panel nobody is watching — refusing it is the whole point of the call.
   */
  private async revealWorkPanelView(
    loaded: LoadedPlugin,
    input?: PluginRevealViewInput,
  ): Promise<void> {
    this.assertPermission(loaded, "ui.view");
    const views = loaded.manifest.contributes?.views ?? [];
    if (views.length === 0) {
      throw apiError("NOT_FOUND", "plugin does not declare a work panel view");
    }
    if (!this.services.isPluginActiveInProject?.(loaded.manifest.id)) {
      throw apiError("PERMISSION_DENIED", "plugin is not active in this project");
    }
    const requested = typeof input?.viewId === "string" ? input.viewId.trim() : "";
    const view = requested
      ? views.find((candidate) => candidate?.id === requested)
      : views.length === 1
        ? views[0]
        : undefined;
    if (!view) {
      throw apiError(
        requested ? "NOT_FOUND" : "INVALID_ARGUMENT",
        requested
          ? `plugin has no view: ${requested}`
          : "viewId is required when the plugin declares more than one view",
      );
    }
    const location = typeof input?.location === "string" ? input.location.trim() : "";
    if (location.length > MAX_VIEW_LOCATION_CHARS) {
      throw apiError(
        "INVALID_ARGUMENT",
        `location must be at most ${MAX_VIEW_LOCATION_CHARS} characters`,
      );
    }
    const named = typeof input?.sessionId === "string" ? input.sessionId.trim() : "";
    const active = this.services.getActiveSession?.() ?? null;
    const sessionId = named || active?.sessionId || "";
    if (!sessionId) {
      throw apiError("INVALID_ARGUMENT", "no session is active");
    }
    if (named && active?.sessionId !== named) {
      throw apiError("INVALID_ARGUMENT", "the session is no longer the active one");
    }
    if (!this.services.revealView) {
      throw apiError("UNSUPPORTED", "host api not available: ui.revealView");
    }
    await this.services.revealView({
      pluginId: loaded.manifest.id,
      viewId: view.id,
      sessionId,
      location: location || null,
    });
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "ui.revealView",
      ok: true,
      ts: Date.now(),
    });
  }
  /**
   * `pi.composer.suggest`: one line into the composer of the session the user
   * is looking at (`composer.suggest`, ADR 0333).
   *
   * The plugin names the session and the turn its text answers. Nothing here
   * can fail the plugin for a place that will not show it: the text is shaped
   * rather than refused, and "not shown" comes back as a reason the plugin can
   * log. What does throw is a broken call — no session id, no text left after
   * shaping, a lifetime that is not a number — like every other host API.
   */
  private async suggestComposer(
    loaded: LoadedPlugin,
    input?: PluginComposerSuggestInput,
  ): Promise<PluginComposerSuggestResult> {
    this.assertPermission(loaded, "composer.suggest");
    const raw = input && typeof input === "object" ? input : ({} as PluginComposerSuggestInput);
    const sessionId = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
    if (!sessionId || sessionId.length > MAX_SESSION_ID_CHARS) {
      throw apiError("INVALID_PARAMS", "sessionId must be a non-empty string");
    }
    const turnId = typeof raw.turnId === "string" ? raw.turnId.trim() : "";
    if (turnId.length > MAX_SESSION_ID_CHARS) {
      throw apiError("INVALID_PARAMS", "turnId must be at most 128 characters");
    }
    const text = composerSuggestionText(raw.text);
    if (!text) throw apiError("INVALID_PARAMS", "text must contain at least one visible character");
    const ttlMs = composerSuggestionTtl(raw.ttlMs);
    // A plugin scoped to another project is not part of this conversation, so
    // it does not get to write into the composer the user is looking at.
    if (!this.services.isPluginActiveInProject?.(loaded.manifest.id)) {
      return { shown: false, reason: "session-not-visible" };
    }
    if (!this.services.suggestComposer) {
      throw apiError("UNSUPPORTED", "host api not available: composer.suggest");
    }
    const result = await this.services.suggestComposer({
      pluginId: loaded.manifest.id,
      sessionId,
      ...(turnId ? { turnId } : {}),
      text,
      ttlMs,
    });
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "composer.suggest",
      ok: true,
      sessionId,
      shown: result.shown,
      ...(result.shown ? {} : { reason: result.reason }),
      ts: Date.now(),
    });
    return result;
  }

  /**
   * `pi.composer.clearSuggestion`: drop the caller's own line. Nothing is shown
   * when it is already gone, so the answer never depends on what the shell had.
   */
  private clearComposerSuggestion(
    loaded: LoadedPlugin,
    input?: PluginComposerClearSuggestionInput,
  ): { ok: true } {
    this.assertPermission(loaded, "composer.suggest");
    const sessionId = typeof input?.sessionId === "string" ? input.sessionId.trim() : "";
    if (sessionId.length > MAX_SESSION_ID_CHARS) {
      throw apiError("INVALID_PARAMS", "sessionId must be at most 128 characters");
    }
    this.services.clearComposerSuggestion?.(loaded.manifest.id, sessionId || undefined);
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "composer.clearSuggestion",
      ok: true,
      sessionId: sessionId || null,
      ts: Date.now(),
    });
    return { ok: true };
  }

  /**
   * Per-plugin data directory. Host-owned; the fs API cannot reach it.
   *
   * Electron main publishes the resolved data directory to
   * `LOOM_DATA_DIR` at boot, so this reads the installation's own root
   * and a development host never writes plugin data into the packaged
   * profile's tree (D236).
   */
  private pluginDataDir(pluginId: string): string {
    const root = desktopDataDir();
    return join(root, "plugins", "data", pluginId.replace(/[^a-zA-Z0-9._-]/g, "_"));
  }

  private browserSessionId(pluginId?: string): string | undefined {
    const invocation = pluginId ? this.inFlightTool(pluginId) : undefined;
    if (!invocation) return undefined;
    const sessionId = invocation.sessionId.trim();
    if (!sessionId) throw apiError("INVALID_ARGUMENT", "Browser tool calls require a session.");
    return sessionId;
  }

  private assertPermission(loaded: LoadedPlugin, perm: string): void {
    this.toolInvocations.current(loaded);
    if (!loaded.permissions.has(perm)) {
      this.services.audit?.({
        pluginId: loaded.manifest.id,
        api: perm,
        ok: false,
        errorCode: "PERMISSION_DENIED",
        ts: Date.now(),
      });
      throw apiError("PERMISSION_DENIED", `missing permission: ${perm}`);
    }
  }

  /** Host-side implementation of the allowlisted APIs; shared with panel bridge. */
  /**
   * The audio surface fails closed. The permission gate runs first, so an
   * ungranted plugin gets the same `PERMISSION_DENIED` as every other API, and a
   * granted one gets an audited `UNSUPPORTED` instead of a silent success or an
   * uncoded crash. Nothing here touches a device.
   */
  private refuseAudio(loaded: LoadedPlugin, api: string): never {
    this.assertPermission(
      loaded,
      AUDIO_PLAYBACK_APIS.has(api) ? "audio.playback.background" : "audio.capture.background",
    );
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api,
      ok: false,
      errorCode: "UNSUPPORTED",
      ts: Date.now(),
    });
    throw apiError("UNSUPPORTED", `host api not available: ${api}`);
  }

  private hostApi(loaded: LoadedPlugin, browserContext?: { sessionId: string; tabId: string }) {
    const pluginId = loaded.manifest.id;
    const pluginPath = loaded.path;

    const dataPath = () => {
      const dir = this.pluginDataDir(pluginId);
      mkdirSync(dir, { recursive: true });
      return dir;
    };

    return {
      app: {
        getVersion: async () => this.services.getAppVersion?.() ?? "0.2.1",
        getLocale: async () => this.services.getLocale?.() ?? "en",
        getAppearance: async () =>
          this.services.getAppearance?.() ?? {
            theme: "system",
            base: "system",
            locale: this.services.getLocale?.() ?? "en",
            pluginTheme: null,
          },
        setTheme: async (themeId: string) => {
          this.assertPermission(loaded, "ui.theme");
          const raw = String(themeId ?? "").trim();
          const isBuiltin =
            raw === "system" || raw === "light" || raw === "dark";
          if (!isBuiltin && !this.themeRegistry.hasTheme(raw)) {
            throw apiError("INVALID_ARGUMENT", `unknown theme id: ${raw || "(empty)"}`);
          }
          if (!this.services.setThemePreference) {
            throw apiError("UNSUPPORTED", "host api not available: app.setTheme");
          }
          await this.services.setThemePreference(raw);
          this.services.audit?.({
            pluginId,
            api: "app.setTheme",
            ok: true,
            theme: raw,
            ts: Date.now(),
          });
        },
      },
      themes: this.themeRegistry.hostApiFor(loaded),
      plugin: {
        getId: () => pluginId,
        getManifest: () => loaded.manifest,
        getSettings: async () => {
          const defaults: Record<string, unknown> = {};
          for (const s of loaded.manifest.contributes?.settings ?? []) {
            defaults[s.key] = s.default;
          }
          const file = join(dataPath(), "settings.json");
          if (!existsSync(file)) return defaults;
          try {
            const stored = JSON.parse(readFileSync(file, "utf8"));
            if (stored && typeof stored === "object") delete stored[THEME_VARIABLES_SETTINGS_KEY];
            return { ...defaults, ...stored };
          } catch {
            return defaults;
          }
        },
        setSettings: async (partial: Record<string, unknown>) => {
          const current = await this.hostApi(loaded).plugin.getSettings();
          const next = { ...current, ...partial };
          delete next[THEME_VARIABLES_SETTINGS_KEY];
          const file = join(dataPath(), "settings.json");
          try {
            // Settings writes are whole-file; keep host-owned theme variables
            // that getSettings deliberately hides from the plugin.
            const stored = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
            if (stored && typeof stored === "object" && stored[THEME_VARIABLES_SETTINGS_KEY] !== undefined) {
              next[THEME_VARIABLES_SETTINGS_KEY] = stored[THEME_VARIABLES_SETTINGS_KEY];
            }
          } catch {
            // An unreadable file was already treated as empty by getSettings.
          }
          writeFileSync(file, JSON.stringify(next, null, 2), "utf8");
        },
        getDataPath: async () => dataPath(),
      },
      ui: {
        openPanel: async (options?: { title?: string }) => {
          this.assertPermission(loaded, "ui.panel");
          const panel = loaded.manifest.ui?.panel;
          if (!panel) throw apiError("NOT_FOUND", "plugin does not declare ui.panel");
          const htmlPath = resolveInsidePlugin(pluginPath, panel);
          if (!htmlPath) {
            throw apiError("INVALID_PARAMS", `panel html must stay inside the plugin: ${panel}`);
          }
          if (!existsSync(htmlPath)) {
            throw apiError("NOT_FOUND", `panel html missing: ${panel}`);
          }
          await this.services.openPanel({
            pluginId,
            title:
              options?.title ||
              resolvePluginLocalizedString(
                loaded.manifest.ui?.title,
                this.services.getLocale?.(),
                loaded.manifest.name,
              ),
            shape: loaded.manifest.ui?.shape,
            alwaysOnTop: loaded.manifest.ui?.alwaysOnTop,
            resizable: loaded.manifest.ui?.resizable,
            width: loaded.manifest.ui?.width ?? 480,
            height: loaded.manifest.ui?.height ?? 360,
            htmlPath,
            netDomains: this.netDomains(loaded),
            netAnyHost: loaded.permissions.has("net.anyHost"),
            allowMicrophone: loaded.permissions.has("ui.microphone"),
            ...(loaded.development ? { development: true } : {}),
            pluginRootPath: loaded.path,
          });
          this.services.audit?.({
            pluginId,
            api: "ui.openPanel",
            ok: true,
            ts: Date.now(),
          });
        },
        closePanel: async () => {
          await this.services.closePanel(pluginId);
        },
        showToast: async (message: string, level?: "info" | "warn" | "error") => {
          this.services.showToast(message, level);
        },
        notify: async (input: { title: string; body?: string }) => {
          this.assertPermission(loaded, "notify");
          this.services.notify(input);
        },
        getNotificationPermission: async () => {
          this.assertPermission(loaded, "notify");
          return this.services.getNotificationPermission();
        },
        requestNotificationPermission: async () => {
          this.assertPermission(loaded, "notify");
          return this.services.requestNotificationPermission();
        },
        showNativeNotification: async (input: PluginNativeNotificationInput) => {
          this.assertPermission(loaded, "notify");
          return this.services.showNativeNotification(input);
        },
        /** Show one of this plugin's own views in a session's work panel. */
        revealView: async (input?: PluginRevealViewInput) =>
          this.revealWorkPanelView(loaded, input),
      },
      composer: {
        /**
         * One dismissible line in the placeholder layer of the composer the
         * user is looking at (`composer.suggest`, ADR 0333).
         */
        suggest: async (input?: PluginComposerSuggestInput) =>
          this.suggestComposer(loaded, input),
        clearSuggestion: async (input?: PluginComposerClearSuggestionInput) =>
          this.clearComposerSuggestion(loaded, input),
      },
      workspace: {
        get: async () => {
          // The enriched payload carries the project group behind the visible
          // workspace (ADR 0263); the path-only fallback keeps `get` working for
          // any caller whose services never bound the richer provider.
          const info = this.services.getWorkspaceInfo?.();
          if (info !== undefined) return info;
          const path = this.services.getWorkspacePath();
          if (!path) return null;
          return { path, name: path.split(/[\\/]/).filter(Boolean).at(-1) || path };
        },
      },
      desktop: {
        listOperations: async () => {
          this.assertPermission(loaded, "desktop.control");
          const controller = this.services.desktopControl;
          if (!controller) {
            throw apiError("UNSUPPORTED", "host api not available: desktop.listOperations");
          }
          const operations = controller.operations;
          this.services.audit?.({
            pluginId,
            api: "desktop.listOperations",
            ok: true,
            count: operations.length,
            ts: Date.now(),
          });
          return operations.map(({ id, description, risk }) => ({ id, description, risk }));
        },
        invoke: async (rawInput: unknown) => {
          this.assertPermission(loaded, "desktop.control");
          if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
            throw apiError("INVALID_PARAMS", "desktop.invoke input must be an object");
          }
          const input = rawInput as Record<string, unknown>;
          const operation = typeof input.operation === "string" ? input.operation : "";
          const args = input.args === undefined ? [] : input.args;
          if (!Array.isArray(args)) {
            throw apiError("INVALID_PARAMS", "desktop.invoke args must be an array");
          }
          if (!this.services.desktopControl) {
            throw apiError("UNSUPPORTED", "host api not available: desktop.invoke");
          }
          if (operation === "session/create") {
            const createInput = args[0];
            const inheritedParent =
              createInput && typeof createInput === "object" && !Array.isArray(createInput)
                ? (createInput as Record<string, unknown>).inheritPermissionFromSessionId
                : undefined;
            if (inheritedParent !== undefined && inheritedParent !== null) {
              const callerSessionId = this.inFlightTool(pluginId)?.sessionId?.trim();
              if (
                typeof inheritedParent !== "string" ||
                !callerSessionId ||
                inheritedParent.trim() !== callerSessionId
              ) {
                throw apiError(
                  "PERMISSION_DENIED",
                  "permission inheritance must name the current parent session",
                );
              }
            }
          }
          const operationInfo = this.services.desktopControl.operations.find(
            (candidate) => candidate.id === operation,
          );
          // The controller's `confirm` flag is an acknowledgement by the
          // caller, not a decision by the user. A plugin can set it at will,
          // so a dangerous operation additionally needs the host's native
          // consent; a host without that service refuses outright.
          if (operationInfo?.risk === "dangerous") {
            if (input.confirm !== true) {
              throw apiError(
                "CONFIRMATION_REQUIRED",
                `confirm=true is required for ${operation}`,
              );
            }
            const consent = this.services.confirmDesktopControl;
            const granted = consent
              ? await consent({
                  pluginId,
                  pluginName: resolvePluginLocalizedString(
                    loaded.manifest.name,
                    this.services.getLocale?.(),
                    pluginId,
                  ),
                  operation,
                  description: operationInfo.description,
                  args,
                })
              : false;
            if (!granted) {
              this.services.audit?.({
                pluginId,
                api: "desktop.invoke",
                operation,
                risk: operationInfo.risk,
                ok: false,
                errorCode: "PERMISSION_DENIED",
                ts: Date.now(),
              });
              throw apiError(
                "PERMISSION_DENIED",
                consent
                  ? `user declined ${operation}`
                  : `${operation} needs a user confirmation this host cannot show`,
              );
            }
          }
          try {
            const invocation = this.inFlightTool(pluginId);
            const result = await this.services.desktopControl.invoke({
              operation,
              args,
              confirm: input.confirm === true,
              source: "plugin",
              pluginContext: {
                pluginId,
                ...(invocation?.sessionId ? { sessionId: invocation.sessionId } : {}),
                ...(invocation?.turnId ? { turnId: invocation.turnId } : {}),
                ...(invocation ? { invocationId: invocation.id } : {}),
              },
              ...(invocation ? { signal: invocation.signal } : {}),
            } satisfies McpControlInvokeInput);
            this.services.audit?.({
              pluginId,
              api: "desktop.invoke",
              operation,
              risk: operationInfo?.risk,
              ok: true,
              ts: Date.now(),
            });
            return result;
          } catch (error) {
            this.services.audit?.({
              pluginId,
              api: "desktop.invoke",
              operation,
              risk: operationInfo?.risk,
              ok: false,
              errorCode: (error as { code?: unknown })?.code,
              ts: Date.now(),
            });
            throw error;
          }
        },
      },
      fs: this.fsHost.forPlugin(loaded),
      clipboard: {
        readText: async () => {
          this.assertPermission(loaded, "clipboard.read");
          const text = await this.services.readClipboard();
          this.services.audit?.({
            pluginId,
            api: "clipboard.readText",
            ok: true,
            ts: Date.now(),
          });
          return text;
        },
        writeText: async (text: string) => {
          this.assertPermission(loaded, "clipboard.write");
          await this.services.writeClipboard(text);
          this.services.audit?.({
            pluginId,
            api: "clipboard.writeText",
            ok: true,
            ts: Date.now(),
          });
        },
        getHistory: async () => {
          this.assertPermission(loaded, "clipboard.read");
          try {
            const history = await this.services.readClipboardHistory();
            this.services.audit?.({
              pluginId,
              api: "clipboard.getHistory",
              ok: true,
              entryCount: history.length,
              ts: Date.now(),
            });
            return history;
          } catch (error) {
            this.services.audit?.({
              pluginId,
              api: "clipboard.getHistory",
              ok: false,
              errorCode: (error as PluginApiError).code ?? "INTERNAL",
              ts: Date.now(),
            });
            throw error;
          }
        },
      },
      shell: {
        openExternal: async (url: string) => {
          this.assertPermission(loaded, "shell.openExternal");
          const allowed = parseAllowedExternalUrl(url);
          if (!allowed) {
            throw apiError("INVALID_ARGUMENT", "only http(s)/mailto URLs allowed");
          }
          await this.services.openExternal(allowed);
          this.services.audit?.({
            pluginId,
            api: "shell.openExternal",
            ok: true,
            ts: Date.now(),
            url,
          });
        },
      },
      /**
       * Background audio is declared, gated, and not implemented: the host has
       * no device backend yet, so every call runs the permission gate and then
       * answers with a coded `UNSUPPORTED`. That is the contract a plugin can
       * branch on — without it a call would fail as a bare `TypeError` with no
       * `code` at all, and nothing would reach the audit log.
       */
      audio: {
        getInputDevices: async () => this.refuseAudio(loaded, "audio.getInputDevices"),
        openInput: async () => this.refuseAudio(loaded, "audio.openInput"),
        closeInput: async () => this.refuseAudio(loaded, "audio.closeInput"),
        getCaptureState: async () => this.refuseAudio(loaded, "audio.getCaptureState"),
        onInputFrame: async () => this.refuseAudio(loaded, "audio.onInputFrame"),
        offInputFrame: async () => this.refuseAudio(loaded, "audio.offInputFrame"),
        openOutput: async () => this.refuseAudio(loaded, "audio.openOutput"),
        writeOutput: async () => this.refuseAudio(loaded, "audio.writeOutput"),
        stopOutput: async () => this.refuseAudio(loaded, "audio.stopOutput"),
        closeOutput: async () => this.refuseAudio(loaded, "audio.closeOutput"),
      },
      net: {
        getCapabilities: async () => ({ fetchRedirectModes: ["follow", "error", "manual"] }),
        fetch: async (input: {
          url: string;
          method?: string;
          headers?: Record<string, string>;
          body?: string;
          timeoutMs?: number;
          redirect?: unknown;
        }) => {
          this.assertPermission(loaded, "net.fetch");
          const redirect = parseFetchRedirect(input.redirect);
          try {
            const { url, result } = await pluginNetFetch(
              { ...input, redirect },
              (url) => this.assertEgress(loaded, url, "net.fetch"),
              this.services.fetch,
            );
            this.services.audit?.(netFetchAuditEntry(pluginId, url, result.status, result.headers));
            return result;
          } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "REDIRECT_DISALLOWED") {
              this.services.audit?.({ pluginId, api: "net.fetch", ok: false,
                errorCode: error.code, ts: Date.now() });
            }
            throw error;
          }
        },
      },
      bus: {
        publish: async (topic: string, payload?: unknown) => this.busPublish(loaded, topic, payload),
        subscribe: async (pattern: string) => this.busSubscribe(loaded, pattern),
        unsubscribe: async (subscriptionId: string) =>
          this.busUnsubscribe(loaded, subscriptionId),
      },
      browser: {
        reveal: async () => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          await this.services.browser.reveal(this.browserSessionId(pluginId));
          this.services.audit?.({
            pluginId,
            api: "browser.reveal",
            ok: true,
            ts: Date.now(),
          });
        },
        navigate: async (input: { url?: string; path?: string } = {}) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          const result = await this.services.browser.navigate(
            input,
            browserContext?.sessionId ?? this.browserSessionId(pluginId),
            browserContext?.tabId,
          );
          this.services.audit?.({
            pluginId,
            api: "browser.navigate",
            ok: true,
            ts: Date.now(),
          });
          return result;
        },
        action: (input: "back" | "forward" | "reload" | "stop" | { action?: string }) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          const action = typeof input === "string" ? input : String(input?.action ?? "");
          if (
            action === "back" ||
            action === "forward" ||
            action === "reload" ||
            action === "stop"
          ) {
            this.services.browser.action(action, this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
          }
        },
        setBounds: (hole: unknown) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          return this.services.browser.setBounds(pluginId, hole);
        },
        setVisible: (input: boolean | { visible?: boolean }) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          const visible = typeof input === "boolean" ? input : input?.visible === true;
          this.services.browser.setVisible(pluginId, visible);
        },
        getState: () => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          return this.services.browser.getState(this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
        },
        openExternal: () => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          this.services.browser.openExternal(this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
          this.services.audit?.({
            pluginId,
            api: "browser.openExternal",
            ok: true,
            ts: Date.now(),
          });
        },
        snapshot: async () => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          return this.services.browser.snapshot(this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
        },
        screenshot: async (input?: { fullPage?: boolean }) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          return this.services.browser.screenshot(
            input,
            this.browserSessionId(pluginId) ?? browserContext?.sessionId,
            browserContext?.tabId,
          );
        },
        click: async (input: string | { uid?: string }) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          const uid = typeof input === "string" ? input : String(input?.uid ?? "");
          await this.services.browser.click(uid, this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
        },
        fill: async (
          input: string | { uid?: string; text?: string },
          textArg?: string,
        ) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          const uid = typeof input === "string" ? input : String(input?.uid ?? "");
          const text = typeof input === "string" ? String(textArg ?? "") : String(input?.text ?? "");
          await this.services.browser.fill(uid, text, this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
        },
        evaluate: async (input: string | { expression?: string }) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          const expression = typeof input === "string" ? input : String(input?.expression ?? "");
          this.services.audit?.({
            pluginId,
            api: "browser.evaluate",
            ok: true,
            ts: Date.now(),
          });
          return this.services.browser.evaluate(expression, this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
        },
        setElementPicker: async (input: { armed?: boolean }) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          await this.services.browser.setElementPicker(
            input?.armed === true,
            this.browserSessionId(pluginId) ?? browserContext?.sessionId,
            browserContext?.tabId,
          );
        },
        console: (input?: number | { limit?: number }) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          const limit = typeof input === "number" ? input : input?.limit;
          return this.services.browser.console(limit, this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
        },
        cdp: async (
          input: string | { method?: string; params?: unknown },
          paramsArg?: unknown,
        ) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          const method = typeof input === "string" ? input : String(input?.method ?? "");
          const params = typeof input === "string" ? paramsArg : input?.params;
          this.services.audit?.({
            pluginId,
            api: "browser.cdp",
            ok: true,
            ts: Date.now(),
            method,
          });
          return this.services.browser.cdp(method, params, this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
        },
      },
    };
  }
}

/**
 * Which audio permission each declared method belongs to. Capture and playback
 * are separate grants, so a playback-only plugin must not be told that a
 * capture method exists.
 */
const AUDIO_PLAYBACK_APIS = new Set([
  "audio.openOutput",
  "audio.writeOutput",
  "audio.stopOutput",
  "audio.closeOutput",
]);
