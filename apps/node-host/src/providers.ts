import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import {
  AlreadyExistsError,
  FailedPreconditionError,
  InvalidArgumentError,
  NotFoundError,
} from "./errors.js";
import {
  syncPluginProviders,
  type PluginProviderDeclarationInput,
} from "./plugin-providers.js";
import {
  cacheProviderModels,
  deleteProviderModelCache,
  listProviderModels,
  pruneProviderModelCache,
  readSavedProviderOrderList,
  sortByProviderOrder,
  writeProviderOrderList,
} from "./provider-models.js";
import {
  forgetProviderSecretCleanup,
  queueProviderSecretCleanup,
  recoverProviderSecrets,
  resolveProviderSecret,
  rowToProtoProvider,
  stageProviderSecret,
  withProviderWrite,
  type ProtoProviderRecord,
  type ProtoProviderResponse,
} from "./provider-secrets.js";
import {
  isPlainRecord,
  readBooleanField,
  readNumberField,
  readOptionalBooleanField,
  readOwnField,
  readStringField,
} from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { type NodeSecretStore, secretRefForProvider, secretRefForProviderOauth } from "./secrets.js";
import { NodeSecretStore as NodeSecretStoreClass } from "./secrets.js";
import { readNullableString, readNumber, readString, type NodeHostStore } from "./store.js";

const MAX_PROVIDER_ID_LENGTH = 128;
const DEFAULT_AUTH_KIND = "api_key_and_base_url";

export type ProtoProvidersResponse = { providers: ProtoProviderRecord[] };
export type ProtoDeleteProviderResponse = { ok: boolean };
export type ProtoReorderProvidersResponse = { moved: boolean };

function readOptionalStringField(obj: unknown, key: string): string | undefined {
  const value = readOwnField(obj, key);
  return typeof value === "string" ? value : undefined;
}

function readNonEmptyStringField(obj: unknown, key: string): string | undefined {
  const value = readStringField(obj, key);
  return value ? value : undefined;
}

/** List configured providers ordered by `app/providers.order` then creation timestamp. */
export function listProviders(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  includeDisabled = false,
): ProtoProvidersResponse {
  const providers = store.withReadTransaction(() => {
    const query = includeDisabled
      ? "SELECT * FROM providers"
      : "SELECT * FROM providers WHERE enabled = 1";
    const rows = store.queryAll(query);
    const projected = rows.map((row) => rowToProtoProvider(store, secretStore, row));
    return sortByProviderOrder(store, projected);
  });
  return { providers };
}

/** Fetch one provider record by ID without returning raw secret material. */
export function getProvider(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  id: string,
): ProtoProviderResponse {
  const row = store.queryOne("SELECT * FROM providers WHERE id = ?", id);
  if (!row) return { found: false };
  return { provider: rowToProtoProvider(store, secretStore, row), found: true };
}

