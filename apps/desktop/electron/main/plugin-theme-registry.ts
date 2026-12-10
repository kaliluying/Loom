/**
 * Plugin theme registry, asset map, variable storage, and `pi.themes.*` host API.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { Stats } from "node:fs";
import { join } from "node:path";
import {
  formatPluginThemeVariables,
  isExternalThemeAssetPath,
  normalizePluginThemeVariableValues,
  normalizeThemeAssetPath,
  pluginThemeId,
  sanitizeThemeCss,
  THEME_ASSET_MAX_BYTES,
  THEME_CSS_MAX_BYTES,
  themeAssetUrl,
  validatePluginThemeVariables,
  type PluginThemeVariableContrib,
} from "@loom/plugin-sdk";
import {
  resolveInsidePlugin,
  resolveThemeAssets,
  resolveWindowBackground,
  resolveWindowCornerRadius,
  THEME_LOCAL_ID_PATTERN,
  THEME_VARIABLES_SETTINGS_KEY,
} from "./plugin-paths.js";
import { apiError } from "./plugin-payloads.js";
import type {
  LoadedPlugin,
  PluginHostServices,
  RegisteredPluginTheme,
} from "./plugin-runtime-types.js";
import {
  readThemeAssetBytes,
  resolveAbsoluteThemeAssetPath,
  resolvePackageThemeAssetPath,
  themeAssetGroupWithinBudget,
} from "./plugin-theme-assets.js";

export type PluginThemeRegistryContext = {
  getServices: () => PluginHostServices;
  getLoaded: (pluginId: string) => LoadedPlugin | undefined;
  assertPermission: (loaded: LoadedPlugin, perm: string) => void;
  pluginDataDir: (pluginId: string) => string;
};

export class PluginThemeRegistry {
  private themes = new Map<string, RegisteredPluginTheme>();
  /**
   * Declared theme assets, keyed by plugin id and then by the package-relative
   * path the sheet writes. The `plugin-asset:` handler answers only from here,
   * so a path nobody declared has no URL at all (ADR 0248).
   */
  private themeAssets = new Map<string, Map<string, string>>();
  private themeAssetGroups = new Map<string, Map<string, ReadonlyMap<string, string>>>();
  private readonly ctx: PluginThemeRegistryContext;

  constructor(ctx: PluginThemeRegistryContext) {
    this.ctx = ctx;
  }

  private get services(): PluginHostServices {
    return this.ctx.getServices();
  }

  /** Themes contributed by loaded plugins, ordered by id for a stable list. */
  getThemes(): RegisteredPluginTheme[] {
    return [...this.themes.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  hasTheme(themeId: string): boolean {
    return this.themes.has(themeId);
  }

  /** Remove every theme and asset owned by one plugin. */
  clearPlugin(pluginId: string): void {
    for (const [id, theme] of this.themes) {
      if (theme.pluginId === pluginId) this.themes.delete(id);
    }
    // A gone plugin must stop serving its assets; the handler resolves through
    // this map only, so clearing it revokes every `plugin-asset:` URL at once.
    this.themeAssets.delete(pluginId);
    this.themeAssetGroups.delete(pluginId);
  }

  /**
   * Serve an absolute local file to a theme that referenced it by path.
   *
   * A runtime-registered theme has no manifest entry to declare assets in, so the
   * reference itself is the authorization: an absolute path on the extension
   * whitelist that exists on disk is added to this plugin's asset map for as long
   * as the plugin stays loaded (unloading a plugin clears the whole map).
   *
   * The upsert is a message, not a file write, so a theme can pick up a new image
   * without the plugin reloading.
   */
  private externalThemeAsset(loaded: LoadedPlugin, target: string): string | null {
    const key = normalizeThemeAssetPath(target);
    if (!key || !isExternalThemeAssetPath(key)) return null;
    const absolute = resolveAbsoluteThemeAssetPath(key);
    if (!absolute) return null;
    let stats: Stats;
    try {
      stats = statSync(absolute);
    } catch {
      return null;
    }
    if (!stats.isFile() || stats.size > THEME_ASSET_MAX_BYTES) return null;
    let registry = this.themeAssets.get(loaded.manifest.id);
    if (!registry) {
      registry = new Map();
      this.themeAssets.set(loaded.manifest.id, registry);
    }
    registry.set(key, absolute);
    return themeAssetUrl(loaded.manifest.id, key);
  }

  /**
   * Absolute bytes of one declared theme asset, or null.
   *
   * The `plugin-asset:` handler calls this for every request, so a disabled
   * plugin, an undeclared path, and a path outside the package all answer null
   * for the same reason.
   */
  resolveThemeAsset(pluginId: string, assetPath: string): Uint8Array | null {
    const normalized = normalizeThemeAssetPath(assetPath);
    if (!normalized) return null;
    const registered = this.themeAssets.get(pluginId)?.get(normalized);
    if (!registered) return null;
    const loaded = this.ctx.getLoaded(pluginId);
    if (!loaded) return null;
    const current = isExternalThemeAssetPath(normalized)
      ? resolveAbsoluteThemeAssetPath(normalized)
      : resolvePackageThemeAssetPath(loaded.path, normalized);
    if (current !== registered) return null;
    const groups = this.themeAssetGroups.get(pluginId);
    const owners = groups ? [...groups.values()].filter((group) => group.has(normalized)) : [];
    if (owners.some((group) => !themeAssetGroupWithinBudget(loaded.path, group))) return null;
    return readThemeAssetBytes(registered);
  }

  /**
   * Read a persisted declared variable without exposing the plugin's private
   * settings record. Host-rendered scenic destinations use this only after
   * validating the matching declaration themselves.
   */
  getThemeVariableValue(pluginId: string, themeId: string, name: string): unknown {
    const loaded = this.ctx.getLoaded(pluginId);
    if (!loaded) return undefined;
    return this.readThemeVariableValues(loaded, themeId)[name];
  }

  /**
   * Index `contributes.themes`. Like skills this is declarative, but the CSS is
   * read and sanitized here so a bad sheet never reaches the renderer: the
   * shell injects the stored text with no further filtering.
   */
  registerThemes(loaded: LoadedPlugin): void {
    const declared = loaded.manifest.contributes?.themes ?? [];
    if (!declared.length) return;
    const pluginId = loaded.manifest.id;
    if (!loaded.permissions.has("ui.theme")) {
      this.services.audit?.({
        pluginId,
        api: "plugin.themes.skipped",
        ok: false,
        errorCode: "PERMISSION_DENIED",
        count: declared.length,
        ts: Date.now(),
      });
      return;
    }

    // The native window background is a separate grant: a plugin may contribute
    // themes and ask for neither, and a plugin that asked without the grant is
    // audited rather than silently ignored.
    const windowAppearanceDeclared =
      loaded.manifest.contributes?.windowAppearance !== undefined;
    const windowBackground = loaded.permissions.has("ui.window.appearance")
      ? resolveWindowBackground(loaded.manifest.contributes?.windowAppearance)
      : undefined;
    const windowCornerRadius = loaded.permissions.has("ui.window.appearance")
      ? resolveWindowCornerRadius(loaded.manifest.contributes?.windowAppearance)
      : undefined;
    if (windowAppearanceDeclared && !loaded.permissions.has("ui.window.appearance")) {
      this.services.audit?.({
        pluginId,
        api: "plugin.themes.skipped",
        ok: false,
        errorCode: "PERMISSION_DENIED",
        message: "contributes.windowAppearance requires ui.window.appearance",
        ts: Date.now(),
      });
    }

    let accepted = 0;
    for (const contrib of declared) {
      const themeId = String(contrib?.id ?? "").trim();
      const relative = String(contrib?.path ?? "").trim();
      if (!themeId || !relative) continue;
      if (!THEME_LOCAL_ID_PATTERN.test(themeId)) {
        this.skipTheme(pluginId, themeId, "INVALID_ID");
        continue;
      }
      const cssPath = resolveInsidePlugin(loaded.path, relative);
      if (!cssPath || !existsSync(cssPath)) {
        this.skipTheme(pluginId, themeId, "NOT_FOUND");
        continue;
      }
      let raw: string;
      try {
        raw = readFileSync(cssPath, "utf8");
      } catch {
        this.skipTheme(pluginId, themeId, "READ_FAILED");
        continue;
      }
      // Declared assets are the only relative references this theme may make;
      // each one is rewritten to the host scheme so the sheet never carries a
      // path the renderer would resolve itself.
      const assets = resolveThemeAssets(loaded.path, contrib.assets ?? []);
      if (assets.dropped) {
        this.skipTheme(
          pluginId,
          themeId,
          "INVALID_ASSET",
          `${assets.dropped} declared asset(s) ignored`,
        );
      }
      const sanitized = sanitizeThemeCss(raw, THEME_CSS_MAX_BYTES, (target) => {
        const normalized = normalizeThemeAssetPath(target);
        if (!normalized || !assets.files.has(normalized)) return null;
        return themeAssetUrl(pluginId, normalized);
      });
      if (!sanitized.ok) {
        this.skipTheme(pluginId, themeId, "INVALID_CSS", sanitized.error);
        continue;
      }
      const id = pluginThemeId(pluginId, themeId);
      if (this.themes.has(id)) {
        this.skipTheme(pluginId, themeId, "DUPLICATE");
        continue;
      }
      // The registry is per plugin and the resolver above is per theme: a sheet
      // only reaches its own declarations, while the handler can serve any
      // asset this plugin is allowed to have.
      let registry = this.themeAssets.get(pluginId);
      if (!registry) {
        registry = new Map();
        this.themeAssets.set(pluginId, registry);
      }
      for (const [assetPath, absolute] of assets.files) registry.set(assetPath, absolute);
      let assetGroups = this.themeAssetGroups.get(pluginId);
      if (!assetGroups) {
        assetGroups = new Map();
        this.themeAssetGroups.set(pluginId, assetGroups);
      }
      assetGroups.set(themeId, new Map(assets.files));
      this.themes.set(id, {
        id,
        pluginId,
        themeId,
        label: String(contrib.label ?? "").trim() || themeId,
        base: contrib.base === "light" ? "light" : "dark",
        css: sanitized.css,
        ...(contrib.variables?.length
          ? { variablesCss: this.themeVariablesCss(loaded, id, contrib.variables) }
          : {}),
        ...(windowBackground ? { windowBackground } : {}),
        ...(windowCornerRadius !== undefined ? { windowCornerRadius } : {}),
      });
      accepted += 1;
    }
    if (accepted) {
      this.services.audit?.({
        pluginId,
        api: "plugin.themes.register",
        ok: true,
        count: accepted,
        ts: Date.now(),
      });
    }
  }

  hostApiFor(loaded: LoadedPlugin) {
    const pluginId = loaded.manifest.id;
    return {
      upsert: async (input: {
        id: string;
        label: string;
        base: "light" | "dark";
        css: string;
      }) => {
        this.ctx.assertPermission(loaded, "ui.theme");
        const themeId = String(input?.id ?? "").trim();
        if (!THEME_LOCAL_ID_PATTERN.test(themeId)) {
          throw apiError(
            "INVALID_ARGUMENT",
            `theme id must match [a-zA-Z][a-zA-Z0-9_-]{0,63}: ${themeId}`,
          );
        }
        const base = input?.base === "light" ? "light" : "dark";
        const label = String(input?.label ?? "").trim() || themeId;
        const rawCss = String(input?.css ?? "");
        const sanitized = sanitizeThemeCss(rawCss, THEME_CSS_MAX_BYTES, (target) =>
          this.externalThemeAsset(loaded, target),
        );
        if (!sanitized.ok) {
          throw apiError("INVALID_ARGUMENT", sanitized.error);
        }
        const id = pluginThemeId(pluginId, themeId);
        const previous = this.themes.get(id);
        this.themes.set(id, {
          id,
          pluginId,
          themeId,
          label,
          base,
          css: sanitized.css,
          ...(previous?.windowBackground ? { windowBackground: previous.windowBackground } : {}),
          ...(previous?.windowCornerRadius !== undefined
            ? { windowCornerRadius: previous.windowCornerRadius }
            : {}),
        });
        this.services.onPluginThemesChanged?.(pluginId);
        this.services.audit?.({
          pluginId,
          api: "themes.upsert",
          ok: true,
          themeId,
          ts: Date.now(),
        });
      },
      remove: async (themeId: string) => {
        this.ctx.assertPermission(loaded, "ui.theme");
        const local = String(themeId ?? "").trim();
        const id = local.startsWith("plugin:") ? local : pluginThemeId(pluginId, local);
        const existing = this.themes.get(id);
        if (!existing || existing.pluginId !== pluginId) {
          throw apiError("NOT_FOUND", `theme not found: ${local}`);
        }
        this.themes.delete(id);
        this.services.onPluginThemesChanged?.(pluginId);
        this.services.audit?.({
          pluginId,
          api: "themes.remove",
          ok: true,
          themeId: existing.themeId,
          ts: Date.now(),
        });
      },
      list: async () => {
        this.ctx.assertPermission(loaded, "ui.theme");
        return this.getThemes()
          .filter((theme) => theme.pluginId === pluginId)
          .map((theme) => ({
            id: theme.id,
            themeId: theme.themeId,
            label: theme.label,
            base: theme.base,
          }));
      },
      setVariables: async (themeId: string, values: Record<string, number | string>) => {
        this.ctx.assertPermission(loaded, "ui.theme");
        const localThemeId = String(themeId ?? "").replace(`plugin:${pluginId}:`, "");
        const contribution = (loaded.manifest.contributes?.themes ?? []).find(
          (theme) => theme.id === localThemeId,
        );
        if (!contribution) throw apiError("NOT_FOUND", `theme not found: ${themeId}`);
        const declarations = contribution.variables ?? [];
        if (!declarations.length) throw apiError("INVALID_ARGUMENT", "theme declares no runtime variables");
        let patch: Record<string, number | string>;
        try {
          patch = validatePluginThemeVariables(declarations, values);
        } catch (error) {
          throw apiError("INVALID_ARGUMENT", error instanceof Error ? error.message : "invalid theme variables");
        }
        const id = pluginThemeId(pluginId, localThemeId);
        // Read the raw private record here. `plugin.getSettings()` intentionally
        // removes host-reserved state before exposing it to plugin code.
        const settingsFile = join(this.ctx.pluginDataDir(pluginId), "settings.json");
        let current: Record<string, unknown> = {};
        try {
          if (existsSync(settingsFile)) current = JSON.parse(readFileSync(settingsFile, "utf8"));
        } catch {
          current = {};
        }
        const existing = current[THEME_VARIABLES_SETTINGS_KEY];
        const stored = existing && typeof existing === "object" && !Array.isArray(existing) ? existing as Record<string, unknown> : {};
        const previous = stored[id] && typeof stored[id] === "object" && !Array.isArray(stored[id]) ? stored[id] as Record<string, unknown> : {};
        const next = {
          ...current,
          [THEME_VARIABLES_SETTINGS_KEY]: { ...stored, [id]: { ...previous, ...patch } },
        };
        const dir = this.ctx.pluginDataDir(pluginId);
        mkdirSync(dir, { recursive: true });
        writeFileSync(settingsFile, JSON.stringify(next, null, 2), "utf8");
        const registered = this.themes.get(id);
        if (registered) {
          registered.variablesCss = this.themeVariablesCss(loaded, id, declarations);
          this.services.onPluginThemesChanged?.(pluginId);
        }
        this.services.audit?.({ pluginId, api: "themes.setVariables", ok: true, themeId: localThemeId, ts: Date.now() });
      },
    };
  }

  private themeVariablesCss(
    loaded: LoadedPlugin,
    themeId: string,
    declarations: readonly PluginThemeVariableContrib[],
  ): string {
    const values = this.readThemeVariableValues(loaded, themeId);
    try {
      return formatPluginThemeVariables(
        themeId,
        declarations,
        normalizePluginThemeVariableValues(declarations, values),
      );
    } catch {
      // An old/corrupt private record cannot make a declared theme unavailable.
      return formatPluginThemeVariables(
        themeId,
        declarations,
        normalizePluginThemeVariableValues(declarations, {}),
      );
    }
  }

  private readThemeVariableValues(loaded: LoadedPlugin, themeId: string): Record<string, unknown> {
    try {
      const file = join(this.ctx.pluginDataDir(loaded.manifest.id), "settings.json");
      const settings = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
      const all = settings?.[THEME_VARIABLES_SETTINGS_KEY];
      return all && typeof all === "object" && !Array.isArray(all) && all[themeId] && typeof all[themeId] === "object"
        ? all[themeId] as Record<string, unknown>
        : {};
    } catch {
      return {};
    }
  }

  private skipTheme(
    pluginId: string,
    themeId: string,
    errorCode: string,
    message?: string,
  ): void {
    this.services.audit?.({
      pluginId,
      api: "plugin.themes.skipped",
      ok: false,
      errorCode,
      themeId,
      ...(message ? { message } : {}),
      ts: Date.now(),
    });
  }
}
