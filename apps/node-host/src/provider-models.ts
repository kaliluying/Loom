import { InvalidArgumentError, NotFoundError } from "./errors.js";
import { canonicalJsonStringify, parseStrictJson } from "./json.js";
import { isPlainRecord, readOwnField } from "./rpc-fields.js";
import { readNullableString, readNumber, readString, type DbRow, type NodeHostStore } from "./store.js";

const APP_SETTINGS_NS = "app";
const PROVIDERS_ORDER_KEY = "providers.order";
const PROVIDER_MODELS_NS = "provider_models";

export type ProtoProviderModelsResponse = {
  modelsJson: string;
  cached: number;
};

type ModelCatalogRecord = {
  providerId: string;
  modelId: string;
  displayName: string;
  source: string;
  capabilities: unknown;
  contextWindow: unknown;
  discoveryState: string | null;
};

function tryParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function modelCacheKey(providerId: string): string {
  return `models:${providerId}`;
}

function rawFieldToString(value: unknown): string {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : String(value);
}

function firstTruthyString(...values: unknown[]): string {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== "" && value !== false && value !== 0) {
      return typeof value === "string" ? value : String(value);
    }
  }
  return "";
}

function readKvJson(store: NodeHostStore, ns: string, key: string): unknown {
  const row = store.queryOne("SELECT value_json FROM kv WHERE ns = ? AND key = ?", ns, key);
  return row ? tryParseJson(readString(row, "value_json")) : undefined;
}

function writeKvJson(store: NodeHostStore, ns: string, key: string, value: unknown): void {
  store.db
    .prepare("INSERT OR REPLACE INTO kv (ns, key, value_json, updated_at) VALUES (?, ?, ?, ?)")
    .run(ns, key, canonicalJsonStringify(value), store.nowMs());
}

/** Parse configured model binding objects from `providers.models_json`, matching Python `_configured_models`. */
export function configuredModels(modelsJson: string | null): Record<string, unknown>[] {
  const parsed = tryParseJson(modelsJson || "[]");
  if (!Array.isArray(parsed)) return [];
  const result: Record<string, unknown>[] = [];
  for (const item of parsed) {
    if (!isPlainRecord(item)) continue;
    const rawId = readOwnField(item, "id");
    if (rawFieldToString(rawId).trim()) {
      result.push(item);
    }
  }
  return result;
}

/** Collect lowercased user-bound model IDs (falling back to `defaultModelId` when `modelsJson` has none). */
export function boundModelIds(
  modelsJson: string | null,
  defaultModelId: string | null,
): Set<string> {
  const ids = new Set<string>();
  for (const model of configuredModels(modelsJson)) {
    const id = rawFieldToString(readOwnField(model, "id")).trim().toLowerCase();
    if (id) ids.add(id);
  }
  const fallback = (defaultModelId || "").trim().toLowerCase();
  if (ids.size === 0 && fallback) {
    ids.add(fallback);
  }
  return ids;
}

/** Read `app/providers.order` rank map (`providerId -> 0-based index`), matching Python `list_providers`. */
export function readProviderOrderRanks(store: NodeHostStore): Map<string, number> {
  const savedOrder = readKvJson(store, APP_SETTINGS_NS, PROVIDERS_ORDER_KEY);
  const ranks = new Map<string, number>();
  if (!Array.isArray(savedOrder)) return ranks;
  for (let index = 0; index < savedOrder.length; index += 1) {
    const entry = savedOrder[index];
    if (typeof entry === "string") {
      ranks.set(entry, index);
    }
  }
  return ranks;
}

/** Read saved `app/providers.order` string entries if present as a JSON array. */
export function readSavedProviderOrderList(store: NodeHostStore): string[] | null {
  const saved = readKvJson(store, APP_SETTINGS_NS, PROVIDERS_ORDER_KEY);
  if (!Array.isArray(saved)) return null;
  return saved.filter((item): item is string => typeof item === "string");
}

/** Persist the ordered provider ID list in `kv('app', 'providers.order')`. */
export function writeProviderOrderList(store: NodeHostStore, orderedIds: string[]): void {
  writeKvJson(store, APP_SETTINGS_NS, PROVIDERS_ORDER_KEY, orderedIds);
}