/** Create a provider record and optionally stage/commit its encrypted API key secret. */
export function createProvider(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  input: {
    id?: string;
    name: string;
    vendorKey?: string;
    baseUrl?: string;
    apiStyle?: string;
    authKind?: string;
    modelsJson?: string;
    defaultModelId?: string;
    configJson?: string;
    secretValue?: string;
    enabled?: boolean;
  },
): ProtoProviderResponse {
  const name = input.name.trim();
  if (!name) throw new InvalidArgumentError("name must not be empty");

  const trimmedId = (input.id ?? "").trim();
  const providerId = trimmedId || store.generateId("provider");
  if (providerId.length > MAX_PROVIDER_ID_LENGTH) {
    throw new InvalidArgumentError("provider id exceeds maximum length");
  }

  const vendorKey = input.vendorKey || "custom";
  const baseUrl = input.baseUrl || "";
  const apiStyle = input.apiStyle || "";
  const authKind = input.authKind || DEFAULT_AUTH_KIND;
  const modelsJson = input.modelsJson || "[]";
  const defaultModelId = input.defaultModelId || "";
  const configJson = input.configJson || "{}";
  const secretValue = input.secretValue ?? "";
  const enabled = input.enabled ?? true;
  const now = store.nowMs();

  return withProviderWrite(store, secretStore, () => {
    const existing = store.queryOne("SELECT 1 FROM providers WHERE id = ?", providerId);
    if (existing) throw new AlreadyExistsError("provider already exists");

    let secretRef: string | null = null;
    if (authKind !== "none" && secretValue) {
      secretRef = secretRefForProvider(providerId);
      stageProviderSecret(store, secretStore, secretRef, secretValue);
    }

    const row = store.withImmediateTransaction(() => {
      if (store.queryOne("SELECT 1 FROM providers WHERE id = ?", providerId)) {
        throw new AlreadyExistsError("provider already exists");
      }
      store.db
        .prepare(
          `INSERT INTO providers (
             id, name, vendor_key, base_url, api_style, auth_kind,
             secret_ref, models_json, default_model_id, config_json,
             enabled, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          providerId,
          name,
          vendorKey,
          baseUrl,
          apiStyle,
          authKind,
          secretRef,
          modelsJson,
          defaultModelId,
          configJson,
          enabled ? 1 : 0,
          now,
          now,
        );
      if (secretRef) forgetProviderSecretCleanup(store, secretRef);
      const inserted = store.queryOne("SELECT * FROM providers WHERE id = ?", providerId);
      if (!inserted) throw new NotFoundError("provider not found");
      return inserted;
    });

    return { provider: rowToProtoProvider(store, secretStore, row), found: true };
  });
}

/** Update an existing user-owned provider, rotating/clearing secrets and pruning model caches safely. */
export function updateProvider(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  input: {
    id: string;
    name?: string;
    vendorKey?: string;
    baseUrl?: string;
    apiStyle?: string;
    authKind?: string;
    modelsJson?: string;
    defaultModelId?: string;
    configJson?: string;
    secretValue?: string;
    enabled?: boolean;
  },
): ProtoProviderResponse {
  return withProviderWrite(store, secretStore, () => {
    const curr = store.queryOne("SELECT * FROM providers WHERE id = ?", input.id);
    if (!curr) throw new NotFoundError("provider not found");

    const ownerPluginId = readNullableString(curr, "owner_plugin_id");
    if (ownerPluginId) {
      throw new FailedPreconditionError(
        `PROVIDER_OWNED_BY_PLUGIN: provider ${input.id} is declared by plugin ${ownerPluginId}`,
      );
    }

    const newName = input.name !== undefined ? input.name.trim() : readString(curr, "name");
    if (!newName) throw new InvalidArgumentError("name must not be empty");

    const currBaseUrl = readNullableString(curr, "base_url");
    const currApiStyle = readNullableString(curr, "api_style");
    const currModelsJson = readNullableString(curr, "models_json");
    const currDefaultModelId = readNullableString(curr, "default_model_id");
    const newVendorKey = input.vendorKey ?? readString(curr, "vendor_key", "custom");
    const newBaseUrl = input.baseUrl ?? currBaseUrl;
    const newApiStyle = input.apiStyle ?? currApiStyle;
    const newAuthKind = input.authKind ?? readString(curr, "auth_kind", DEFAULT_AUTH_KIND);
    const newModelsJson = input.modelsJson ?? currModelsJson;
    const newDefaultModelId = input.defaultModelId ?? currDefaultModelId;
    const newConfigJson = input.configJson ?? readString(curr, "config_json", "{}");
    const newEnabled = input.enabled ?? (readNumber(curr, "enabled", 1) !== 0);

    let secretRef = readNullableString(curr, "secret_ref");
    let cleanup: Array<string | null> = [];
    let stagedRef: string | null = null;
    if (newAuthKind === "none" || input.secretValue === "") {
      cleanup = [secretRef, secretRefForProvider(input.id)];
      if (newAuthKind === "none") cleanup.push(secretRefForProviderOauth(input.id));
      secretRef = null;
    } else if (input.secretValue !== undefined) {
      cleanup = [secretRef, secretRefForProvider(input.id)];
      secretRef = `${secretRefForProvider(input.id)}:${randomUUID().replaceAll("-", "")}`;
      stageProviderSecret(store, secretStore, secretRef, input.secretValue);
      stagedRef = secretRef;
    }

    const now = store.nowMs();
    const updated = store.withImmediateTransaction(() => {
      queueProviderSecretCleanup(store, ...cleanup);
      store.db
        .prepare(
          `UPDATE providers SET
             name = ?, vendor_key = ?, base_url = ?, api_style = ?,
             auth_kind = ?, secret_ref = ?, models_json = ?, default_model_id = ?,
             config_json = ?, enabled = ?, updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          newName,
          newVendorKey,
          newBaseUrl,
          newApiStyle,
          newAuthKind,
          secretRef,
          newModelsJson,
          newDefaultModelId,
          newConfigJson,
          newEnabled ? 1 : 0,
          now,
          input.id,
        );

      if (newBaseUrl !== currBaseUrl || newApiStyle !== currApiStyle) {
        deleteProviderModelCache(store, input.id);
      } else if (newModelsJson !== currModelsJson || newDefaultModelId !== currDefaultModelId) {
        pruneProviderModelCache(
          store,
          input.id,
          currModelsJson,
          currDefaultModelId,
          newModelsJson,
          newDefaultModelId,
        );
      }

      if (stagedRef) forgetProviderSecretCleanup(store, stagedRef);
      const row = store.queryOne("SELECT * FROM providers WHERE id = ?", input.id);
      if (!row) throw new NotFoundError("provider not found");
      return row;
    });

    return { provider: rowToProtoProvider(store, secretStore, updated), found: true };
  });
}

