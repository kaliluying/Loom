import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AlreadyExistsError, InvalidArgumentError, UnavailableError } from "./errors.js";
import { PluginStoreError, readPluginFile } from "./plugin-files.js";
import { stablePluginDeviceId } from "./plugin-device.js";
import { pluginLocaleKey, type PluginRow } from "./plugin-manifest.js";
import type { PluginStore } from "./plugin-store.js";
import type { HostControlModule } from "./rpc-registry.js";
import { isPlainRecord } from "./rpc-fields.js";

const MAX_MARKET_BYTES = 8 * 1024 * 1024;
const MAX_REVIEW_BYTES = 1024 * 1024;
const MAX_PACKAGE_BYTES = 50 * 1024 * 1024;
const OFFICIAL_CATALOG_URL = "https://plugins.aiuo.net/catalog.json";
const PACKAGE_HOST_ALLOWLIST = ["github.com", "githubusercontent.com", "cnb.cool"];
type CatalogEntry = Record<string, unknown> & { id: string; versions?: Record<string, unknown>[] };
type Catalog = Record<string, unknown> & { plugins: CatalogEntry[] };
type ResolvedDownload = { url: string; sha256: string; sizeBytes: number };
class MarketplaceHttpError extends PluginStoreError {
  constructor(readonly status: number) {
    super(`PLUGIN_NETWORK: marketplace answered ${status}`);
  }
}