/** Sort provider items stably by `providers.order` rank, then `ranks.size + createdAtMs`. */
export function sortByProviderOrder<T extends { id: string; createdAtMs: number }>(
  store: NodeHostStore,
  items: readonly T[],
): T[] {
  const ranks = readProviderOrderRanks(store);
  const sortKey = (item: T): number =>
    ranks.get(item.id) ?? ranks.size + Math.trunc(item.createdAtMs || 0);
  return [...items].sort((left, right) => sortKey(left) - sortKey(right));
}

/** Delete cached discovery models for `providerId` from `kv('provider_models')`. */
export function deleteProviderModelCache(store: NodeHostStore, providerId: string): void {
  store.db
    .prepare("DELETE FROM kv WHERE ns = ? AND key = ?")
    .run(PROVIDER_MODELS_NS, modelCacheKey(providerId));
}

/** Prune discovered cache entries whose user binding was removed during `UpdateProvider`. */
export function pruneProviderModelCache(
  store: NodeHostStore,
  providerId: string,
  oldModelsJson: string | null,
  oldDefaultModelId: string | null,
  newModelsJson: string | null,
  newDefaultModelId: string | null,
): void {
  const oldIds = boundModelIds(oldModelsJson, oldDefaultModelId);
  const newIds = boundModelIds(newModelsJson, newDefaultModelId);
  const removed = new Set<string>();
  for (const oldId of oldIds) {
    if (!newIds.has(oldId)) removed.add(oldId);
  }
  if (removed.size === 0) return;

  const key = modelCacheKey(providerId);
  const cached = readKvJson(store, PROVIDER_MODELS_NS, key);
  if (!Array.isArray(cached)) return;

  const kept: Record<string, unknown>[] = [];
  for (const entry of cached) {
    if (!isPlainRecord(entry)) continue;
    const modelId = rawFieldToString(readOwnField(entry, "modelId")).trim().toLowerCase();
    if (!removed.has(modelId)) {
      kept.push(entry);
    }
  }
  store.db
    .prepare("UPDATE kv SET value_json = ?, updated_at = ? WHERE ns = ? AND key = ?")
    .run(canonicalJsonStringify(kept), store.nowMs(), PROVIDER_MODELS_NS, key);
}

function projectUserModel(providerId: string, model: Record<string, unknown>): ModelCatalogRecord {
  const rawId = readOwnField(model, "id");
  const modelId = rawFieldToString(rawId);
  const rawName = readOwnField(model, "name");
  const rawDisplayName = readOwnField(model, "displayName");
  const hasCapabilities = Object.prototype.hasOwnProperty.call(model, "capabilities");
  const hasContextWindow = Object.prototype.hasOwnProperty.call(model, "contextWindow");
  return {
    providerId,
    modelId,
    displayName: firstTruthyString(rawName, rawDisplayName, rawId),
    source: "user",
    capabilities: hasCapabilities ? readOwnField(model, "capabilities") : [],
    contextWindow: hasContextWindow ? readOwnField(model, "contextWindow") : null,
    discoveryState: null,
  };
}

function listProviderModelsLocked(store: NodeHostStore, providerId: string): unknown[] {
  const rawRows = store.queryAll("SELECT id, models_json, created_at_ms FROM providers");
  const ordered = sortByProviderOrder(
    store,
    rawRows.map((row) => ({
      id: readString(row, "id"),
      modelsJson: readNullableString(row, "models_json"),
      createdAtMs: readNumber(row, "created_at_ms", 0),
    })),
  );
  const selected = providerId ? ordered.filter((p) => p.id === providerId) : ordered;
  const result: unknown[] = [];
  for (const provider of selected) {
    for (const model of configuredModels(provider.modelsJson)) {
      result.push(projectUserModel(provider.id, model));
    }
    const cached = readKvJson(store, PROVIDER_MODELS_NS, modelCacheKey(provider.id));
    if (Array.isArray(cached)) {
      for (const entry of cached) {
        if (isPlainRecord(entry)) result.push(entry);
      }
    }
  }
  return result;
}

/** List configured and cached discovered models for one provider or all providers in display order. */
export function listProviderModels(
  store: NodeHostStore,
  providerId = "",
): ProtoProviderModelsResponse {
  const models = store.withReadTransaction(() => listProviderModelsLocked(store, providerId));
  return { modelsJson: canonicalJsonStringify(models), cached: 0 };
}

