import { lstatSync } from "node:fs";
import { join } from "node:path";
import { PLUGIN_PERMISSIONS, validateManifest, type PluginManifest as SdkPluginManifest } from "@loom/plugin-sdk";
import { PluginStoreError, pluginDirectoryName, readPluginFile, safePluginChild } from "./plugin-files.js";
import { isPlainRecord } from "./rpc-fields.js";

export type PluginRow = Record<string, unknown> & { id: string };
export type PluginManifest = SdkPluginManifest & PluginRow & { permissions: string[] };
export type PluginSummary = PluginRow & {
  name: string; version: string; path: string; enabled: boolean; source: string; bundled: boolean;
  permissions: string[]; autoUpdate: boolean;
};

export function readPluginManifest(root: string): PluginManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(readPluginFile(safePluginChild(root, "manifest.json")).toString("utf8"));
  } catch (error) {
    throw new PluginStoreError(`PLUGIN_INVALID: manifest.json is not readable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainRecord(raw) || raw.schemaVersion !== 1) throw new PluginStoreError("PLUGIN_INVALID: manifest.schemaVersion must be 1");
  if (typeof raw.id !== "string" || !/^[a-z0-9]+(?:\.[a-z0-9_-]+)+$/u.test(raw.id)) {
    throw new PluginStoreError("PLUGIN_INVALID: manifest.id has an invalid format");
  }
  if (typeof raw.version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(raw.version)) {
    throw new PluginStoreError("PLUGIN_INVALID: manifest.version must be semver");
  }
  if (raw.permissions !== undefined && (!Array.isArray(raw.permissions) || raw.permissions.some((value) => typeof value !== "string" || !PLUGIN_PERMISSIONS.includes(value as never)))) {
    throw new PluginStoreError("PLUGIN_INVALID: manifest.permissions contains an unknown permission");
  }
  const validated = validateManifest(raw);
  if (!validated.ok || !validated.manifest) throw new PluginStoreError("PLUGIN_INVALID: " + validated.error);
  const permissions = validated.manifest.permissions ?? [];
  const manifest = validated.manifest as PluginManifest;
  const contributes = (isPlainRecord(manifest.contributes) ? manifest.contributes : {}) as Record<string, unknown>;
  const requiredPermissions = [
    ...(Array.isArray(contributes.agentExtensions) && contributes.agentExtensions.length ? ["agent.extension"] : []),
    ...(Array.isArray(contributes.providers) && contributes.providers.length ? ["provider.register"] : []),
    ...(Array.isArray(contributes.providers) && contributes.providers.some((provider) => isPlainRecord(provider) && provider.authKind === "oauth") ? ["provider.oauth"] : []),
    ...(isPlainRecord(manifest.ui) && typeof manifest.ui.panel === "string" ? ["ui.panel"] : []),
    ...(Array.isArray(contributes.agentTools) && contributes.agentTools.length ? ["agent.tool.register"] : []),
    ...(Array.isArray(contributes.themes) && contributes.themes.length ? ["ui.theme"] : []),
    ...(Array.isArray(contributes.views) && contributes.views.length ? ["ui.view"] : []),
    ...(Array.isArray(contributes.composerTransforms) && contributes.composerTransforms.length ? ["composer.transform"] : []),
    ...(Array.isArray(contributes.services) && contributes.services.length ? ["background.service"] : []),
    ...(isPlainRecord(contributes.bus) && Array.isArray(contributes.bus.publish) && contributes.bus.publish.length ? ["bus.publish"] : []),
    ...(isPlainRecord(contributes.bus) && Array.isArray(contributes.bus.subscribe) && contributes.bus.subscribe.length ? ["bus.subscribe"] : []),
  ];
  for (const permission of requiredPermissions) {
    if (!permissions.includes(permission)) {
      throw new PluginStoreError(`PLUGIN_INVALID: contribution requires ${permission}`);
    }
  }
  pluginDirectoryName(manifest.id);
  const main = safePluginChild(root, manifest.main);
  try {
    if (!lstatSync(main).isFile()) throw new Error("not a file");
  } catch {
    throw new PluginStoreError("PLUGIN_LOAD_FAILED: main entry missing");
  }
  if (isPlainRecord(manifest.ui) && manifest.ui.panel) {
    if (typeof manifest.ui.panel !== "string" || !lstatSync(safePluginChild(root, manifest.ui.panel)).isFile()) {
      throw new PluginStoreError("PLUGIN_INVALID: ui.panel missing");
    }
  }
  for (const group of ["skills", "agentExtensions"]) {
    const entries = contributes[group];
    for (const entry of Array.isArray(entries) ? entries : []) {
      const path = isPlainRecord(entry) ? entry.path : entry;
      if (typeof path === "string") {
        try { lstatSync(safePluginChild(root, path)); } catch {
          throw new PluginStoreError(`PLUGIN_INVALID: contribution missing: ${path}`);
        }
      }
    }
  }
  return { ...manifest, permissions };
}

export function pluginLocaleKey(locale: string): string {
  return /^(zh|zh-(cn|hans|sg)(-|$))$|^zh-(cn|hans|sg)-/i.test(locale.trim().replace(/_/g, "-")) ? "zh-CN" : "en";
}

function localized(i18n: unknown, locale: string, field: string, fallback: unknown): unknown {
  if (!isPlainRecord(i18n)) return fallback;
  for (const key of [pluginLocaleKey(locale), "en", "zh-CN"]) {
    const fields = i18n[key];
    const value = isPlainRecord(fields) ? fields[field] : undefined;
    if (typeof value === "string" && value.trim()) return value;
  }
  return fallback;
}

export function pluginManifestSummary(manifest: PluginManifest, options: {
  locale: string; path: string; enabled: boolean; source: string; bundled: boolean;
  existing?: PluginRow; permissions?: string[]; marketplace?: Record<string, unknown> | null; autoUpdate?: boolean;
}): PluginSummary {
  const contributes = (isPlainRecord(manifest.contributes) ? manifest.contributes : {}) as Record<string, unknown>;
  const capabilities: string[] = [];
  if (isPlainRecord(manifest.ui) && manifest.ui.panel) capabilities.push("panel");
  if (manifest.renderer) capabilities.push("rendererUi");
  for (const [key, capability] of Object.entries({
    commands: "commands", views: "views", agentExtensions: "agentExtension", composerTransforms: "composerTransform",
    providers: "providers", agentTools: "tools", skills: "skills", themes: "themes", mcpServers: "mcp", services: "services",
  })) {
    if (Array.isArray(contributes[key]) && contributes[key].length) capabilities.push(capability);
  }
  const bus = contributes.bus;
  if (isPlainRecord(bus) && [bus.publish, bus.subscribe].some((value) => Array.isArray(value) && value.length)) capabilities.push("bus");
  const settings: Record<string, unknown>[] = [];
  for (const item of Array.isArray(contributes.settings) ? contributes.settings : []) {
    if (!isPlainRecord(item) || typeof item.key !== "string" || typeof item.title !== "string") continue;
    const setting: Record<string, unknown> = { scope: "plugin" };
    for (const key of ["key", "title", "description", "type", "default", "command"]) {
      if (Object.hasOwn(item, key)) setting[key] = item[key];
    }
    if (Array.isArray(item.enum)) setting.enum = item.enum;
    settings.push(setting);
  }
  const old = options.existing;
  const now = new Date().toISOString();
  return {
    id: manifest.id, name: String(localized(manifest.i18n, options.locale, "name", manifest.name)),
    version: manifest.version, enabled: options.enabled, scope: old?.scope ?? { mode: "global", projects: [] },
    source: options.source, bundled: options.bundled, status: options.enabled ? "ready" : "disabled", errorMessage: null,
    permissions: [...(options.permissions ?? manifest.permissions)], path: options.path, capabilities,
    description: localized(manifest.i18n, options.locale, "description", manifest.description ?? null),
    author: manifest.author ?? null, installedAt: old?.installedAt ?? now, updatedAt: now,
    marketplace: options.marketplace ?? old?.marketplace ?? null,
    autoUpdate: options.autoUpdate ?? Boolean(old?.autoUpdate), updateAvailable: null, yanked: null,
    ui: manifest.ui ?? null, fs: manifest.fs ?? null, settings,
  };
}