/** Delete a user-owned provider, queuing its secret cleanup and deleting cached discovery models. */
export function deleteProvider(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  id: string,
): { ok: boolean } {
  return withProviderWrite(store, secretStore, () =>
    store.withImmediateTransaction(() => {
      const row = store.queryOne("SELECT * FROM providers WHERE id = ?", id);
      if (!row) return { ok: false };
      const ownerPluginId = readNullableString(row, "owner_plugin_id");
      if (ownerPluginId) {
        throw new FailedPreconditionError(
          `PROVIDER_OWNED_BY_PLUGIN: provider ${id} is declared by plugin ${ownerPluginId}`,
        );
      }
      queueProviderSecretCleanup(
        store,
        readNullableString(row, "secret_ref"),
        secretRefForProvider(id),
        secretRefForProviderOauth(id),
      );
      store.db.prepare("DELETE FROM providers WHERE id = ?").run(id);
      deleteProviderModelCache(store, id);
      return { ok: true };
    }),
  );
}

/** Rotate or clear a provider's API key secret value. */
export function setProviderSecret(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  id: string,
  secretValue: string,
): ProtoProviderResponse {
  return updateProvider(store, secretStore, { id, secretValue });
}

/** Move `id` before or after `targetId` in `kv('app', 'providers.order')`. */
export function reorderProviders(
  store: NodeHostStore,
  input: { id: string; targetId: string; placement: string },
): { moved: boolean } {
  if (input.placement !== "before" && input.placement !== "after") {
    throw new InvalidArgumentError("placement must be before or after");
  }
  return store.withImmediateTransaction(() => {
    let ids = store
      .queryAll("SELECT id FROM providers ORDER BY created_at_ms ASC, id ASC")
      .map((row) => readString(row, "id"));
    const saved = readSavedProviderOrderList(store);
    if (saved !== null) {
      const known = new Set(ids);
      const savedSet = new Set(saved);
      ids = [
        ...saved.filter((value) => known.has(value)),
        ...ids.filter((value) => !savedSet.has(value)),
      ];
    }
    const source = ids.indexOf(input.id);
    const target = ids.indexOf(input.targetId);
    if (source < 0 || target < 0) return { moved: false };
    if (source === target) return { moved: true };

    const [moved] = ids.splice(source, 1);
    let destination = target + (input.placement === "after" ? 1 : 0);
    if (source < destination) destination -= 1;
    ids.splice(destination, 0, moved);
    writeProviderOrderList(store, ids);
    return { moved: true };
  });
}

