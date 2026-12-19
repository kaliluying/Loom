import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PluginStoreError, pluginDirectoryName } from "./plugin-files.js";
import { type PluginRow, type PluginSummary, pluginManifestSummary, readPluginManifest } from "./plugin-manifest.js";
import { stagePluginPackage } from "./plugin-packages.js";
import { isPlainRecord, readBooleanField, readOptionalStringField, readOwnField, readStringArrayField, readStringField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";

export type PluginInstallOptions = {
  enable?: boolean; source?: string; expectedShasum?: string; expectedPluginId?: string; expectedVersion?: string; autoUpdate?: boolean; signal?: AbortSignal;
  grantedPermissions?: string[]; marketplace?: Record<string, unknown> | null;
};
export type PluginScope = { mode?: string; projects?: string[]; [key: string]: unknown };

function versionParts(value: unknown): number[] {
  return String(value ?? "0").split(".").slice(0, 3).map((part) => Number(part.replace(/\D/gu, "") || 0));
}

function isStrictlyNewerVersion(next: unknown, current: unknown): boolean {
  const left = versionParts(next); const right = versionParts(current);
  for (let index = 0; index < 3; index += 1) {
    if ((left[index] ?? 0) !== (right[index] ?? 0)) return (left[index] ?? 0) > (right[index] ?? 0);
  }
  return false;
}

export class PluginStore {
  readonly dataDir: string;
  readonly builtinDir?: string;
  readonly registryPath: string;
  private rows: PluginRow[];
  private locale = "en";

  constructor(dataDir: string, builtinDir?: string) {
    this.dataDir = resolve(dataDir);
    if (builtinDir) this.builtinDir = resolve(builtinDir);
    this.registryPath = join(this.dataDir, "plugins", "registry.json");
    for (const path of ["installed", "disabled", "data", "logs", "cache/download", "cache/backup", "market"]) {
      mkdirSync(join(this.dataDir, "plugins", path), { recursive: true, mode: 0o700 });
    }
    this.rows = this.readRegistry();
    this.syncBuiltins();
  }

  private readRegistry(): PluginRow[] {
    let contents: string;
    try {
      contents = readFileSync(this.registryPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    let value: unknown;
    try { value = JSON.parse(contents); }
    catch { throw new PluginStoreError("PLUGIN_INVALID: plugin registry is corrupt"); }
    if (!Array.isArray(value) || value.some((row) => !isPlainRecord(row) || typeof row.id !== "string" || !row.id.trim())) {
      throw new PluginStoreError("PLUGIN_INVALID: plugin registry has an invalid shape");
    }
    return value as PluginRow[];
  }

  private save(): void {
    mkdirSync(dirname(this.registryPath), { recursive: true, mode: 0o700 });
    const temporary = `${this.registryPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify(this.rows, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      renameSync(temporary, this.registryPath);
    } finally { rmSync(temporary, { force: true }); }
  }

  private find(id: string): PluginRow | undefined { return this.rows.find((row) => row.id === id); }

  private row(row: PluginRow): PluginSummary | PluginRow {
    if (typeof row.path !== "string") return { ...row };
    try {
      if (!lstatSync(row.path).isDirectory()) return { ...row };
      const manifest = readPluginManifest(row.path);
      const summary = pluginManifestSummary(manifest, {
        locale: this.locale, path: row.path, enabled: Boolean(row.enabled),
        source: typeof row.source === "string" ? row.source : "installed", bundled: Boolean(row.bundled),
        existing: row, permissions: Array.isArray(row.permissions) ? row.permissions.filter((v): v is string => typeof v === "string") : manifest.permissions,
        marketplace: isPlainRecord(row.marketplace) ? row.marketplace : null,
        autoUpdate: Boolean(row.autoUpdate),
      });
      summary.updateAvailable = row.updateAvailable ?? null;
      summary.yanked = row.yanked ?? null;
      return summary;
    } catch { return { ...row }; }
  }

  private replace(row: PluginRow): PluginSummary | PluginRow {
    this.rows = this.rows.filter((item) => item.id !== row.id);
    this.rows.push(row);
    this.save();
    return this.row(row);
  }

  setLocale(locale: string): { ok: true; locale: string } {
    if (locale.trim() && locale.toLowerCase() !== "auto") this.locale = locale;
    return { ok: true, locale: this.locale };
  }

  list(): Array<PluginSummary | PluginRow> { return this.rows.map((row) => this.row(row)); }

  updateMarketplaceStatus(status: Map<string, { updateAvailable: Record<string, unknown> | null; yanked: Record<string, unknown> | null }>): void {
    for (const row of this.rows) {
      const value = status.get(row.id);
      row.updateAvailable = value?.updateAvailable ?? null;
      row.yanked = value?.yanked ?? null;
    }
    this.save();
  }

  syncBuiltins(): void {
    if (!this.builtinDir || !existsSync(this.builtinDir)) return;
    const shipped = new Set<string>();
    const byId = new Map(this.rows.map((row) => [row.id, row]));
    let changed = false;
    for (const child of readdirSync(this.builtinDir, { withFileTypes: true })) {
      if (!child.isDirectory()) continue;
      const root = join(this.builtinDir, child.name);
      try {
        const manifest = readPluginManifest(root);
        const id = manifest.id; shipped.add(id);
        const existing = byId.get(id);
        if (existing && existing.source !== "builtin" && existing.source !== "marketplace") continue;
        if (existing?.source === "marketplace" && !isStrictlyNewerVersion(manifest.version, existing.version)) continue;
        const candidate = pluginManifestSummary(manifest, {
          locale: this.locale, path: root, enabled: typeof existing?.enabled === "boolean" ? existing.enabled : manifest.enabledByDefault !== false,
          source: "builtin", bundled: true, existing,
          permissions: Array.isArray(existing?.permissions) ? existing.permissions.filter((p): p is string => typeof p === "string") : manifest.permissions,
          marketplace: isPlainRecord(existing?.marketplace) ? existing.marketplace : null, autoUpdate: Boolean(existing?.autoUpdate),
        });
        const before = existing ? { ...existing } : undefined;
        const after = { ...candidate };
        if (before) { delete before.updatedAt; delete after.updatedAt; }
        if (JSON.stringify(before) === JSON.stringify(after)) continue;
        byId.set(id, candidate); changed = true;
      } catch (error) { if (!(error instanceof PluginStoreError)) throw error; }
    }
    const next = [...byId.values()].filter((row) => !(row.source === "builtin" && !shipped.has(row.id)));
    if (next.length !== this.rows.length) changed = true;
    if (changed) { this.rows = next; this.save(); }
  }

  loadDev(path: string): { plugin: PluginSummary | PluginRow } {
    const root = resolve(path.replace(/^~(?=\/|$)/u, process.env.HOME ?? "~"));
    const manifest = readPluginManifest(root);
    return { plugin: this.replace(pluginManifestSummary(manifest, { locale: this.locale, path: root, enabled: true, source: "dev", bundled: false, existing: this.find(manifest.id), permissions: manifest.permissions, autoUpdate: false })) };
  }

  setEnabled(id: string, enabled: boolean): { plugin: PluginSummary | PluginRow } | null {
    const row = this.find(id); if (!row) return null;
    row.enabled = enabled; row.status = enabled ? "ready" : "disabled"; row.updatedAt = new Date().toISOString(); this.save();
    return { plugin: this.row(row) };
  }
  enable(id: string): { plugin: PluginSummary | PluginRow } | null { return this.setEnabled(id, true); }
  disable(id: string): { plugin: PluginSummary | PluginRow } | null { return this.setEnabled(id, false); }

  uninstall(id: string): { ok: boolean } {
    const row = this.find(id); if (!row) return { ok: false };
    if (row.bundled) throw new PluginStoreError("PLUGIN_INVALID: a bundled plugin cannot be uninstalled; disable it instead");
    const previous = this.rows;
    const backup = join(this.dataDir, "plugins", "cache", "backup", `uninstall-${randomUUID()}`);
    const paths = [
      ...(row.source === "dev" ? [] : [{ source: join(this.dataDir, "plugins", "installed", pluginDirectoryName(id)), saved: join(backup, "installed") }]),
      { source: join(this.dataDir, "plugins", "data", pluginDirectoryName(id)), saved: join(backup, "data") },
    ];
    let preserveBackup = false;
    try {
      for (const item of paths) {
        try { lstatSync(item.source); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
        mkdirSync(backup, { recursive: true, mode: 0o700 });
        renameSync(item.source, item.saved);
      }
      this.rows = this.rows.filter((item) => item.id !== id);
      this.save();
      return { ok: true };
    } catch (error) {
      this.rows = previous;
      try {
        for (const item of [...paths].reverse()) {
          try { lstatSync(item.saved); } catch (restoreError) { if ((restoreError as NodeJS.ErrnoException).code === "ENOENT") continue; throw restoreError; }
          if (existsSync(item.source)) rmSync(item.source, { recursive: true, force: true });
          mkdirSync(dirname(item.source), { recursive: true, mode: 0o700 });
          renameSync(item.saved, item.source);
        }
      } catch (restoreError) {
        preserveBackup = true;
        throw new AggregateError([error, restoreError], "Plugin uninstall failed and saved data could not be restored");
      }
      throw error;
    } finally {
      if (!preserveBackup) rmSync(backup, { recursive: true, force: true });
    }
  }

  setAutoUpdate(id: string, enabled: boolean): { plugin: PluginSummary | PluginRow } | null {
    const row = this.find(id); if (!row) return null; row.autoUpdate = enabled; row.updatedAt = new Date().toISOString(); this.save(); return { plugin: this.row(row) };
  }
  setScope(id: string, scope: PluginScope): { plugin: PluginSummary | PluginRow } | null {
    const row = this.find(id); if (!row) return null; row.scope = isPlainRecord(scope) ? scope : { mode: "global", projects: [] }; row.updatedAt = new Date().toISOString(); this.save(); return { plugin: this.row(row) };
  }

  async installFromPath(sourcePath: string, options: PluginInstallOptions = {}): Promise<{ result: { plugin: PluginSummary | PluginRow; upgraded: boolean; permissionDiff: { added: string[]; removed: string[] } } }> {
    const source = resolve(sourcePath.replace(/^~(?=\/|$)/u, process.env.HOME ?? "~"));
    if (!existsSync(source)) throw new PluginStoreError("PLUGIN_INVALID: package path missing");
    const cache = join(this.dataDir, "plugins", "cache", "download");
    const stage = join(cache, `plugin-stage-${randomUUID()}`);
    mkdirSync(stage, { recursive: false, mode: 0o700 });
    const content = join(stage, "content");
    let preserveBackup = false;
    try {
      const root = await stagePluginPackage(source, content, options.expectedShasum, options.signal);
      if (options.signal?.aborted) throw new PluginStoreError("PLUGIN_MARKET_CANCELLED: installation cancelled");
      const manifest = readPluginManifest(root);
      if (options.source === "marketplace" && manifest.permissions.includes("agent.extension")) {
        throw new PluginStoreError("PLUGIN_MARKET_UNTRUSTED_PERMISSION: marketplace plugins cannot request agent.extension");
      }
      if ((options.expectedPluginId !== undefined && manifest.id !== options.expectedPluginId)
          || (options.expectedVersion !== undefined && manifest.version !== options.expectedVersion)) {
        throw new PluginStoreError("PLUGIN_MARKET_INVALID: package identity does not match the selected catalog version");
      }
      const existing = this.find(manifest.id);
      const granted = options.grantedPermissions ?? manifest.permissions;
      for (const permission of manifest.permissions) if (!granted.includes(permission)) throw new PluginStoreError(`PLUGIN_PERMISSION_DENIED: missing grant for ${permission}`);
      const target = join(this.dataDir, "plugins", "installed", pluginDirectoryName(manifest.id));
      if (options.signal?.aborted) throw new PluginStoreError("PLUGIN_MARKET_CANCELLED: installation cancelled");
      const clash = this.rows.find((row) => row.id !== manifest.id && pluginDirectoryName(row.id) === pluginDirectoryName(manifest.id));
      if (clash) throw new PluginStoreError(`PLUGIN_INVALID: plugin id collides with installed plugin ${JSON.stringify(clash.id)}`);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      if (existsSync(target) && !lstatSync(target).isDirectory()) throw new PluginStoreError("PLUGIN_INVALID: install target is not a directory");
      const backup = join(stage, "backup");
      if (existsSync(target)) renameSync(target, backup);
      try {
        renameSync(root, target);
        const row = pluginManifestSummary(manifest, {
          locale: this.locale, path: target, enabled: options.enable !== false, source: options.source ?? "installed",
          bundled: Boolean(existing?.bundled), existing, permissions: granted, marketplace: options.marketplace ?? null,
          autoUpdate: Boolean(options.autoUpdate || existing?.autoUpdate),
        });
        this.replace(row);
      } catch (error) {
        if (existsSync(target)) rmSync(target, { recursive: true, force: true });
        try {
          if (existsSync(backup)) renameSync(backup, target);
        } catch (restoreError) {
          preserveBackup = true;
          throw new AggregateError([error, restoreError], `Plugin upgrade failed and backup was preserved at ${backup}`);
        }
        if (existing) this.rows = [...this.rows.filter((row) => row.id !== existing.id), existing];
        else this.rows = this.rows.filter((row) => row.id !== manifest.id);
        throw error;
      }
      const oldPermissions = Array.isArray(existing?.permissions) ? existing.permissions.filter((v): v is string => typeof v === "string") : [];
      return { result: {
        plugin: this.row(this.find(manifest.id)!), upgraded: Boolean(existing && existing.version !== manifest.version),
        permissionDiff: { added: manifest.permissions.filter((p) => !oldPermissions.includes(p)), removed: oldPermissions.filter((p) => !manifest.permissions.includes(p)) },
      } };
    } finally { if (!preserveBackup) rmSync(stage, { recursive: true, force: true }); }
  }

  installFromPackage(path: string, options: PluginInstallOptions = {}): ReturnType<PluginStore["installFromPath"]> {
    return this.installFromPath(path, options);
  }
}

export const registerPluginStoreModule = (pluginStore: PluginStore, onLocale?: (locale: string) => void): HostControlModule => (registry) => {
  registry.registerDesktopMethod("plugins.setLocale", (params) => {
    const result = pluginStore.setLocale(readStringField(params, "locale"));
    onLocale?.(result.locale);
    return result;
  });
  registry.registerDesktopMethod("plugins.list", () => ({ plugins: pluginStore.list() }));
  registry.registerDesktopMethod("plugins.loadDev", (params) => pluginStore.loadDev(readStringField(params, "path")));
  registry.registerDesktopMethod("plugins.enable", (params) => pluginStore.enable(readStringField(params, "id")) ?? { plugin: null });
  registry.registerDesktopMethod("plugins.disable", (params) => pluginStore.disable(readStringField(params, "id")) ?? { plugin: null });
  registry.registerDesktopMethod("plugins.uninstall", (params) => pluginStore.uninstall(readStringField(params, "id")));
  registry.registerDesktopMethod("plugins.setAutoUpdate", (params) => pluginStore.setAutoUpdate(readStringField(params, "id"), readBooleanField(params, "enabled")) ?? { plugin: null });
  registry.registerDesktopMethod("plugins.setScope", (params) => pluginStore.setScope(readStringField(params, "id"), isPlainRecord(params.scope) ? params.scope : {}) ?? { plugin: null });
  const optionalPermissions = (params: unknown): string[] | undefined => Array.isArray(readOwnField(params, "grantedPermissions")) ? readStringArrayField(params, "grantedPermissions") : undefined;
  registry.registerDesktopMethod("plugins.installFromPath", (params) => pluginStore.installFromPath(readStringField(params, "path"), { enable: readBooleanField(params, "enable", true), grantedPermissions: optionalPermissions(params) }));
  registry.registerDesktopMethod("plugins.installFromPackage", (params) => pluginStore.installFromPackage(readStringField(params, "path"), { enable: readBooleanField(params, "enable", true), expectedShasum: readOptionalStringField(params, "expectedShasum"), grantedPermissions: optionalPermissions(params) }));
};