function normalizeDiscoveredModels(
  providerId: string,
  models: unknown[],
): ModelCatalogRecord[] {
  const normalized: ModelCatalogRecord[] = [];
  for (const entry of models) {
    if (!isPlainRecord(entry)) continue;
    const rawCandidate = firstTruthyString(
      readOwnField(entry, "modelId"),
      readOwnField(entry, "id"),
    ).trim();
    if (!rawCandidate) continue;
    const displayName =
      firstTruthyString(
        readOwnField(entry, "displayName"),
        readOwnField(entry, "name"),
        rawCandidate,
      ).trim() || rawCandidate;
    const hasCapabilities = Object.prototype.hasOwnProperty.call(entry, "capabilities");
    const hasContextWindow = Object.prototype.hasOwnProperty.call(entry, "contextWindow");
    normalized.push({
      providerId,
      modelId: rawCandidate,
      displayName,
      source: "discovered",
      capabilities: hasCapabilities ? readOwnField(entry, "capabilities") : [],
      contextWindow: hasContextWindow ? readOwnField(entry, "contextWindow") : null,
      discoveryState: "published",
    });
  }
  return normalized;
}

function cloneRecordWithDiscoveryState(
  entry: Record<string, unknown>,
  discoveryState: string,
): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(entry)) {
    const desc = Object.getOwnPropertyDescriptor(entry, key);
    if (desc && desc.value !== undefined) {
      Object.defineProperty(copy, key, {
        value: desc.value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  copy.discoveryState = discoveryState;
  return copy;
}

function mergeCachedModels(
  currentRaw: unknown,
  normalized: ModelCatalogRecord[],
  complete: boolean,
  providerRow: DbRow,
): Record<string, unknown>[] {
  const byId = new Map<string, Record<string, unknown>>();
  if (Array.isArray(currentRaw)) {
    for (const item of currentRaw) {
      if (!isPlainRecord(item)) continue;
      const key = rawFieldToString(readOwnField(item, "modelId")).trim().toLowerCase();
      byId.set(key, item);
    }
  }
  if (complete && normalized.length > 0) {
    const publishedIds = new Set(normalized.map((model) => model.modelId.toLowerCase()));
    const configuredIds = boundModelIds(
      readNullableString(providerRow, "models_json"),
      readNullableString(providerRow, "default_model_id"),
    );
    for (const key of [...byId.keys()]) {
      if (publishedIds.has(key)) continue;
      const existing = byId.get(key);
      if (existing && configuredIds.has(key)) {
        byId.set(key, cloneRecordWithDiscoveryState(existing, "unlisted"));
      } else {
        byId.delete(key);
      }
    }
  }
  for (const model of normalized) {
    byId.set(model.modelId.toLowerCase(), model);
  }
  return [...byId.values()];
}

/** Merge discovered models into the provider cache when the saved endpoint matches what was probed. */
export function cacheProviderModels(
  store: NodeHostStore,
  input: {
    providerId: string;
    modelsJson: string;
    complete: boolean;
    expectedBaseUrl?: string;
    expectedApiStyle?: string;
  },
): ProtoProviderModelsResponse {
  const parsed: unknown = input.modelsJson ? parseStrictJson(input.modelsJson) : [];
  if (!Array.isArray(parsed)) {
    throw new InvalidArgumentError("models must be an array");
  }
  const normalized = normalizeDiscoveredModels(input.providerId, parsed);

  return store.withImmediateTransaction(() => {
    const row = store.queryOne(
      "SELECT id, base_url, api_style, models_json, default_model_id FROM providers WHERE id = ?",
      input.providerId,
    );
    if (!row) {
      throw new NotFoundError("provider not found");
    }
    const savedBaseUrl = (readNullableString(row, "base_url") ?? "").trim().replace(/\/+$/, "");
    if (input.expectedBaseUrl !== undefined && input.expectedBaseUrl !== savedBaseUrl) {
      return { modelsJson: "[]", cached: 0 };
    }
    const savedApiStyle = readNullableString(row, "api_style") || "chat_completions";
    if (input.expectedApiStyle !== undefined && input.expectedApiStyle !== savedApiStyle) {
      return { modelsJson: "[]", cached: 0 };
    }

    const key = modelCacheKey(input.providerId);
    const current = readKvJson(store, PROVIDER_MODELS_NS, key);
    const merged = mergeCachedModels(current, normalized, input.complete, row);
    writeKvJson(store, PROVIDER_MODELS_NS, key, merged);

    const models = listProviderModelsLocked(store, input.providerId);
    return {
      modelsJson: canonicalJsonStringify(models),
      cached: normalized.length,
    };
  });
}