/** Register the 11 Provider and model-catalog RPCs on `HostControlRegistry` and run startup cleanup. */
export const registerProvidersModule: HostControlModule = (registry, context) => {
  registry.registerCapability("providers");
  registry.registerCapability("credentials.provider");
  registry.registerCapability("provider.secret");

  let secretStore: NodeSecretStore | null = null;
  const getSecretStore = (): NodeSecretStore => {
    if (!secretStore) secretStore = new NodeSecretStoreClass(dirname(context.store.dbPath));
    return secretStore;
  };

  try {
    recoverProviderSecrets(context.store, getSecretStore());
  } catch {
    // Cleanup will be retried on the next provider write or Host restart.
  }

  registry.registerUnary("ListProviders", (req) =>
    listProviders(context.store, getSecretStore(), readBooleanField(req, "includeDisabled", false)),
  );
  registry.registerUnary("GetProvider", (req) =>
    getProvider(context.store, getSecretStore(), readStringField(req, "id")),
  );
  registry.registerUnary("CreateProvider", (req) =>
    createProvider(context.store, getSecretStore(), {
      id: readStringField(req, "id"),
      name: readStringField(req, "name"),
      vendorKey: readStringField(req, "vendorKey"),
      baseUrl: readStringField(req, "baseUrl"),
      apiStyle: readStringField(req, "apiStyle"),
      authKind: readStringField(req, "authKind"),
      modelsJson: readStringField(req, "modelsJson"),
      defaultModelId: readStringField(req, "defaultModelId"),
      configJson: readStringField(req, "configJson"),
      secretValue: readStringField(req, "secretValue"),
      enabled: readOptionalBooleanField(req, "enabled") ?? true,
    }),
  );
  registry.registerUnary("UpdateProvider", (req) =>
    updateProvider(context.store, getSecretStore(), {
      id: readStringField(req, "id"),
      name: readNonEmptyStringField(req, "name"),
      vendorKey: readNonEmptyStringField(req, "vendorKey"),
      baseUrl: readNonEmptyStringField(req, "baseUrl"),
      apiStyle: readNonEmptyStringField(req, "apiStyle"),
      authKind: readNonEmptyStringField(req, "authKind"),
      modelsJson: readNonEmptyStringField(req, "modelsJson"),
      defaultModelId: readNonEmptyStringField(req, "defaultModelId"),
      configJson: readNonEmptyStringField(req, "configJson"),
      secretValue: readNonEmptyStringField(req, "secretValue"),
      enabled: readOptionalBooleanField(req, "enabled"),
    }),
  );
  registry.registerUnary("DeleteProvider", (req) =>
    deleteProvider(context.store, getSecretStore(), readStringField(req, "id")),
  );
  registry.registerUnary("SetProviderSecret", (req) =>
    setProviderSecret(
      context.store,
      getSecretStore(),
      readStringField(req, "id"),
      readStringField(req, "secretValue"),
    ),
  );
  registry.registerUnary("ResolveProviderSecret", (req) =>
    resolveProviderSecret(context.store, getSecretStore(), {
      sessionId: readStringField(req, "sessionId"),
      providerId: readStringField(req, "providerId"),
      purpose: readStringField(req, "purpose"),
      turnId: readStringField(req, "turnId"),
      runtimeGeneration: readNumberField(req, "runtimeGeneration", 0),
      owner: readStringField(req, "owner"),
      leaseToken: readStringField(req, "leaseToken"),
      principal: readStringField(req, "principal"),
    }),
  );
  registry.registerUnary("ReorderProviders", (req) =>
    reorderProviders(context.store, {
      id: readStringField(req, "id"),
      targetId: readStringField(req, "targetId"),
      placement: readStringField(req, "placement"),
    }),
  );
  registry.registerUnary("SyncPluginProviders", (req) => {
    const rawProviders = readOwnField(req, "providers");
    const list = Array.isArray(rawProviders) ? rawProviders : [];
    const declarations: PluginProviderDeclarationInput[] = [];
    for (const item of list) {
      if (!isPlainRecord(item)) {
        throw new InvalidArgumentError("INVALID_ARGUMENT: provider declaration is invalid");
      }
      declarations.push({
        id: readStringField(item, "id"),
        name: readStringField(item, "name"),
        vendorKey: readStringField(item, "vendorKey"),
        baseUrl: readStringField(item, "baseUrl"),
        apiStyle: readStringField(item, "apiStyle"),
        authKind: readStringField(item, "authKind"),
        modelsJson: readStringField(item, "modelsJson"),
        defaultModelId: readStringField(item, "defaultModelId"),
        configJson: readStringField(item, "configJson"),
      });
    }
    return syncPluginProviders(context.store, getSecretStore(), {
      pluginId: readStringField(req, "pluginId"),
      providers: declarations,
      enabled: readBooleanField(req, "enabled", false),
      deleteAll: readBooleanField(req, "deleteAll", false),
    });
  });
  registry.registerUnary("ListProviderModels", (req) =>
    listProviderModels(context.store, readStringField(req, "providerId")),
  );
  registry.registerUnary("CacheProviderModels", (req) =>
    cacheProviderModels(context.store, {
      providerId: readStringField(req, "providerId"),
      modelsJson: readStringField(req, "modelsJson"),
      complete: readBooleanField(req, "complete", false),
      expectedBaseUrl: readOptionalStringField(req, "expectedBaseUrl"),
      expectedApiStyle: readOptionalStringField(req, "expectedApiStyle"),
    }),
  );
};