function allowed(url: URL, catalog: URL): boolean {
  if (url.username || url.password) return false;
  if (url.protocol === "file:") return catalog.protocol === "file:" && (!url.hostname || url.hostname === "localhost");
  if (url.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const host = url.hostname.toLowerCase().replace(/\.$/u, "");
  const catalogHost = catalog.hostname.toLowerCase().replace(/\.$/u, "");
  return url.protocol === "https:" && (host === catalogHost || PACKAGE_HOST_ALLOWLIST.some((domain) => host === domain || host.endsWith("." + domain)));
}

function versionCompare(a: string, b: string): number {
  const parts = (value: string) => value.split(".").slice(0, 3).map((part) => Number(part.replace(/\D/gu, "") || 0));
  const left = parts(a); const right = parts(b);
  for (let i = 0; i < 3; i += 1) if ((left[i] ?? 0) !== (right[i] ?? 0)) return (left[i] ?? 0) - (right[i] ?? 0);
  return 0;
}

function localized(i18n: unknown, locale: string, field: string, fallback: unknown): unknown {
  if (!isPlainRecord(i18n)) return fallback;
  for (const key of [pluginLocaleKey(locale), "en", "zh-CN"]) {
    const value = isPlainRecord(i18n[key]) ? i18n[key][field] : undefined;
    if (typeof value === "string" && value.trim()) return value;
  }
  return fallback;
}

async function limitedBody(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader(); const chunks: Buffer[] = []; let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      length += value.length;
      if (length > limit) { await reader.cancel(); throw new PluginStoreError("PLUGIN_MARKET_INVALID: response exceeds size limit"); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, length);
}

export class PluginMarket {
  private readonly catalogPath: string;
  private readonly metaPath: string;
  private sequence = 0;
  private publishedSequence = 0;
  private published: Record<string, unknown> | null = null;
  private readonly installControllers = new Map<string, AbortController>();
  private locale = "en";

  constructor(private readonly store: PluginStore, private readonly notify?: (method: string, params: Record<string, unknown>) => void) {
    this.catalogPath = join(store.dataDir, "plugins", "market", "catalog.json");
    this.metaPath = join(store.dataDir, "plugins", "market", "cache-meta.json");
  }

  private progress(pluginId: string, version: string, phase: string, extra: Record<string, unknown> = {}): void {
    this.notify?.("plugin.installProgress", { pluginId, version, phase, source: "marketplace", attempt: 1, attempts: 1, ...extra });
  }

  setLocale(locale: string): void { if (locale.trim() && locale.toLowerCase() !== "auto") this.locale = locale; }

  private source(): URL {
    try { return new URL(process.env.PI_DESKTOP_PLUGIN_MARKET_URL?.trim() || process.env.LOOM_PLUGIN_MARKET_URL?.trim() || OFFICIAL_CATALOG_URL); }
    catch { throw new PluginStoreError("PLUGIN_NETWORK: marketplace URL is invalid"); }
  }

  private async fetchBytes(raw: string, limit: number, catalog: URL, redirects = false, signal?: AbortSignal): Promise<Buffer> {
    let url: URL;
    try { url = new URL(raw); } catch { throw new PluginStoreError("PLUGIN_NETWORK: marketplace URL is invalid"); }
    if (!allowed(url, catalog)) throw new PluginStoreError("PLUGIN_MARKET_UNTRUSTED_HOST: URL is not allowed");
    if (url.protocol === "file:") {
      try {
        return readPluginFile(fileURLToPath(url), limit);
      } catch (error) {
        if (error instanceof PluginStoreError && /exceeds size limit/u.test(error.message)) {
          throw new PluginStoreError("PLUGIN_MARKET_INVALID: response exceeds size limit");
        }
        throw error;
      }
    }
    for (let index = 0; index <= (redirects ? 5 : 0); index += 1) {
      let response: Response;
      const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000);
      try { response = await fetch(url, { redirect: "manual", signal: requestSignal, headers: { accept: "application/json", "user-agent": "loom-node-host" } }); }
      catch {
        if (signal?.aborted) throw new PluginStoreError("PLUGIN_MARKET_CANCELLED: install cancelled");
        throw new UnavailableError(requestSignal.aborted ? "PLUGIN_NETWORK: marketplace request timed out" : "PLUGIN_NETWORK: marketplace request failed");
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!redirects || !location || index === 5) throw new PluginStoreError("PLUGIN_NETWORK: marketplace redirects are not allowed");
        url = new URL(location, url);
        if (!allowed(url, catalog)) throw new PluginStoreError("PLUGIN_MARKET_UNTRUSTED_HOST: redirect target is not allowed");
        continue;
      }
      if (!response.ok) throw new MarketplaceHttpError(response.status);
      return limitedBody(response, limit);
    }
    throw new PluginStoreError("PLUGIN_NETWORK: too many redirects");
  }

  private async resolveDownload(
    pluginId: string,
    version: string | undefined,
    catalog: URL,
    signal: AbortSignal,
    official: boolean,
  ): Promise<ResolvedDownload[] | null> {
    if (!official || !/^https?:$/u.test(catalog.protocol)) return null;
    const endpoint = new URL("/api/v1/download/resolve", catalog.origin);
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
        headers: { accept: "application/json", "content-type": "application/json", "user-agent": "loom-node-host" },
        body: JSON.stringify({ deviceId: stablePluginDeviceId(this.store.dataDir), pluginId, ...(version ? { version } : {}) }),
      });
    } catch {
      if (signal.aborted) throw new PluginStoreError("PLUGIN_MARKET_CANCELLED: install cancelled");
      return null;
    }
    if (response.status === 429 || response.status === 503) return null;
    if (response.status === 403 || response.status === 404) {
      throw new PluginStoreError(`PLUGIN_MARKET_NOT_PUBLISHED: marketplace answered ${response.status}`);
    }
    if (!response.ok) throw new PluginStoreError(`PLUGIN_NETWORK: marketplace answered ${response.status}`);
    let payload: unknown;
    try { payload = JSON.parse((await limitedBody(response, MAX_REVIEW_BYTES)).toString("utf8")); }
    catch { throw new PluginStoreError("PLUGIN_MARKET_INVALID: resolve response is not JSON"); }
    if (!isPlainRecord(payload) || !Array.isArray(payload.downloads) || payload.downloads.length === 0) {
      throw new PluginStoreError("PLUGIN_MARKET_INVALID: resolve response has no downloads");
    }
    const downloads: ResolvedDownload[] = [];
    let rejectedMirror = false;
    for (const item of payload.downloads) {
      const sizeBytes = isPlainRecord(item) ? Number(item.sizeBytes) : Number.NaN;
      if (!isPlainRecord(item) || typeof item.url !== "string" || typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/iu.test(item.sha256) || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
        throw new PluginStoreError("PLUGIN_MARKET_INVALID: resolve response has invalid download metadata");
      }
      let url: URL;
      try { url = new URL(item.url); } catch { rejectedMirror = true; continue; }
      if (!allowed(url, catalog)) { rejectedMirror = true; continue; }
      downloads.push({ url: url.href, sha256: item.sha256.toLowerCase(), sizeBytes });
    }
    if (!downloads.length && rejectedMirror) throw new PluginStoreError("PLUGIN_MARKET_UNTRUSTED_HOST: resolve targets are not allowed");
    return downloads;
  }

  private async downloadPackage(
    selected: Record<string, unknown>,
    pluginId: string,
    version: string | undefined,
    official: boolean,
    source: URL,
    signal: AbortSignal,
  ): Promise<{ bytes: Buffer; shasum: string }> {
    const fallbackUrl = typeof selected.url === "string" ? selected.url : "";
    const fallbackHash = typeof selected.shasum === "string" ? selected.shasum.toLowerCase() : "";
    const fallbackSize = Number.isSafeInteger(selected.sizeBytes) && Number(selected.sizeBytes) >= 0 ? Number(selected.sizeBytes) : null;
    const resolved = await this.resolveDownload(pluginId, version, source, signal, official);
    const candidates: ResolvedDownload[] = resolved ?? [{ url: fallbackUrl, sha256: fallbackHash, sizeBytes: fallbackSize ?? -1 }];
    let integrityFailure: PluginStoreError | null = null;
    let lastFailure: unknown = null;
    let allTransportFailures = true;
    for (const candidate of candidates) {
      try {
        const bytes = await this.fetchBytes(candidate.url, MAX_PACKAGE_BYTES, source, true, signal);
        if (candidate.sizeBytes >= 0 && bytes.length !== candidate.sizeBytes) throw new PluginStoreError("PLUGIN_INTEGRITY: package size mismatch");
        if (createHash("sha256").update(bytes).digest("hex").toLowerCase() !== candidate.sha256) throw new PluginStoreError("PLUGIN_INTEGRITY: checksum mismatch");
        return { bytes, shasum: candidate.sha256 };
      } catch (error) {
        lastFailure = error;
        if (error instanceof PluginStoreError && error.message.startsWith("PLUGIN_MARKET_CANCELLED:")) throw error;
        if (error instanceof PluginStoreError && error.message.startsWith("PLUGIN_INTEGRITY:")) integrityFailure = error;
        if (!(error instanceof UnavailableError)) allTransportFailures = false;
        if (resolved === null && candidate.url === fallbackUrl) throw error;
      }
    }
    if (integrityFailure) throw integrityFailure;
    if (resolved !== null && allTransportFailures) {
      const fallback = await this.fetchBytes(fallbackUrl, MAX_PACKAGE_BYTES, source, true, signal);
      if (fallbackSize !== null && fallback.length !== fallbackSize) throw new PluginStoreError("PLUGIN_INTEGRITY: package size mismatch");
      if (createHash("sha256").update(fallback).digest("hex").toLowerCase() !== fallbackHash) throw new PluginStoreError("PLUGIN_INTEGRITY: checksum mismatch");
      return { bytes: fallback, shasum: fallbackHash };
    }
    if (lastFailure instanceof Error) throw lastFailure;
    throw new PluginStoreError("PLUGIN_NETWORK: all marketplace download sources failed");
  }

  private cached(): Catalog | null {
    try { const data: unknown = JSON.parse(readFileSync(this.catalogPath, "utf8")); return isPlainRecord(data) && Array.isArray(data.plugins) ? data as Catalog : null; }
    catch { return null; }
  }

  async refresh(force = true): Promise<Record<string, unknown>> {
    const source = this.source();
    if (!force) {
      try { const meta: unknown = JSON.parse(readFileSync(this.metaPath, "utf8")); if (isPlainRecord(meta) && meta.sourceUrl === source.href && this.cached()) return meta; }
      catch { /* cache miss */ }
    }
    const sequence = ++this.sequence;
    let data: unknown;
    try { data = JSON.parse((await this.fetchBytes(source.href, MAX_MARKET_BYTES, source)).toString("utf8")); }
    catch (error) { if (error instanceof SyntaxError) throw new PluginStoreError("PLUGIN_MARKET_INVALID: catalog is not JSON"); throw error; }
    if (!isPlainRecord(data) || !Array.isArray(data.plugins) || !data.plugins.length || data.plugins.some((entry) => !isPlainRecord(entry) || typeof entry.id !== "string")) throw new PluginStoreError("PLUGIN_MARKET_INVALID: catalog has no valid plugins");
    const base = typeof data.artifactBaseUrl === "string" ? data.artifactBaseUrl : source.href.slice(0, source.href.lastIndexOf("/") + 1);
    for (const entry of data.plugins as CatalogEntry[]) for (const version of entry.versions ?? []) if (typeof version.url === "string" && !/^[a-z][a-z0-9+.-]*:/iu.test(version.url)) version.url = new URL(version.url, base).href;
    const meta = { sourceUrl: source.href, providerId: data.providerId ?? "official", fetchedAt: new Date().toISOString(), pluginCount: data.plugins.length };
    const result = { ...meta, name: data.name, homepage: data.homepage, updatedAt: data.updatedAt };
    if (sequence < this.publishedSequence && this.published) return this.published;
    mkdirSync(dirname(this.catalogPath), { recursive: true, mode: 0o700 });
    const a = this.catalogPath + "." + sequence + ".tmp"; const b = this.metaPath + "." + sequence + ".tmp";
    try { writeFileSync(a, JSON.stringify(data), { flag: "wx", mode: 0o600 }); writeFileSync(b, JSON.stringify(meta), { flag: "wx", mode: 0o600 }); renameSync(a, this.catalogPath); renameSync(b, this.metaPath); }
    finally { rmSync(a, { force: true }); rmSync(b, { force: true }); }
    this.publishedSequence = sequence; this.published = result; return result;
  }

  private async catalog(refresh = false): Promise<Catalog> {
    let result = this.cached(); if (!result && refresh) { await this.refresh(true); result = this.cached(); }
    if (!result) throw new PluginStoreError("PLUGIN_MARKET_INVALID: cached catalog is unavailable"); return result;
  }

  private summary(entry: CatalogEntry): Record<string, unknown> {
    const versions = (entry.versions ?? []).filter((v) => !v.yanked);
    const latest = [...versions].sort((a, b) => versionCompare(String(b.version ?? "0"), String(a.version ?? "0")))[0];
    const installed = this.store.list().find((row) => row.id === entry.id);
    const declaredTrust = String(entry.trust ?? (entry.verified ? "verified" : "community"));
    const verified = declaredTrust === "verified" && this.source().href === "https://plugins.aiuo.net/catalog.json";
    let installable = false;
    try { installable = Boolean(latest && typeof latest.url === "string" && typeof latest.shasum === "string" && /^[a-f0-9]{64}$/iu.test(latest.shasum) && allowed(new URL(latest.url), this.source())); } catch { /* invalid metadata */ }
    return {
      id: entry.id, name: localized(entry.i18n, this.locale, "name", entry.name ?? ""), description: localized(entry.i18n, this.locale, "description", entry.description ?? ""),
      author: entry.author ?? "", iconUrl: entry.iconUrl ?? null, latestVersion: latest?.version ?? "0.0.0", downloads: entry.downloads ?? null,
      updatedAt: latest?.publishedAt ?? new Date().toISOString(), categories: entry.categories ?? [], permissionSummary: latest?.permissions ?? [],
      verified, trust: verified ? "verified" : declaredTrust === "community" ? "community" : "unknown", publisherId: entry.publisherId ?? null,
      installed: Boolean(installed), installedVersion: installed?.version ?? null,
      updateAvailable: Boolean(installed && latest && versionCompare(String(latest.version), String(installed.version)) > 0), installable,
      yanked: Boolean(entry.versions?.length && !versions.length),
    };
  }

  async search(query = "", category = ""): Promise<Record<string, unknown>> {
    const catalog = await this.catalog(true); const needle = query.trim().toLowerCase();
    const plugins = catalog.plugins.filter((entry) => !category || (Array.isArray(entry.categories) && entry.categories.some((value) => String(value).toLowerCase() === category.toLowerCase())))
      .filter((entry) => !needle || [entry.id, entry.name, entry.description, entry.author].some((value) => String(value ?? "").toLowerCase().includes(needle))).map((entry) => this.summary(entry));
    return { plugins, providerId: catalog.providerId ?? "official", sourceUrl: this.source().href };
  }

  async detail(id: string): Promise<Record<string, unknown>> {
    const catalog = await this.catalog(); const entry = catalog.plugins.find((item) => item.id === id);
    if (!entry) throw new PluginStoreError("PLUGIN_NOT_FOUND: " + id);
    const versions = [...(entry.versions ?? [])].sort((a, b) => versionCompare(String(b.version ?? "0"), String(a.version ?? "0")));
    const latest = versions.find((item) => !item.yanked) ?? versions[0] ?? {};
    return { plugin: { ...this.summary(entry), readmeMarkdown: entry.readmeMarkdown ?? null, versions, screenshots: entry.screenshots ?? [], homepage: entry.homepage ?? null, repository: entry.repository ?? null, permissions: latest.permissions ?? [], safetyNotes: localized(entry.i18n, this.locale, "safetyNotes", entry.safetyNotes ?? null) } };
  }

  async install(params: Record<string, unknown>): Promise<unknown> {
    const id = typeof params.id === "string" ? params.id.trim() : ""; const catalog = await this.catalog(true); const entry = catalog.plugins.find((item) => item.id === id);
    if (!entry) throw new PluginStoreError("PLUGIN_NOT_FOUND: " + id);
    const versions = entry.versions ?? []; const requested = typeof params.version === "string" ? params.version : "";
    const selected = requested ? versions.find((item) => item.version === requested) : [...versions].filter((item) => !item.yanked).sort((a, b) => versionCompare(String(b.version ?? "0"), String(a.version ?? "0")))[0];
    if (!selected || selected.yanked) throw new PluginStoreError("PLUGIN_MARKET_YANKED: requested version was withdrawn");
    if (!Array.isArray(params.grantedPermissions)) throw new PluginStoreError("PLUGIN_PERMISSION_DENIED: explicit permission grants are required for marketplace installation");
    if (typeof selected.url !== "string" || typeof selected.shasum !== "string" || !/^[a-f0-9]{64}$/iu.test(selected.shasum)) throw new PluginStoreError("PLUGIN_MARKET_INVALID: package download metadata is missing");
    if (this.installControllers.has(id)) throw new AlreadyExistsError("PLUGIN_INSTALL_IN_PROGRESS: installation is already running");
    const controller = new AbortController(); this.installControllers.set(id, controller); const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
    const selectedVersion = String(selected.version);
    this.progress(id, selectedVersion, "resolve");
    const path = join(this.store.dataDir, "plugins", "cache", "download", `market-${randomUUID()}.piplug`);
    try {
      const source = this.source();
      const downloaded = await this.downloadPackage(selected, id, requested || undefined, catalog.providerId === "official" || source.href === OFFICIAL_CATALOG_URL, source, signal);
      this.progress(id, selectedVersion, "download", { receivedBytes: downloaded.bytes.length, totalBytes: downloaded.bytes.length });
      const bytes = downloaded.bytes;
      writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
      const grants = params.grantedPermissions.filter((v): v is string => typeof v === "string");
      this.progress(id, selectedVersion, "verify");
      this.progress(id, selectedVersion, "install");
      const result = await this.store.installFromPackage(path, { source: "marketplace", enable: params.enable !== false, autoUpdate: params.autoUpdate === true, expectedShasum: downloaded.shasum, expectedPluginId: id, expectedVersion: selectedVersion, signal, grantedPermissions: grants, marketplace: { providerId: catalog.providerId ?? "official", shasum: downloaded.shasum, publisherId: entry.publisherId ?? null, trust: this.summary(entry).trust, provenance: selected.provenance ?? null } });
      this.progress(id, selectedVersion, "enable");
      return result;
    } catch (error) {
      this.progress(id, selectedVersion, "install", { error: error instanceof Error ? error.message : String(error) });
      throw error;
    } finally { if (this.installControllers.get(id) === controller) this.installControllers.delete(id); rmSync(path, { force: true }); }
  }

  cancelInstall(id: string): { cancelled: boolean; id: string } { const controller = this.installControllers.get(id); controller?.abort(); return { cancelled: Boolean(controller), id }; }

  async checkUpdates(refreshRemote = true): Promise<Record<string, unknown>> {
    if (refreshRemote) { try { await this.refresh(true); } catch (error) { if (!this.cached()) throw error; } }
    const catalog = this.cached(); if (!catalog) return { updates: [], plugins: this.store.list() };
    const states = new Map<string, { updateAvailable: Record<string, unknown> | null; yanked: Record<string, unknown> | null }>(); const updates: Record<string, unknown>[] = [];
    for (const row of this.store.list() as PluginRow[]) {
      const versions = catalog.plugins.find((item) => item.id === row.id)?.versions ?? [];
      const withdrawn = versions.find((item) => item.version === row.version && item.yanked);
      const latest = [...versions].filter((item) => !item.yanked).sort((a, b) => versionCompare(String(b.version ?? "0"), String(a.version ?? "0")))[0];
      const update = latest && versionCompare(String(latest.version), String(row.version ?? "0")) > 0 ? {
        version: latest.version, changelog: latest.changelog ?? null, shasum: latest.shasum ?? "", url: latest.url ?? "",
        permissionDiff: (Array.isArray(latest.permissions) ? latest.permissions : []).filter((p) => !(Array.isArray(row.permissions) && row.permissions.includes(p))),
      } : null;
      states.set(row.id, { updateAvailable: update, yanked: withdrawn ? { version: withdrawn.version, reason: withdrawn.yankedReason ?? null } : null });
      if (update) updates.push(update);
    }
    this.store.updateMarketplaceStatus(states); return { updates, plugins: this.store.list() };
  }

  async applyUpdates(onlyAuto = true): Promise<Record<string, unknown>> {
    const checked = await this.checkUpdates(false) as { plugins: PluginRow[] }; const results = [];
    for (const row of checked.plugins) {
      if (!isPlainRecord(row.updateAvailable) || (onlyAuto && !row.autoUpdate)) continue;
      const diff = Array.isArray(row.updateAvailable.permissionDiff) ? row.updateAvailable.permissionDiff : [];
      if (!onlyAuto && diff.length) throw new PluginStoreError("PLUGIN_PERMISSION_DENIED: manual updates with new permissions require explicit approval");
      if (onlyAuto && diff.length) continue;
      const permissions = Array.isArray(row.permissions) ? row.permissions.filter((p): p is string => typeof p === "string") : [];
      results.push(await this.install({ id: row.id, version: row.updateAvailable.version, enable: true, autoUpdate: row.autoUpdate, grantedPermissions: [...new Set([...permissions, ...diff.filter((p): p is string => typeof p === "string")])] }));
    }
    return { results: results.map((item) => isPlainRecord(item) ? item.result : item), plugins: this.store.list() };
  }

  private reviewOrigin(): URL { const source = this.source(); if (!/^https?:$/u.test(source.protocol) || source.username || source.password) throw new PluginStoreError("PLUGIN_NETWORK: reviews need an http(s) marketplace"); return new URL(source.origin); }

  async reviews(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const origin = this.reviewOrigin();
    if (method === "market.reviewSummaries" || method === "market.reviewTickers") {
      const ids = params.pluginIds; if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) throw new InvalidArgumentError("pluginIds must be an array of strings");
      const key = method === "market.reviewSummaries" ? "summaries" : "tickers"; if (!ids.length) return { [key]: {} };
      const url = new URL("/api/v1/" + (key === "summaries" ? "review-summaries" : "review-tickers"), origin); url.searchParams.set("pluginIds", [...new Set(ids)].join(","));
      const payload: unknown = JSON.parse((await this.fetchBytes(url.href, MAX_REVIEW_BYTES, origin)).toString("utf8")); const map = isPlainRecord(payload) && isPlainRecord(payload[key]) ? payload[key] : {};
      return { [key]: Object.fromEntries(Object.entries(map).filter(([id]) => ids.includes(id))) };
    }
    const id = typeof params.pluginId === "string" ? params.pluginId.trim() : ""; if (!id || id.length > 128) throw new InvalidArgumentError("pluginId is required");
    const url = new URL("/api/v1/plugins/" + encodeURIComponent(id) + "/reviews", origin); url.searchParams.set("limit", String(Math.min(Math.max(Number(params.limit ?? 20) || 20, 1), 100)));
    url.searchParams.set("sentiment", String(params.sentiment ?? "all")); url.searchParams.set("sort", String(params.sort ?? "newest")); if (params.cursor != null) url.searchParams.set("cursor", String(params.cursor));
    const page: unknown = JSON.parse((await this.fetchBytes(url.href, MAX_REVIEW_BYTES, origin)).toString("utf8"));
    if (!isPlainRecord(page)) throw new PluginStoreError("PLUGIN_MARKET_INVALID: reviews response is invalid");
    return { ...page, reviewUrl: new URL("/plugins/" + encodeURIComponent(id) + "#reviews", origin).href };
  }
}

export const registerPluginMarketModule = (market: PluginMarket): HostControlModule => (registry) => {
  registry.registerDesktopMethod("market.refresh", (p) => market.refresh(p.force !== false));
  registry.registerDesktopMethod("market.search", (p) => market.search(typeof p.query === "string" ? p.query : "", typeof p.category === "string" ? p.category : ""));
  registry.registerDesktopMethod("market.getDetail", (p) => market.detail(typeof p.id === "string" ? p.id : ""));
  registry.registerDesktopMethod("market.install", (p) => market.install(p));
  registry.registerDesktopMethod("market.cancelInstall", (p) => market.cancelInstall(typeof p.id === "string" ? p.id : ""));
  registry.registerDesktopMethod("market.checkUpdates", (p) => market.checkUpdates(p.refreshRemote !== false));
  registry.registerDesktopMethod("market.applyUpdates", (p) => market.applyUpdates(p.onlyAuto !== false));
  for (const method of ["market.reviewSummaries", "market.reviewTickers", "market.reviews"]) registry.registerDesktopMethod(method, (p) => market.reviews(method, p));
};
